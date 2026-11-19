# Third motion probe: does C9 02 set the manual move speed, how fast, and does it persist in the speed parameters?
# Allowed on the wire: DA 00 queries, D9 00/01, C9 02, D8 01. Nothing that fires.
param([string]$Port = 'COM9', [string]$Log = "$PSScriptRoot\ruida-usb-motion.log")
$MAGIC = 0x88
$BED_X_UM = 1000000; $BED_Y_UM = 600000; $MARGIN_UM = 10000
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { ([int]$_).ToString('X2') }) -join ' ') }
function Out($msg) { $line = "{0:HH:mm:ss.fff} [m3] {1}" -f (Get-Date), $msg; Add-Content -Path $Log -Value $line; Write-Host $line }
function Abs5([long]$um) { if ($um -lt 0) { $um += [long][math]::Pow(2, 35) }; $out = @(0, 0, 0, 0, 0); $v = $um; for ($i = 4; $i -ge 0; $i--) { $out[$i] = [byte]($v % 128); $v = [math]::Floor($v / 128) }; return [byte[]]$out }
function U5([long]$v) { $out = @(0, 0, 0, 0, 0); for ($i = 4; $i -ge 0; $i--) { $out[$i] = [byte]($v % 128); $v = [math]::Floor($v / 128) }; return [byte[]]$out }
function Dec35([byte[]]$b) { $v = [long]0; foreach ($x in $b) { $v = $v * 128 + $x }; if ($v -ge [long][math]::Pow(2, 34)) { $v -= [long][math]::Pow(2, 35) }; return $v }
function Allowed([byte[]]$p) {
  if ($p.Count -eq 4 -and $p[0] -eq 0xDA -and $p[1] -eq 0x00) { return $true }
  if ($p.Count -eq 8 -and $p[0] -eq 0xD9 -and ($p[1] -eq 0x00 -or $p[1] -eq 0x01)) { return $true }
  if ($p.Count -eq 7 -and $p[0] -eq 0xC9 -and $p[1] -eq 0x02) { return $true }
  if ($p.Count -eq 2 -and $p[0] -eq 0xD8 -and $p[1] -eq 0x01) { return $true }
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
function Pos() { return @((Query 4 0x21), (Query 4 0x31)) }
function Stat() { return Query 4 0 }
function Stop() { Send "STOP D8 01" ([byte[]](0xD8, 0x01)) 300 | Out-Null }
function CheckTarget([long]$x, [long]$y) { if ($x -lt $MARGIN_UM -or $x -gt ($BED_X_UM - $MARGIN_UM) -or $y -lt $MARGIN_UM -or $y -gt ($BED_Y_UM - $MARGIN_UM)) { Out "target $x,$y outside safe bed box; abort"; throw "unsafe target" } }
# Times the move from first motion to last motion (position polled every ~25 ms), stops if the head strays.
function Timed([long]$tx, [long]$ty, [long[]]$from, [int]$maxMs = 60000) {
  $t = [Diagnostics.Stopwatch]::StartNew(); $last = $from; $still = 0; $firstMove = -1; $lastMove = -1
  $minX = [math]::Min($tx, $from[0]) - 2000; $maxX = [math]::Max($tx, $from[0]) + 2000; $minY = [math]::Min($ty, $from[1]) - 2000; $maxY = [math]::Max($ty, $from[1]) + 2000
  while ($t.ElapsedMilliseconds -lt $maxMs) {
    $p = Pos; if ($null -eq $p[0] -or $null -eq $p[1]) { continue }
    if ($p[0] -lt $minX -or $p[0] -gt $maxX -or $p[1] -lt $minY -or $p[1] -gt $maxY) { Out ("STRAYED to X={0} Y={1}; stopping" -f $p[0], $p[1]); Stop; return $p }
    if ($p[0] -ne $last[0] -or $p[1] -ne $last[1]) { if ($firstMove -lt 0) { $firstMove = $t.ElapsedMilliseconds }; $lastMove = $t.ElapsedMilliseconds; $still = 0 } else { $still++ }
    $last = $p; if ($still -ge 8 -and $t.ElapsedMilliseconds -gt 500) { break }
  }
  $dist = [math]::Sqrt([math]::Pow($last[0] - $from[0], 2) + [math]::Pow($last[1] - $from[1], 2))
  $ms = [math]::Max($lastMove - $firstMove, 1)
  Out ("arrived X={0} Y={1} (err {2},{3} um) motion {4} ms for {5:F1} mm = {6:F1} mm/s average, status=0x{7:X8}" -f $last[0], $last[1], ($last[0] - $tx), ($last[1] - $ty), $ms, ($dist / 1000), ($dist / $ms), (Stat))
  return $last
}
function Speeds() { return ("params 02 31 (manual fast)={0} 02 32 (manual slow)={1} 00 05={2} 00 0C={3}" -f (Query 2 0x31), (Query 2 0x32), (Query 0 5), (Query 0 0x0C)) }
try {
  $p0 = Pos; Out ("start X={0} Y={1} status=0x{2:X8}" -f $p0[0], $p0[1], (Stat)); Out (Speeds)
  # Head is 10 mm right of the session start (460492); bring it back at 20 mm/s and time it.
  Send "C9 02 speed 20 mm/s" ([byte[]](@(0xC9, 0x02) + (U5 20000))) 100 | Out-Null
  CheckTarget ($p0[0] - 10000) $p0[1]
  Send "D9 rel X-10mm" ([byte[]](@(0xD9, 0x00, 0x02) + (Abs5 -10000))) 0 | Out-Null
  $p1 = Timed ($p0[0] - 10000) $p0[1] $p0
  Send "C9 02 speed 100 mm/s" ([byte[]](@(0xC9, 0x02) + (U5 100000))) 100 | Out-Null
  CheckTarget ($p1[0] + 60000) $p1[1]
  Send "D9 rel X+60mm" ([byte[]](@(0xD9, 0x00, 0x02) + (Abs5 60000))) 0 | Out-Null
  $p2 = Timed ($p1[0] + 60000) $p1[1] $p1
  Send "C9 02 speed 200 mm/s" ([byte[]](@(0xC9, 0x02) + (U5 200000))) 100 | Out-Null
  Send "D9 rel X-60mm" ([byte[]](@(0xD9, 0x00, 0x02) + (Abs5 -60000))) 0 | Out-Null
  $p3 = Timed $p1[0] $p1[1] $p2
  Out (Speeds)
  Out ("end X={0} Y={1}" -f $p3[0], $p3[1])
} finally { $sp.Close(); Out "closed" }
