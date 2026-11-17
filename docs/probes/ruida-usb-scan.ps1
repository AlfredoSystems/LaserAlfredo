# Read-only sweep of Ruida "DA 00 <hi> <lo>" get-queries. Nothing else is ever sent.
param([string]$Port = 'COM9', [int]$HiMax = 0x0B, [string]$Log = "$PSScriptRoot\ruida-usb-scan.log", [int]$TimeoutMs = 250)
$MAGIC = 0x88
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { $_.ToString('X2') }) -join ' ') }
function Log($msg) { Add-Content -Path $Log -Value $msg }

$sp = New-Object System.IO.Ports.SerialPort $Port, 19200, 'None', 8, 'One'
$sp.Handshake = 'RequestToSend'; $sp.ReadTimeout = 100; $sp.WriteTimeout = 1500
$sp.Open(); $sp.DiscardInBuffer()
Log ("# scan start {0:yyyy-MM-dd HH:mm:ss} port={1} hi=00..{2:X2} timeout={3}ms" -f (Get-Date), $Port, $HiMax, $TimeoutMs)

$replies = 0; $silent = 0; $lat = New-Object System.Collections.Generic.List[int]
for ($hi = 0; $hi -le $HiMax; $hi++) {
  for ($lo = 0; $lo -le 0x7F; $lo++) {
    $plain = [byte[]](0xDA, 0x00, $hi, $lo)
    $pkt = [byte[]]($plain | ForEach-Object { Swz $_ })
    $sp.DiscardInBuffer()
    $sp.Write($pkt, 0, $pkt.Length)
    $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew(); $first = -1; $lastGrow = 0
    while ($t.ElapsedMilliseconds -lt $TimeoutMs) {
      $n = $sp.BytesToRead
      if ($n -gt 0) {
        if ($first -lt 0) { $first = $t.ElapsedMilliseconds }
        $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp); $lastGrow = $t.ElapsedMilliseconds
      } elseif ($first -ge 0 -and ($t.ElapsedMilliseconds - $lastGrow) -gt 40) { break } else { Start-Sleep -Milliseconds 2 }
    }
    if ($buf.Count -eq 0) { $silent++; continue }
    $replies++; $lat.Add($first)
    $u = [byte[]]($buf.ToArray() | ForEach-Object { Unswz $_ })
    $val = ''
    if ($u.Count -eq 9 -and $u[0] -eq 0xDA -and $u[1] -eq 0x01) {
      $v = ([uint64]$u[4] -shl 28) -bor ([uint64]$u[5] -shl 21) -bor ([uint64]$u[6] -shl 14) -bor ([uint64]$u[7] -shl 7) -bor [uint64]$u[8]
      $val = ("int35=0x{0:X} ({0})" -f $v)
    } elseif ($u.Count -gt 9 -and $u[0] -eq 0xDA -and $u[1] -eq 0x01) {
      $s = -join ($u[4..($u.Count-1)] | Where-Object { $_ -ge 0x20 -and $_ -lt 0x7F } | ForEach-Object { [char]$_ }); $val = "str='$s'"
    }
    Log ("{0:X2}{1:X2} lat={2}ms len={3} plain={4} {5}" -f $hi, $lo, $first, $u.Count, (Hex $u), $val)
  }
  Write-Host ("hi {0:X2} done: replies={1} silent={2}" -f $hi, $replies, $silent)
}
$sp.Close()
$sorted = $lat | Sort-Object
$summary = ("# done replies={0} silent={1} latency min={2} median={3} max={4} ms" -f $replies, $silent, $sorted[0], $sorted[[int]($sorted.Count/2)], $sorted[-1])
Log $summary; Write-Host $summary
