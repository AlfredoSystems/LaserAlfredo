# Motion probe for the RDC6445S over USB. Laser-off commands only.
# Allowed on the wire: DA 00 queries, D9 00/01 single-axis moves, 89 relative move, D8 01 stop.
# Refused by the script: anything else (start D8 00, cuts A8-AB, power C6, speed C9, files E8...).
param(
  [string]$Port = 'COM9',
  [ValidateSet('status', 'rel', 'stop', 'motion', 'frame', 'abs')] [string]$Step = 'status',
  [int]$Opt = 2,
  [long]$Dist = 1000,
  [string]$Log = "$PSScriptRoot\ruida-usb-motion.log"
)
$MAGIC = 0x88
$BED_X_UM = 1000000; $BED_Y_UM = 600000; $MARGIN_UM = 10000
function Swap($b) { return (($b -band 0x7e) -bor (($b -shr 7) -band 1) -bor (($b -shl 7) -band 0x80)) }
function Swz($b) { return (((Swap $b) -bxor $MAGIC) + 1) -band 0xff }
function Unswz($b) { return Swap ((($b + 0xff) -band 0xff) -bxor $MAGIC) }
function Hex($bytes) { if (-not $bytes -or $bytes.Count -eq 0) { return '(none)' }; return (($bytes | ForEach-Object { ([int]$_).ToString('X2') }) -join ' ') }
function Out($msg) { $line = "{0:HH:mm:ss.fff} [$Step] {1}" -f (Get-Date), $msg; Add-Content -Path $Log -Value $line; Write-Host $line }
function Abs5([long]$um) {
  if ($um -lt 0) { $um += [long][math]::Pow(2, 35) }
  $out = @(0, 0, 0, 0, 0); $v = $um
  for ($i = 4; $i -ge 0; $i--) { $out[$i] = [byte]($v % 128); $v = [math]::Floor($v / 128) }
  return [byte[]]$out
}
function Rel2([int]$um) { if ($um -lt 0) { $um += 16384 }; return [byte[]]@([byte]([math]::Floor($um / 128) % 128), [byte]($um % 128)) }
function Dec35([byte[]]$b) { $v = [long]0; foreach ($x in $b) { $v = $v * 128 + $x }; if ($v -ge [long][math]::Pow(2, 34)) { $v -= [long][math]::Pow(2, 35) }; return $v }

function Allowed([byte[]]$p) {
  if ($p.Count -eq 4 -and $p[0] -eq 0xDA -and $p[1] -eq 0x00) { return $true }
  if ($p.Count -eq 8 -and $p[0] -eq 0xD9 -and ($p[1] -eq 0x00 -or $p[1] -eq 0x01)) { return $true }
  if ($p.Count -eq 5 -and $p[0] -eq 0x89) { return $true }
  if ($p.Count -eq 2 -and $p[0] -eq 0xD8 -and $p[1] -eq 0x01) { return $true }
  return $false
}

$sp = New-Object System.IO.Ports.SerialPort $Port, 19200, 'None', 8, 'One'
$sp.Handshake = 'RequestToSend'; $sp.ReadTimeout = 100; $sp.WriteTimeout = 1500
$sp.Open(); $sp.DiscardInBuffer()

