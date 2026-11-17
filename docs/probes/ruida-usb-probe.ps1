# Read-only Ruida USB probe. Sends only "DA 00 <addr>" queries.
# Never sends D8/D9/88/89/A8-AB/A5/E8/C6/C9/CA/D7 (anything that moves, fires, starts or uploads).
param([string]$Port = 'COM9', [string]$Log = "$PSScriptRoot\ruida-usb-probe.log")
$MAGIC = 0x88
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { $_.ToString('X2') }) -join ' ') }
function Sum16($bytes) { $s = 0; foreach ($b in $bytes) { $s += $b }; return @([byte](($s -shr 8) -band 0xff), [byte]($s -band 0xff)) }
function Out($msg) { $line = "{0:HH:mm:ss.fff} {1}" -f (Get-Date), $msg; Add-Content -Path $Log -Value $line; Write-Host $line }

$sp = New-Object System.IO.Ports.SerialPort $Port, 19200, 'None', 8, 'One'
$sp.Handshake = 'RequestToSend'; $sp.ReadTimeout = 300; $sp.WriteTimeout = 1500
Out "open $Port 19200 8N1 RTS/CTS"
try { $sp.Open() } catch {
  Out "open failed with RTS/CTS: $($_.Exception.Message); retrying without handshake"
  $sp.Handshake = 'None'; $sp.Open()
}
$sp.DiscardInBuffer()

function ReadFor($ms) {
  $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew()
  while ($t.ElapsedMilliseconds -lt $ms) {
    try {
      $n = $sp.BytesToRead
      if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 20 }
    } catch {}
  }
  return $buf.ToArray()
}
function SendPlain($label, [byte[]]$plain, $framing) {
  $sw = [byte[]]($plain | ForEach-Object { Swz $_ })
  switch ($framing) {
    'none'     { $pkt = $sw }
    'ck-plain' { $pkt = [byte[]]((Sum16 $plain) + $sw) }
    'ck-swz'   { $pkt = [byte[]]((Sum16 $sw) + $sw) }
  }
  Out "SEND [$label/$framing] plain=$(Hex $plain) wire=$(Hex $pkt)"
  try { $sp.Write($pkt, 0, $pkt.Length) } catch { Out "  write failed: $($_.Exception.Message)"; return $null }
  $r = ReadFor 2000
  Out "  RECV raw=$(Hex $r)"
  if ($r.Count -gt 0) { Out "  RECV unswizzled=$(Hex ($r | ForEach-Object { Unswz $_ }))" }
  return $r
}

$idle = ReadFor 1000; Out "unsolicited after open: $(Hex $idle)"
$cardId = [byte[]](0xDA, 0x00, 0x05, 0x7E)
$answered = $null
foreach ($f in 'none', 'ck-plain', 'ck-swz') {
  $r = SendPlain 'card-id 05 7E' $cardId $f
  if ($r -and $r.Count -gt 0) { $answered = $f; break }
}
if ($answered) {
  Out "framing that answered: $answered"
  foreach ($q in @(@('mainboard-version 05 7F', 0x05, 0x7F), @('machine-type 00 60', 0x00, 0x60), @('machine-status 04 00', 0x04, 0x00))) {
    SendPlain $q[0] ([byte[]](0xDA, 0x00, $q[1], $q[2])) $answered | Out-Null
  }
} else { Out "no reply to any framing (handshake=$($sp.Handshake))" }
$sp.Close(); Out "closed"
