# Pause/resume probe: D8 02 and D8 03 during a long D9 move. Laser key is off.
# Allowed on the wire: DA 00 queries, D9 00/01, C9 02, D8 01/02/03.
param([string]$Port = 'COM9', [string]$Log = "$PSScriptRoot\ruida-usb-motion.log")
$MAGIC = 0x88
$BED_X_UM = 1000000; $BED_Y_UM = 600000; $MARGIN_UM = 10000
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { ([int]$_).ToString('X2') }) -join ' ') }
function Out($msg) { $line = "{0:HH:mm:ss.fff} [pause] {1}" -f (Get-Date), $msg; Add-Content -Path $Log -Value $line; Write-Host $line }
function Abs5([long]$um) { if ($um -lt 0) { $um += [long][math]::Pow(2, 35) }; $out = @(0, 0, 0, 0, 0); $v = $um; for ($i = 4; $i -ge 0; $i--) { $out[$i] = [byte]($v % 128); $v = [math]::Floor($v / 128) }; return [byte[]]$out }
function U5([long]$v) { return Abs5 $v }
function Dec35([byte[]]$b) { $v = [long]0; foreach ($x in $b) { $v = $v * 128 + $x }; if ($v -ge [long][math]::Pow(2, 34)) { $v -= [long][math]::Pow(2, 35) }; return $v }
function Allowed([byte[]]$p) {
  if ($p.Count -eq 4 -and $p[0] -eq 0xDA -and $p[1] -eq 0x00) { return $true }
  if ($p.Count -eq 8 -and $p[0] -eq 0xD9 -and ($p[1] -eq 0x00 -or $p[1] -eq 0x01)) { return $true }
  if ($p.Count -eq 7 -and $p[0] -eq 0xC9 -and $p[1] -eq 0x02) { return $true }
  if ($p.Count -eq 2 -and $p[0] -eq 0xD8 -and ($p[1] -eq 0x01 -or $p[1] -eq 0x02 -or $p[1] -eq 0x03)) { return $true }
  return $false
}
$sp = New-Object System.IO.Ports.SerialPort $Port, 19200, 'None', 8, 'One'
$sp.Handshake = 'RequestToSend'; $sp.ReadTimeout = 100; $sp.WriteTimeout = 1500
$sp.Open(); $sp.DiscardInBuffer()
function ReadFor($ms) { $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew(); while ($t.ElapsedMilliseconds -lt $ms) { $n = $sp.BytesToRead; if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 2 } }; return $buf.ToArray() }
function Send([string]$label, [byte[]]$plain, [int]$waitMs) {
  if (-not (Allowed $plain)) { Out "REFUSED $label plain=$(Hex $plain)"; throw "refused" }
  $wire = [byte[]]($plain | ForEach-Object { Swz $_ }); $sp.DiscardInBuffer(); $sp.Write($wire, 0, $wire.Length)
  $r = ReadFor $waitMs; $u = @(); if ($r.Count -gt 0) { $u = [byte[]]($r | ForEach-Object { Unswz $_ }) }
  Out "SEND $label plain=$(Hex $plain) -> recv($waitMs ms)=$(Hex $u)"; return $u
}
function Query([int]$hi, [int]$lo) {
  $wire = [byte[]]((0xDA, 0x00, $hi, $lo) | ForEach-Object { Swz $_ }); $sp.DiscardInBuffer(); $sp.Write($wire, 0, 4)
  $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew()
  while ($t.ElapsedMilliseconds -lt 300 -and $buf.Count -lt 9) { $n = $sp.BytesToRead; if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 1 } }
  if ($buf.Count -lt 9) { return $null }
  $u = [byte[]]($buf.ToArray() | ForEach-Object { Unswz $_ }); if ($u[0] -ne 0xDA -or $u[1] -ne 0x01 -or $u[2] -ne $hi -or $u[3] -ne $lo) { return $null }
  return Dec35 $u[4..8]
}
function X() { return Query 4 0x21 }
function Stat() { return Query 4 0 }
function Snap([string]$label) { Out ("{0}: X={1} status=0x{2:X8}" -f $label, (X), (Stat)) }
function CheckTarget([long]$x, [long]$y) { if ($x -lt $MARGIN_UM -or $x -gt ($BED_X_UM - $MARGIN_UM) -or $y -lt $MARGIN_UM -or $y -gt ($BED_Y_UM - $MARGIN_UM)) { Out "target $x,$y outside safe bed box; abort"; throw "unsafe target" } }
function WaitStill([int]$maxMs = 30000) { $t = [Diagnostics.Stopwatch]::StartNew(); $last = -2; $still = 0; while ($t.ElapsedMilliseconds -lt $maxMs) { $x = X; if ($x -eq $last) { $still++ } else { $still = 0 }; $last = $x; Start-Sleep -Milliseconds 100; if ($still -ge 5 -and $t.ElapsedMilliseconds -gt 800) { break } }; return $last }
try {
  $x0 = X; $y0 = Query 4 0x31; Snap "start"
  Send "C9 02 speed 20 mm/s" ([byte[]](@(0xC9, 0x02) + (U5 20000))) 50 | Out-Null
  CheckTarget ($x0 + 100000) $y0
  Send "D9 rel X+100mm at 20 mm/s (5 s)" ([byte[]](@(0xD9, 0x00, 0x02) + (Abs5 100000))) 0 | Out-Null
  Start-Sleep -Milliseconds 1200; Snap "1.2 s in"
  Send "PAUSE D8 02" ([byte[]](0xD8, 0x02)) 300 | Out-Null
  Start-Sleep -Milliseconds 700; Snap "0.7 s after pause"
  Start-Sleep -Milliseconds 1000; Snap "1.7 s after pause"
  Send "RESUME D8 03" ([byte[]](0xD8, 0x03)) 300 | Out-Null
  Start-Sleep -Milliseconds 700; Snap "0.7 s after resume"
  $xe = WaitStill; Snap "settled"
  Out ("travelled {0} of 100000 um" -f ($xe - $x0))
  # second half: pause then STOP, to see if stop cancels a paused move
  Send "D9 rel X-100mm back" ([byte[]](@(0xD9, 0x00, 0x02) + (Abs5 ($x0 - $xe)))) 0 | Out-Null
  Start-Sleep -Milliseconds 1200; Snap "1.2 s into return"
  Send "PAUSE D8 02" ([byte[]](0xD8, 0x02)) 300 | Out-Null
  Start-Sleep -Milliseconds 800; Snap "0.8 s after pause"
  Send "STOP D8 01" ([byte[]](0xD8, 0x01)) 300 | Out-Null
  Start-Sleep -Milliseconds 800; Snap "0.8 s after stop"
  Send "RESUME D8 03 (after stop: expect nothing)" ([byte[]](0xD8, 0x03)) 300 | Out-Null
  Start-Sleep -Milliseconds 1500; Snap "1.5 s after resume"
  $xn = WaitStill
  Send "C9 02 speed 100 mm/s" ([byte[]](@(0xC9, 0x02) + (U5 100000))) 50 | Out-Null
  Send "D9 abs X back to start" ([byte[]](@(0xD9, 0x00, 0x00) + (Abs5 $x0))) 0 | Out-Null
  WaitStill | Out-Null; Snap "end"
} finally { $sp.Close(); Out "closed" }