function ReadFor($ms) {
  $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew()
  while ($t.ElapsedMilliseconds -lt $ms) {
    $n = $sp.BytesToRead
    if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 2 }
  }
  return $buf.ToArray()
}
function Send([string]$label, [byte[]]$plain, [int]$waitMs) {
  if (-not (Allowed $plain)) { Out "REFUSED $label plain=$(Hex $plain)"; throw "refused" }
  $wire = [byte[]]($plain | ForEach-Object { Swz $_ })
  $sp.DiscardInBuffer(); $sp.Write($wire, 0, $wire.Length)
  $r = ReadFor $waitMs
  $u = @(); if ($r.Count -gt 0) { $u = [byte[]]($r | ForEach-Object { Unswz $_ }) }
  Out "SEND $label plain=$(Hex $plain) -> recv($waitMs ms)=$(Hex $u)"
  return $u
}
function Query([int]$hi, [int]$lo) {
  $wire = [byte[]]((0xDA, 0x00, $hi, $lo) | ForEach-Object { Swz $_ })
  $sp.DiscardInBuffer(); $sp.Write($wire, 0, $wire.Length)
  $buf = New-Object System.Collections.Generic.List[byte]; $t = [Diagnostics.Stopwatch]::StartNew()
  while ($t.ElapsedMilliseconds -lt 300 -and $buf.Count -lt 9) {
    $n = $sp.BytesToRead
    if ($n -gt 0) { $tmp = New-Object byte[] $n; $sp.Read($tmp, 0, $n) | Out-Null; $buf.AddRange($tmp) } else { Start-Sleep -Milliseconds 1 }
  }
  if ($buf.Count -lt 9) { return $null }
  $u = [byte[]]($buf.ToArray() | ForEach-Object { Unswz $_ })
  if ($u[0] -ne 0xDA -or $u[1] -ne 0x01 -or $u[2] -ne $hi -or $u[3] -ne $lo) { Out "query $hi $lo bad reply $(Hex $u)"; return $null }
  return Dec35 $u[4..8]
}
function Pos() { $x = Query 4 0x21; $y = Query 4 0x31; return @($x, $y) }
function Stat() { return Query 4 0 }
function CheckTarget([long]$x, [long]$y) {
  if ($x -lt $MARGIN_UM -or $x -gt ($BED_X_UM - $MARGIN_UM) -or $y -lt $MARGIN_UM -or $y -gt ($BED_Y_UM - $MARGIN_UM)) { Out "target $x,$y outside safe bed box; abort"; throw "unsafe target" }
}
function MoveX([long]$xUm, [long]$yNow, [int]$waitMs = 400) { CheckTarget $xUm $yNow; return Send "moveX->$xUm opt=$Opt" ([byte[]](@(0xD9, 0x00, $Opt) + (Abs5 $xUm))) $waitMs }
function MoveY([long]$yUm, [long]$xNow, [int]$waitMs = 400) { CheckTarget $xNow $yUm; return Send "moveY->$yUm opt=$Opt" ([byte[]](@(0xD9, 0x01, $Opt) + (Abs5 $yUm))) $waitMs }
function Settle([int]$maxMs = 90000) {
  $t = [Diagnostics.Stopwatch]::StartNew(); $last = Pos; $stable = 0
  while ($t.ElapsedMilliseconds -lt $maxMs) {
    Start-Sleep -Milliseconds 150; $p = Pos
    if ($p[0] -eq $last[0] -and $p[1] -eq $last[1]) { $stable++ } else { $stable = 0 }
    $last = $p; if ($stable -ge 4) { break }
  }
  $state = if ($stable -ge 4) { 'settled' } else { 'STILL MOVING' }
  Out ("settle: {0} after {1} ms at X={2} Y={3}" -f $state, $t.ElapsedMilliseconds, $last[0], $last[1])
  return $last
}
# D9 00/01 with opt 2 moves RELATIVE by the given amount (measured 2026-11-19). Targets are checked against the bed.
function RelX([long]$dUm, [long[]]$cur, [int]$waitMs = 300) { CheckTarget ($cur[0] + $dUm) $cur[1]; return Send "relX $dUm opt=$Opt" ([byte[]](@(0xD9, 0x00, $Opt) + (Abs5 $dUm))) $waitMs }
function RelY([long]$dUm, [long[]]$cur, [int]$waitMs = 300) { CheckTarget $cur[0] ($cur[1] + $dUm); return Send "relY $dUm opt=$Opt" ([byte[]](@(0xD9, 0x01, $Opt) + (Abs5 $dUm))) $waitMs }

