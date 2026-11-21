# Streaming probe: writes a DRY-RUN .rd file (laser-off moves, 0 % power) straight to the USB port and watches the head.
# Refuses any file that contains a cut command (A8-AB) or a non-zero power. Laser key must be off anyway.
param(
  [string]$Port = 'COM9',
  [string]$File = "$PSScriptRoot\..\..\tests\fixtures\ruida\two-layers-two-passes-dry-run.rd",
  [ValidateSet('plain', 'transfer')] [string]$Mode = 'plain',
  [ValidateSet('none', 'pause', 'stop')] [string]$Control = 'none',
  [int]$WatchSeconds = 90,
  [string]$Log = "$PSScriptRoot\ruida-usb-stream.log"
)
$MAGIC = 0x88
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { ([int]$_).ToString('X2') }) -join ' ') }
function Out($msg) { $line = "{0:HH:mm:ss.fff} [stream/$Mode] {1}" -f (Get-Date), $msg; Add-Content -Path $Log -Value $line; Write-Host $line }
function Dec35([byte[]]$b) { $v = [long]0; foreach ($x in $b) { $v = $v * 128 + $x }; if ($v -ge [long][math]::Pow(2, 34)) { $v -= [long][math]::Pow(2, 35) }; return $v }

$wire = [byte[]](Get-Content -Path $File -Encoding Byte -ReadCount 0)
$plain = [byte[]]($wire | ForEach-Object { Unswz $_ })
Out "file $File : $($wire.Count) bytes"
# Safety scan of the plain stream: message starts are bytes >= 0x80.
$starts = @(); for ($i = 0; $i -lt $plain.Count; $i++) { if ($plain[$i] -ge 0x80) { $starts += $i } }
foreach ($i in $starts) {
  $c = $plain[$i]
  if ($c -ge 0xA8 -and $c -le 0xAB) { Out "REFUSED: cut command $($c.ToString('X2')) at offset $i"; exit 2 }
  if ($c -eq 0xC6) {
    $sub = $plain[$i + 1]
    if ($sub -in 0x01, 0x02, 0x21, 0x22, 0x05, 0x06, 0x07, 0x08, 0x50, 0x51, 0x55, 0x56) { if ($plain[$i + 2] -ne 0 -or $plain[$i + 3] -ne 0) { Out "REFUSED: non-zero power at offset $i"; exit 2 } }
    if ($sub -in 0x31, 0x32, 0x41, 0x42, 0x35, 0x36, 0x37, 0x38) { if ($plain[$i + 3] -ne 0 -or $plain[$i + 4] -ne 0) { Out "REFUSED: non-zero layer power at offset $i"; exit 2 } }
  }
}
Out "safety scan ok: $($starts.Count) messages, no cuts, all powers 0"

