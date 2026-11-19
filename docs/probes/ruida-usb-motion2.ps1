# Second motion probe: file-style moves (88 absolute, 89 relative) and the C9 02 speed command.
# Allowed on the wire: DA 00 queries, D9 00/01, 88, 89, C9 02, D8 01. Nothing that fires.
param([string]$Port = 'COM9', [string]$Log = "$PSScriptRoot\ruida-usb-motion.log")
$MAGIC = 0x88
$BED_X_UM = 1000000; $BED_Y_UM = 600000; $MARGIN_UM = 10000
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { ([int]$_).ToString('X2') }) -join ' ') }
function Out($msg) { $line = "{0:HH:mm:ss.fff} [m2] {1}" -f (Get-Date), $msg; Add-Content -Path $Log -Value $line; Write-Host $line }
function Abs5([long]$um) { if ($um -lt 0) { $um += [long][math]::Pow(2, 35) }; $out = @(0, 0, 0, 0, 0); $v = $um; for ($i = 4; $i -ge 0; $i--) { $out[$i] = [byte]($v % 128); $v = [math]::Floor($v / 128) }; return [byte[]]$out }
function Rel2([int]$um) { if ($um -lt 0) { $um += 16384 }; return [byte[]]@([byte]([math]::Floor($um / 128) % 128), [byte]($um % 128)) }
function U5([long]$v) { $out = @(0, 0, 0, 0, 0); for ($i = 4; $i -ge 0; $i--) { $out[$i] = [byte]($v % 128); $v = [math]::Floor($v / 128) }; return [byte[]]$out }
function Dec35([byte[]]$b) { $v = [long]0; foreach ($x in $b) { $v = $v * 128 + $x }; if ($v -ge [long][math]::Pow(2, 34)) { $v -= [long][math]::Pow(2, 35) }; return $v }
function Allowed([byte[]]$p) {
  if ($p.Count -eq 4 -and $p[0] -eq 0xDA -and $p[1] -eq 0x00) { return $true }
  if ($p.Count -eq 8 -and $p[0] -eq 0xD9 -and ($p[1] -eq 0x00 -or $p[1] -eq 0x01)) { return $true }
  if ($p.Count -eq 11 -and $p[0] -eq 0x88) { return $true }
  if ($p.Count -eq 5 -and $p[0] -eq 0x89) { return $true }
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
# Waits for the head to reach (tx,ty) within 50 um; stops the machine if it strays more than 2 mm beyond the expected box.
function Watch([long]$tx, [long]$ty, [long[]]$from, [int]$maxMs = 30000) {
  $t = [Diagnostics.Stopwatch]::StartNew(); $last = $from; $still = 0; $firstMove = -1
  $minX = [math]::Min($tx, $from[0]) - 2000; $maxX = [math]::Max($tx, $from[0]) + 2000; $minY = [math]::Min($ty, $from[1]) - 2000; $maxY = [math]::Max($ty, $from[1]) + 2000
  while ($t.ElapsedMilliseconds -lt $maxMs) {
    $p = Pos; if ($null -eq $p[0] -or $null -eq $p[1]) { continue }
    if ($firstMove -lt 0 -and ($p[0] -ne $from[0] -or $p[1] -ne $from[1])) { $firstMove = $t.ElapsedMilliseconds }
    if ($p[0] -lt $minX -or $p[0] -gt $maxX -or $p[1] -lt $minY -or $p[1] -gt $maxY) { Out ("STRAYED to X={0} Y={1}; stopping" -f $p[0], $p[1]); Stop; return $p }
    if ($p[0] -eq $last[0] -and $p[1] -eq $last[1]) { $still++ } else { $still = 0 }
    $last = $p; if ($still -ge 5 -and $t.ElapsedMilliseconds -gt 800) { break }
    Start-Sleep -Milliseconds 100
  }
  $dist = [math]::Sqrt([math]::Pow($last[0] - $from[0], 2) + [math]::Pow($last[1] - $from[1], 2))
  $travelMs = $t.ElapsedMilliseconds - 600
  Out ("arrived X={0} Y={1} (target {2},{3}; err {4},{5} um) first motion after {6} ms, ~{7:F1} mm/s, status=0x{8:X8}" -f $last[0], $last[1], $tx, $ty, ($last[0] - $tx), ($last[1] - $ty), $firstMove, ($dist / [math]::Max($travelMs, 1)), (Stat))
  return $last
}
try {
  $p0 = Pos; Out ("start X={0} Y={1} status=0x{2:X8}" -f $p0[0], $p0[1], (Stat))
  # A. 88 absolute X,Y: +5 mm in X
  $tx = $p0[0] + 5000; CheckTarget $tx $p0[1]
  Send "88 abs move X+5mm" ([byte[]](@(0x88) + (Abs5 $tx) + (Abs5 $p0[1]))) 300 | Out-Null
  $p1 = Watch $tx $p0[1] $p0
  # B. 89 relative: -5 mm X (int14)
  Send "89 rel move X-5mm" ([byte[]](@(0x89) + (Rel2 -5000) + (Rel2 0))) 300 | Out-Null
  $p2 = Watch $p0[0] $p0[1] $p1
  # C. C9 02 speed 50 mm/s, then D9 relative +10 mm, then 88 absolute back
  Send "C9 02 speed 50 mm/s" ([byte[]](@(0xC9, 0x02) + (U5 50000))) 300 | Out-Null
  Send "D9 rel X+10mm after speed" ([byte[]](@(0xD9, 0x00, 0x02) + (Abs5 10000))) 0 | Out-Null
  $p3 = Watch ($p2[0] + 10000) $p2[1] $p2
  Send "88 abs back after speed" ([byte[]](@(0x88) + (Abs5 $p0[0]) + (Abs5 $p0[1]))) 0 | Out-Null
  $p4 = Watch $p0[0] $p0[1] $p3
  Out ("end X={0} Y={1} dX={2} dY={3} from start" -f $p4[0], $p4[1], ($p4[0] - $p0[0]), ($p4[1] - $p0[1]))
} finally { $sp.Close(); Out "closed" }
