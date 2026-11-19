# Ruida USB probes (manual experiments, not app code)

Read-only PowerShell experiments run against the RDC6445S(EC) over its FTDI COM port on 2026-11-14, plus their raw logs. They only ever send `DA 00 <hi> <lo>` get-queries. Findings are summarised in `../ruida-protocol.md` section 9.

- `ruida-usb-probe.ps1`: four queries (card ID, version, type, status). Log: `ruida-usb-probe.log`.
- `ruida-usb-scan.ps1`: sweep of every address `00 00` to `0B 7F`. Logs: `scan-2026-11-14-baseline.log`, then `scan-2026-11-14-after-jog.log` after a panel jog of about +100 mm X, +50 mm Y with the lid open. Diff the two to see `04 21` (X) and `04 31` (Y) move.

Run with LightBurn closed (it holds the port): `powershell -File ruida-usb-scan.ps1 -Port COM9`.

## Motion probes (2026-11-19, laser never fired, chiller and exhaust off)

- `ruida-usb-motion.ps1 -Step status|rel|stop|motion|frame|abs`: `D9` single-axis moves, the stop command and status-word sampling. Found: option `02` = relative, `00` = absolute, `D8 01` stops within about 1 s, no command returns any byte.
- `ruida-usb-motion2.ps1`: file-style `88`/`89` moves (ignored live) and a first `C9 02` speed test.
- `ruida-usb-motion3.ps1`: `C9 02` speed timing at 20/100/200 mm/s and a check that the stored manual-speed parameters are untouched.
- Log of all runs: `ruida-usb-motion.log`. Each script refuses anything outside its own allowlist of laser-off commands.