$sp = New-Object System.IO.Ports.SerialPort $Port, 19200, 'None', 8, 'One'
$sp.Handshake = 'RequestToSend'; $sp.ReadTimeout = 100; $sp.WriteTimeout = 5000
$sp.Open(); $sp.DiscardInBuffer()
function ReadFor($ms) { $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew(); while ($t.ElapsedMilliseconds -lt $ms) { $n = $sp.BytesToRead; if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 2 } }; return $buf.ToArray() }
function Query([int]$hi, [int]$lo) {
  $w = [byte[]]((0xDA, 0x00, $hi, $lo) | ForEach-Object { Swz $_ }); $sp.DiscardInBuffer(); $sp.Write($w, 0, 4)
  $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew()
  while ($t.ElapsedMilliseconds -lt 300 -and $buf.Count -lt 9) { $n = $sp.BytesToRead; if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 1 } }
  if ($buf.Count -lt 9) { return $null }
  $u = [byte[]]($buf.ToArray() | ForEach-Object { Unswz $_ }); if ($u[0] -ne 0xDA -or $u[1] -ne 0x01 -or $u[2] -ne $hi -or $u[3] -ne $lo) { Out "query $hi $lo odd reply: $(Hex $u)"; return $null }
  return Dec35 $u[4..8]
}
function Snap([string]$label) { $x = Query 4 0x21; $y = Query 4 0x31; $s = Query 4 0; $d = Query 4 5; Out ("{0}: X={1} Y={2} status=0x{3:X8} docs={4}" -f $label, $x, $y, $s, $d); return @($x, $y, $s) }
try {
  $before = Snap "before"
  $sp.DiscardInBuffer()
  if ($Mode -eq 'transfer') { $pre = [byte[]]((0xE8, 0x02) | ForEach-Object { Swz $_ }); $sp.Write($pre, 0, 2); Out "sent E8 02 (file transfer) -> recv(300ms)=$(Hex (ReadFor 300))" }
  $t = [Diagnostics.Stopwatch]::StartNew()
  $chunk = 256
  for ($o = 0; $o -lt $wire.Count; $o += $chunk) { $n = [math]::Min($chunk, $wire.Count - $o); $sp.Write($wire, $o, $n) }
  Out ("wrote {0} bytes in {1} ms" -f $wire.Count, $t.ElapsedMilliseconds)
  $r = ReadFor 1000; Out "reply within 1 s: raw=$(Hex $r) plain=$(Hex ($r | ForEach-Object { Unswz $_ }))"
  $t = [Diagnostics.Stopwatch]::StartNew(); $lastS = -1; $moved = $false; $minX = 1e12; $maxX = -1e12; $minY = 1e12; $maxY = -1e12; $idleSince = -1
  while ($t.Elapsed.TotalSeconds -lt $WatchSeconds) {
    $x = Query 4 0x21; $y = Query 4 0x31; $s = Query 4 0
    if ($null -eq $x -or $null -eq $y -or $null -eq $s) { Out "query failed at t=$($t.ElapsedMilliseconds) ms"; Start-Sleep -Milliseconds 200; continue }
    if ($x -ne $before[0] -or $y -ne $before[1]) { $moved = $true }
    $minX = [math]::Min($minX, $x); $maxX = [math]::Max($maxX, $x); $minY = [math]::Min($minY, $y); $maxY = [math]::Max($maxY, $y)
    if ($s -ne $lastS) { Out ("t={0,6} ms status=0x{1:X8} X={2} Y={3}" -f $t.ElapsedMilliseconds, $s, $x, $y); $lastS = $s }
    if ($Control -ne 'none' -and $moved) {
      $el = $t.ElapsedMilliseconds
      if ($Control -eq 'pause') {
        if (-not $script:paused -and $el -gt 1500) { $script:paused = $true; $w = [byte[]]((0xD8, 0x02) | ForEach-Object { Swz $_ }); $sp.Write($w, 0, 2); Out ("PAUSE D8 02 sent at X={0} Y={1}" -f $x, $y) }
        if ($script:paused -and -not $script:resumed -and $el -gt 4500) { $script:resumed = $true; $w = [byte[]]((0xD8, 0x03) | ForEach-Object { Swz $_ }); $sp.Write($w, 0, 2); Out ("RESUME D8 03 sent at X={0} Y={1}" -f $x, $y) }
      }
      if ($Control -eq 'stop' -and -not $script:stopped -and $el -gt 1500) { $script:stopped = $true; $w = [byte[]]((0xD8, 0x01) | ForEach-Object { Swz $_ }); $sp.Write($w, 0, 2); Out ("STOP D8 01 sent at X={0} Y={1}" -f $x, $y) }
      if (($script:paused -and -not $script:resumed) -or $script:stopped) { Out ("   t={0,6} ms status=0x{1:X8} X={2} Y={3}" -f $el, $s, $x, $y) }
    }
    if ($moved -and ($s -band 0x05028000) -eq 0 -and -not ($script:paused -and -not $script:resumed)) { if ($idleSince -lt 0) { $idleSince = $t.ElapsedMilliseconds } elseif ($t.ElapsedMilliseconds - $idleSince -gt 3000) { break } } else { $idleSince = -1 }
    if (-not $moved -and $t.ElapsedMilliseconds -gt 15000) { Out "no motion within 15 s"; break }
    Start-Sleep -Milliseconds 100
    if ($script:stopped -and $t.ElapsedMilliseconds -gt 8000) { break }
  }
  Out ("head moved: {0}; X range {1}..{2} Y range {3}..{4} um" -f $moved, $minX, $maxX, $minY, $maxY)
  Snap "after" | Out-Null
  Out "unsolicited leftovers: $(Hex (ReadFor 300))"
} finally { $sp.Close(); Out "closed" }