try {
  Out "--- step $Step on $Port (opt=$Opt)"
  $p0 = Pos; $s0 = Stat
  Out ("start X={0} Y={1} um status=0x{2:X8} cardId=0x{3:X8}" -f $p0[0], $p0[1], $s0, (Query 5 0x7E))
  switch ($Step) {
    'status' { }
    'rel' {
      RelX $Dist $p0 600 | Out-Null
      $p1 = Settle; Out ("after rel {0}: dX={1} um status=0x{2:X8}" -f $Dist, ($p1[0] - $p0[0]), (Stat))
      RelX (-$Dist) $p1 600 | Out-Null
      $p2 = Settle; Out ("back: dX={0} um from start, status=0x{1:X8}" -f ($p2[0] - $p0[0]), (Stat))
    }
    'stop' {
      RelX 30000 $p0 0 | Out-Null
      Start-Sleep -Milliseconds 1500
      $mid = Pos; Out ("1.5 s in: X={0} (moved {1} um)" -f $mid[0], ($mid[0] - $p0[0]))
      $ack = Send "STOP D8 01" ([byte[]](0xD8, 0x01)) 400
      $p1 = Settle; Out ("after stop: moved {0} of 30000 um, status=0x{1:X8}" -f ($p1[0] - $p0[0]), (Stat))
      Start-Sleep -Milliseconds 500
      RelX ($p0[0] - $p1[0]) $p1 0 | Out-Null; $p2 = Settle; Out ("back: dX={0} um from start, status=0x{1:X8}" -f ($p2[0] - $p0[0]), (Stat))
    }
    'motion' {
      RelX 20000 $p0 0 | Out-Null
      $t = [Diagnostics.Stopwatch]::StartNew(); $lastS = -1; $lastX = -1; $still = 0
      while ($t.ElapsedMilliseconds -lt 15000) {
        $s = Stat; $x = Query 4 0x21
        if ($s -ne $lastS) { Out ("t={0,5} ms status=0x{1:X8} X={2}" -f $t.ElapsedMilliseconds, $s, $x); $lastS = $s }
        if ($x -eq $lastX) { $still++ } else { $still = 0 }; $lastX = $x
        if ($still -ge 10 -and $t.ElapsedMilliseconds -gt 3000) { break }
      }
      Out ("end: X={0} (dX={1}) status=0x{2:X8}" -f $lastX, ($lastX - $p0[0]), $lastS)
      RelX (-20000) (Pos) 0 | Out-Null; Settle | Out-Null
    }
    'frame' {
      $d = 20000; $cur = $p0
      RelX $d $cur 0 | Out-Null; $cur = Settle
      RelY $d $cur 0 | Out-Null; $cur = Settle
      RelX (-$d) $cur 0 | Out-Null; $cur = Settle
      RelY (-$d) $cur 0 | Out-Null; $cur = Settle
      Out ("frame done: dX={0} dY={1} um from start" -f ($cur[0] - $p0[0]), ($cur[1] - $p0[1]))
    }
    'abs' {
      # D9 00 with the given -Opt and a small value. Absolute semantics would send the head towards X=20 mm (slow, bounded); relative moves it +5 mm.
      $v = 20000
      CheckTarget 20000 $p0[1]; CheckTarget ($p0[0] + 20000) $p0[1]
      Send "D9 00 opt=$Opt value=$v" ([byte[]](@(0xD9, 0x00, $Opt) + (Abs5 $v))) 300 | Out-Null
      Start-Sleep -Milliseconds 1500
      $mid = Pos; Out ("1.5 s in: X={0} (dX={1})" -f $mid[0], ($mid[0] - $p0[0]))
      if ($mid[0] -lt $p0[0]) { Out "moving towards X=20 mm: absolute semantics. Stopping."; Send "STOP D8 01" ([byte[]](0xD8, 0x01)) 400 | Out-Null }
      $p1 = Settle; Out ("end: dX={0} um status=0x{1:X8}" -f ($p1[0] - $p0[0]), (Stat))
    }
  }
} finally { $sp.Close(); Out "closed" }
