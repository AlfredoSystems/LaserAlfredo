# Ruida protocol notes (`.rd` files, RDC6442G/S)

Status: **written from public documentation and from RDWorks sample files. Nothing here has been run on our machine.** No `.rd` file exported by LightBurn or RDWorks for this machine was available. Read "Unverified / needs a machine test" before running any file this driver writes.

Code: `src/drivers/ruida/` (`swizzle.ts`, `encode.ts`, `job.ts`, `describe.ts`). Golden files: `tests/fixtures/ruida/`.

## 1. Sources

| # | Source | Licence / status | How it was used |
|---|--------|------------------|-----------------|
| S1 | EduTech Wiki, "Ruida": https://edutechwiki.unige.ch/en/Ruida | No licence statement found on the page itself (not confirmed). | Documentation: scramble, data types, command table, two annotated example files. |
| S2 | Stefan Schuermans, "Reverse Engineering of Laser Cutter Controller RDLxxx and RDCAM Software": https://stefan.schuermans.info/rdcam/scrambling.html , https://stefan.schuermans.info/rdcam/messages.html , https://stefan.schuermans.info/rdcam/pc_conn.html | No licence stated. Disclaimer: "educational purposes only", no warranty. | Documentation: scramble steps (lists RDC6442G with magic 0x88), value layouts and their limits, move/cut/power messages. |
| S3 | jnweiger/ruida-laser: https://github.com/jnweiger/ruida-laser | **GPL-2.0.** | Only `doc/protocol.md`, `example-files/laser_percentages/README.txt` + `codes.txt`, and the RDWorks-exported sample files `example-files/square_tri_test_rdworks.rd`, `percent-1-32.rd`, `percent-69-100.rd`, `Hart.rd` were read. The sample files were unscrambled locally to observe what RDWorks writes. **No source code from this repository was read or copied, and none of its files are in this repo.** |
| S4 | MeerK40t, `meerk40t/ruida/rdjob.py`: https://github.com/meerk40t/meerk40t | **MIT.** | Behavioural reference: command names, the meaning of `D8 10/11/12`, and which commands its own writer emits. No code copied (so no `THIRD_PARTY.md` entry was needed). |
| S5 | LightBurn forum / docs on device origin: https://forum.lightburnsoftware.com/t/move-lightburn-origin-zero-to-different-corner-than-machines-absolute-zero/174551 , https://docs.lightburnsoftware.com/CoordinatesOrigin | Forum posts / vendor docs. | Only search-result summaries were read, not the full pages. Used for the origin section. |

S3's sample files are the strongest evidence here: they are real RDWorks output for an RDC6442G-class controller (Thunderlaser Nova35). S1's examples look like real files from a different software version. Where S1 and S3 differ it is noted below.

## 2. Scrambling ("swizzle")

Every byte of the file is scrambled on its own (S1, S2, S4 agree):

1. swap bit 0 and bit 7,
2. XOR with the model's magic byte,
3. add 1 modulo 256.

Unscrambling reverses the steps. The magic byte is **0x88** for RDC644xG/S (S1 lists 644XG and 644XS; S2 lists RDC6442G). Other models use other values (S1 has a table by card ID).

Checks: plain `00` → `89`. RDWorks files start with plain `D8 12 F0` and end with `D7`; on disk the sample files start `D2 9B FA` and end `60`, which the implementation reproduces.

An `.rd` file is nothing but the scrambled command stream. There is no file header, length field or checksum in the RDWorks sample files. (The 2-byte checksum and ACK byte belong to the UDP link and are not part of a file.)

## 3. Values

A byte with the top bit set starts a command; every following parameter byte is `00`–`7F`. Numbers are therefore groups of 7 bits, most significant group first.

| Type | Bytes | Meaning | Evidence |
|------|-------|---------|----------|
| Absolute coordinate | 5 | Signed 35-bit two's complement, micrometres | S1, S2, S3. 50 mm = `00 00 03 06 50`; -50 mm = `7F 7F 7C 79 30` (S3 file); -1 µm = `7F 7F 7F 7F 7F` (S2). |
| Relative coordinate | 2 | Signed 14-bit two's complement, micrometres, ±8.19 mm | S1, S2, S3. +4 mm = `1F 20`, -4 mm = `60 60` (S3 file). Decoded by the disassembler, never written by the driver. |
| Power | 2 | 0…0x3FFF = 0…100 % | S1, S2, S3. The S3 percentage table fixes the rounding: value = floor(pct × 16383 / 100), e.g. 1 % = `01 23`, 30 % = `26 32`, 50 % = `3F 7F`, 69 % = `58 28`. |
| Speed | 5 | Unsigned, micrometres per second | S1, S2, S3. 100 mm/s = `00 00 06 0D 20`. |
| Time | 5 | Microseconds (S1) | Only ever written as 0. |
| Colour | 5 | blue << 16 \| green << 8 \| red | S1, S2, S3. Red = `00 00 00 01 7F`, blue = `00 07 7C 00 00`. |
| Layer index ("part") | 1 | 0…127 | S1, S2. |

The driver rounds coordinates to the nearest micrometre and rounds power **down**.

## 4. File skeleton written by `buildRuidaCommands`

The sequence is the one RDWorks writes for a vector cut job (S3 files, S1 examples), with three deliberate differences listed in 4.5. `<min>`/`<max>` are two absolute coordinates (X then Y). `i` is the layer index.

### 4.1 Preamble and job bounding box

| Bytes | Name (S1/S4) | Notes |
|-------|--------------|-------|
| `D8 10` | Ref point mode 2 | "Machine zero / absolute position" (S4). S3 files use `D8 12` (current position), S1's examples use `D8 10`. |
| `F0` | Ref point set | |
| `E6 01` | Set absolute | Present in S1's examples and S4's writer, absent in S3 files (which are not absolute). |
| `F1 02 00` | Enable block cutting 0 | |
| `D8 00` | Start process | |
| `E7 06 <0> <0>` | Feed repeat | |
| `E7 03 <min>` | Process top-left | Minimum X/Y of all cut points. |
| `E7 07 <max>` | Process bottom-right | Maximum X/Y. |
| `E7 50 <min>` | Document min point | |
| `E7 51 <max>` | Document max point | |
| `E7 04 00 01 00 01 <0> <0>` | Process repeat | 1 × 1. |
| `E7 05 00` | Array direction | |

### 4.2 Layer table (once per layer)

| Bytes | Name | Notes |
|-------|------|-------|
| `C9 04 i <speed>` | Layer speed | |
| `C6 31 i <power>` | Laser 1 min power | |
| `C6 32 i <power>` | Laser 1 max power | |
| `C6 41 i`, `C6 42 i`, `C6 35 i`, `C6 36 i`, `C6 37 i`, `C6 38 i` + `<power>` | Laser 2 min/max, laser 3 min/max, laser 4 min/max | Always present in RDWorks files. Written as **0 %**, see 4.5. |
| `CA 06 i <colour>` | Layer colour | |
| `CA 41 i 00` | Layer work mode | 0 in every vector file seen. |
| `E7 52 i <min>`, `E7 53 i <max>` | Layer min / max point | Bounding box of the layer. |
| `E7 61 i <min>`, `E7 62 i <max>` | Layer min / max point "ex" | Same values in every file seen. |

Then `CA 22 n` where n is the highest layer index.

### 4.3 Offsets, element and array blocks

Constant apart from the bounding box. Meaning of most of it is unknown; the bytes are copied from what RDWorks writes for a single, non-arrayed job.

`E7 54 00 <0>`, `E7 54 01 <0>` (pen offset), `E7 55 00 <0>`, `E7 55 01 <0>` (layer offset), `F1 03 <0> <0>` (display offset), `F1 00 00`, `F1 01 00`, `F2 00 00`, `F2 01 00`, `F2 02 05 2A 39 1C 41 04 6A 15 08 20` (element name, identical in every file from S1 and S3), `F2 03 <min>`, `F2 04 <max>`, `F2 06 <0> <0>`, `F2 07 00`, `F2 05 00 01 00 01 <width> <height>`, `EA 00` (array start), `E7 60 00`, `E7 13 <min>`, `E7 17 <max>`, `E7 23 <0> <0>`, `E7 24 00`, `E7 08 00 01 00 01 <width> <height>`.

### 4.4 Layer bodies and trailer

Per layer, in job order:

| Bytes | Name | Notes |
|-------|------|-------|
| `CA 01 00` | "End Layer" (S1) | Despite the name it comes first in every layer block. |
| `CA 02 i` | Layer number | Selects the layer. |
| `CA 01 30` | Laser 2 offset off | |
| `CA 01 10` | Layer device 0 | |
| `CA 01 13` | Air assist on | In every file seen. |
| `C9 02 <speed>` | Speed | |
| `C6 12 <0>`, `C6 13 <0>` | Laser on / off delay | S3 and S4. S1's examples use `C6 15` / `C6 16` instead. |
| `C6 01 <power>`, `C6 02 <power>` | Laser 1 min / max power | |
| `C6 21`, `C6 22`, `C6 05`, `C6 06`, `C6 07`, `C6 08` + `<power>` | Lasers 2–4 min/max | 0 %. |
| `CA 03 0F` | Laser tube enable | `0F` in S3 files, `0D` in S1's examples, `01` in S4's writer. Meaning unknown. |
| `CA 10 00` | Ext IO enable | |
| `88 <x> <y>` | Move absolute, laser off | To the first point of each path. |
| `A8 <x> <y>` | Cut absolute, laser on | To every further point. A closed path ends with a cut back to its first point. |

Passes: the layer's whole move/cut list is written `passes` times inside the one layer block.

Trailer: `EB` (array end), `E7 00` (block end), `DA 01 06 20 <v> <v>`, `D7` (end of file). `<v>` is a 5-byte unsigned number written twice, see 4.5.

### 4.5 Where the driver deliberately differs from the RDWorks samples

1. **`D8 10` + `E6 01` instead of `D8 12`.** Our `Job` is in absolute bed coordinates, so the file uses absolute mode. All S3 samples are "current position" files.
2. **Lasers 2–4 are written as 0 %.** RDWorks writes whatever its dialog holds for them. The HL1060 has one tube on laser 1; zero is the safe value for outputs that should never fire.
3. **Through power (`C6 50/51/55/56`) is not written.** S3 files always write 50 % there; S1's examples and S4's writer leave it out. Leaving it out keeps a power value that ignores the cap out of the file.

Also: `<v>` in `DA 01 06 20` is written as the total cut length in whole millimetres (rounded down, all passes). In S1's two examples the value equals exactly that (327 and 690). In the S3 files it is close to, but not the same as, any length I could compute (e.g. 330 for a file with 304.5 mm of cuts and 21.3 mm of travel). The true definition is unknown.

### 4.5a Dry-run files

With `dryRun: true` the encoder writes the same file with two changes: every `A8` cut becomes an `88` laser-off move, and every power value (layer table and layer body, all four lasers) is 0 %. Speeds, layer order, passes and coordinates are untouched, so the head traces exactly the path a real job would cut. The app adds `-dry` to the file name. Use it as the first thing ever run from one of our files, before `.rd` output has been proven on the machine. Golden file: `two-layers-two-passes-dry-run`.

### 4.6 Things the driver never writes

Relative moves/cuts, raster/engrave modes, arrays, feed, Z/U axes, any other `DA` parameter write, filename (`E7 01`), travel speed. **`travelSpeedMmS` is accepted and validated but not written**: none of the sources shows a file command for it; the controller uses its own "idle speed" setting (S1 default table: 200 mm/s).

## 5. Coordinates and origin

- Job coordinates are mm, origin top-left, Y down. File coordinates are µm measured from the controller's machine zero.
- A Ruida controller puts machine zero in the corner where it homes (S5). Positive X and Y run away from that corner. Many machines of this class home to the **rear right**, some to the rear left (S5); which one the HL1060 uses is not known yet.
- All axis flipping is in one function, `jobPointToMachineUm(point, bed, origin)`, driven by `RuidaOptions.origin`:
  - `top-left` (default, per CLAUDE.md): X and Y unchanged.
  - `top-right`: X = bed width − x.
  - `bottom-left`: Y = bed height − y.
  - `bottom-right`: both.
- Bounding boxes are computed after the flip, so "min" is always the numerically smaller corner.
- The bed check is done on the job coordinates before the flip. A flipped file still lies inside 0…width × 0…height, so a wrong `origin` gives a mirrored cut inside the bed, not a crash into a rail. That assumes the controller's travel really is 1000 × 600 mm from its home corner.

## 6. Safety rules enforced in the driver

`buildRuidaCommands` throws `RuidaJobError` (it never clips or repairs) for: non-finite or out-of-bed coordinates (tolerance 1e-6 mm), an empty job, a path with fewer than two distinct points, speed that is non-finite, ≤ 0, below 1 µm/s or above `RUIDA_MAX_SPEED_MM_S` (500 mm/s, a driver limit, not a protocol limit), non-finite power or power cap, passes that are not a whole number in 1…100, a colour not in `#rrggbb` form, more than 128 non-empty layers, an invalid bed or magic byte.

Power: clamped to 0–100 %, then to `maxPowerCapPct` (itself clamped to 0–100 %), then min is lowered to max if it was higher. Every power field in the file goes through this or is the constant 0.

Layers with no paths are left out. Consecutive identical points (after rounding to µm) are merged so no zero-length cut is written. `Job.bounds` is ignored; bounds are recomputed from the points.

## 7. Golden files

`tests/fixtures/ruida/<name>.rd` is the exact file; `<name>.txt` is the output of `describeRuidaCommands` on its unscrambled stream. `src/drivers/ruida/golden.test.ts` regenerates each job and compares byte for byte.

**These files prove that the output is stable and follows the format described here. They do not prove that a controller accepts or correctly runs them.** None comes from RDWorks, LightBurn or a machine.

Regenerate on purpose only, after an intended encoding change, and review the `.txt` diff:

```
# PowerShell
$env:UPDATE_GOLDEN = '1'; pnpm vitest run src/drivers/ruida/golden.test.ts; Remove-Item Env:UPDATE_GOLDEN
# POSIX sh
UPDATE_GOLDEN=1 pnpm vitest run src/drivers/ruida/golden.test.ts
```

Cross-check done once, by hand: the disassembler decodes the four S3 sample files (26 857 commands) with no unknown or malformed command, and the command sequence of `rectangle-50x30.txt` matches `square_tri_test_rdworks.rd` except for the three differences in 4.5.

## 7a. First runs on the machine (2026-11-21)

Jacob ran two of our files from a USB stick on the RDC6445S: a dry-run export of a real part, then a 50 × 30 mm rectangle cut on scrap. Both were accepted by the panel, framed and ran where the screen showed them, at the expected size. That settles rows 1 to 5, 9, 11 and 16 of section 8 for this controller: the scramble, the value encodings, the command order, absolute machine coordinates, the element and array blocks, repeated geometry for passes and the file-name handling all work. Row 6 (machine zero) is settled for the setting Jacob picked in the Job panel after checking the jog direction against the head. Exact numbers from the rectangle still to be written here.

## 8. Unverified / needs a machine test

Confidence is about "an RDC6442 will accept this and do what the description says".

| # | Assumption | Confidence | Why |
|---|------------|------------|-----|
| 1 | Scramble with magic 0x88 | High | Three sources agree; reproduces real file bytes. Wrong magic = controller shows no or a broken file. |
| 2 | Coordinate, power, speed, colour encodings | High | Sources agree and match real file bytes. |
| 3 | `88` move / `A8` cut absolute | High | S1, S2, S3 agree. |
| 4 | Overall command order of the file | Medium–high | Copies RDWorks output, but see 5–9. |
| 5 | `D8 10` + `F0` + `E6 01` makes the coordinates absolute machine coordinates, ignoring the panel's origin | **Medium** | From S1's example and S4. No absolute-mode file from RDWorks/LightBurn was available. If wrong, the job could run relative to the head position or panel origin instead. |
| 6 | Machine zero corner and axis directions (`origin` option, default `top-left`) | **Low** | Not known for this machine. Rear right is common, which would need `origin: 'top-right'`. Wrong value = mirrored cut. |
| 7 | Lasers 2–4 at 0 % is harmless and laser 1 is the tube | Medium | If the tube were wired to the laser 2 output, nothing would fire. |
| 8 | Leaving out through power (`C6 50…`) is fine | Medium | S1 examples and S4 leave it out; S3 always writes it. |
| 9 | `CA 03 0F`, `CA 10 00`, the element/array block and its width/height values | Medium | Copied from RDWorks files without knowing the meaning. RDWorks writes varying signs for the two size values; the driver writes both positive. |
| 10 | `DA 01 06 20 <v> <v>` with v = cut length in mm | **Low** (meaning), medium (harmless) | Present in every real file, so it is written; its exact definition is unknown. It looks like a statistic. |
| 11 | Multiple passes by repeating the geometry inside one layer block | Medium | Nothing in the format forbids it, but no sample shows it. |
| 12 | `C6 12/13` (not `C6 15/16`) for the zero on/off delays | Medium | S3 + S4 against S1. |
| 13 | Travel speed comes from the controller, no file command needed | Medium | No sample contains one. |
| 14 | Air assist on (`CA 01 13`) switches the air output if the machine has one wired | Medium | Name from S1/S4 only. |
| 15 | Power 0 % means the tube does not fire | Medium | Depends on the laser power supply, not the file. Do not rely on it for a dry run. |
| 16 | The controller reads the file from a FAT32 stick with a short plain name | Medium | Forum reports of name/extension limits; keep names short, lowercase, `.rd`. |

### Safe verification procedure

Do these in order. Stop at the first surprise and compare with section 4.

1. **Compare with a real export first (no machine needed).** In LightBurn (or RDWorks) draw a 50 × 30 mm rectangle at the same place, same speed and power, "Absolute Coords", and save the `.rd`. Unscramble and list it with `describeRuidaCommands(unswizzle(bytes, 0x88))` and diff it against `tests/fixtures/ruida/rectangle-50x30.txt`. This settles most of rows 4–12 at once, and the X values show which `origin` LightBurn's device setting corresponds to. Keep that file as a real golden fixture.
2. **Make the laser unable to fire.** Tube power supply off or its enable/interlock open (lid open if the lid switch is wired, water protect unplugged). Do not rely on a low power value.
3. **Export with `maxPowerCapPct: 1`** anyway, a small job (the 50 × 30 rectangle at (10, 10)), copy it to a stick, and load it on the panel.
4. **Look at the panel preview.** The outline and layer speed/power shown should match. A missing or garbled preview means rows 1, 4 or 9 are wrong: do not start.
5. **Press "Frame" (box) with a hand on the stop button.** Watch where the head goes. It should trace a 50 × 30 mm box 10 mm from the home-side edges. This tests rows 5 and 6. If the box is mirrored, change `origin`. If it starts from wherever the head was, row 5 is wrong.
6. **Dry run with the laser still disabled.** Start the job and watch the path, the number of passes on a two-pass file, and that it stops at the end.
7. **First burn.** Scrap sheet, lid closed, extraction and air on, `maxPowerCapPct` at 10–15 %, slow speed. Check size with callipers (50.0 × 30.0 mm), that the shape closes, and that corners are not overburnt (min power).
8. Only then raise the cap. Record what was learned here and move rows out of this table.

## 9. USB link (milestone 3)

### 9.1 Confirmed on our machine (2026-11-14, Windows 10 laptop, laser plugged in)

| Fact | Value | How seen |
|------|-------|----------|
| Controller | **RDC6445S(EC)**, not the 6442 assumed earlier. Firmware string `RDLC-V26.01.16`. | Panel info screen; query `05 7F` below |
| Magic byte | **0x88 confirmed**: queries scrambled with 0x88 are answered, and replies unscramble with 0x88 to well-formed `DA 01 …` messages. | Probe 13:26 |
| USB framing | **No checksum, no length, no ACK byte.** Plain scrambled command bytes go out; the reply comes back as plain scrambled bytes with nothing in front. The UDP 2-byte checksum is *not* used on USB (U1 answered). | Probe 13:26, first attempt without checksum answered |
| Query reply | `DA 01 <hi> <lo>` + value. Numeric values are one 5-byte int_35 (9 bytes total, **no duplicate copy**, unlike S1's 14-byte form). String values are null-terminated ASCII. | Probe 13:26 |
| `DA 00 05 7E` Card ID | `DA 01 05 7E 07 48 41 72 10` = int_35 `0x79107910` (not the `0x65006500` S1 reports for other cards) | Probe |
| `DA 00 05 7F` Mainboard version | `DA 01 05 7F "RDLC-V26.01.16" 00` | Probe |
| `DA 00 00 60` Machine type | `DA 01 00 60 00 00 00 00 00` (0) | Probe |
| `DA 00 04 00` Machine status | `DA 01 04 00 00 40 40 00 00` = `0x08100000`, head idle, lid state unknown | Probe |
| Unsolicited traffic | None in the first second after opening the port | Probe |
| **Current X position** | `DA 00 04 21` → int_35 in **µm**. Rose 112632 → 206203 (+93.571 mm) after a panel jog of about +100 mm X. (S1 calls `04 21` "axis preferred position 1"; on this controller it tracks the head.) | Scan diff 13:28 vs 13:40 |
| **Current Y position** | `DA 00 04 31` → int_35 in **µm**. Rose 51401 → 101314 (+49.913 mm) after a jog of about +50 mm Y. | Scan diff |
| Other axes | `04 23` = 24378 and `04 33` = 4110 did not change with the XY jog; candidates for Z/U or offsets. `04 41` = 3 000 000, `04 51` = 10 000 001. | Scan |
| Reply latency | 0 to 43 ms, median about 21 ms, one query at a time. A full 1536-address sweep takes about 40 s. Polling X/Y and status at 5 to 10 Hz is realistic. | Scan |
| Unknown addresses | **Every** address `00 00` … `0B 7F` answers. Unknown ones return the sentinel int_35 `0x0F 11 64 00 00` = `0xF2390000` (1154 of 1536 addresses). Do not treat silence as "unknown"; treat this value as it. | Scan |
| Counters | `04 01` grew 626130 → 626370 (+240) over 4 minutes: total power-on time in **seconds** (S1 "Total Open Time"). `0B 15` grew +960 in the same 4 minutes: a 0.25 s tick. | Scan diff |
| Lid switch | `04 00` status stayed `0x08000000` with the lid open and closed. Either the door-protect input is not wired or it does not show in this word. Do not rely on status for the lid. | Scan diff |
| Scratch region | `06 40` … `06 59` held pseudo-random values at 13:28 and read 0 at 13:40 (one cell 243530). Looks like a transient buffer; ignore. | Scan diff |
| Axis limits seen | `00 23` = 500 000 and `00 33` = 400 000 (µm/s): X and Y max speed 500 / 400 mm/s, the same numbers LightBurn's simulator holds for this machine. `00 25` = 10 000 000 and `00 35` = 4 000 000: likely X/Y acceleration in µm/s². Not yet matched against the panel. | Scan |
| USB chip | **FTDI FT245R USB FIFO**, VID `0403` PID `6001`, serial `AQ0152N4` | `DEVPKEY_Device_BusReportedDeviceDesc` of the USB device |
| Windows driver | FTDI VCP 2.12.36.20 (`ftdibus.inf` + `ftdiport.inf`), **COM9** on this laptop (the number is per PC) | `Get-PnpDevice`, registry `FTDIBUS\VID_0403+PID_6001+AQ0152N4A\0000` |
| Driver latency timer | 16 ms (FTDI default) | registry `Device Parameters\LatencyTimer` |
| LightBurn device | `Type: "CDM"` (FTDI's "Combined Driver Model", i.e. this VCP driver), profile `Ruida`, no port stored (LightBurn picks the port itself) | `%LOCALAPPDATA%\LightBurn\prefs.ini` |
| USB speed | USB 1.1 full speed (S1, S2) | not measured |

An FT245R is a **parallel FIFO**, not a UART: the controller's CPU reads and writes bytes through the FIFO directly. Baud rate, parity and stop bits set on the virtual COM port never reach the controller and cannot be wrong. The "19200 8N1" in S1/S2 is only what RDWorks happens to set. Hardware flow control is real: the FT245R's TXE/RXF lines throttle the FIFO and the VCP driver exposes that as RTS/CTS. Open the port with RTS/CTS on; if writes block, retry with handshake off.

Chrome 157 is installed and Web Serial can open FTDI VCP ports directly, so the Node bridge may be unnecessary. Decide after the probe below.

### 9.2 Still unknown, in the order the probe answers them

| # | Question | Why it matters |
|---|----------|----------------|
| ~~U1~~ | Answered: no checksum on USB (9.1). | |
| ~~U2~~ | Answered: nothing ever comes back except query replies, not for moves, speed, stop, pause, resume or a whole streamed job (9.4a, 9.4d). Flow control is the FT245's RTS/CTS only. | |
| ~~U3~~ | Answered: replies are scrambled with 0x88 (9.1). | |
| ~~U4~~ | Answered: `DA 01 <hi> <lo>` + one int_35 or a C string (9.1). | |
| ~~U5~~ | Answered for position: X = `04 21`, Y = `04 31`, µm (9.1). Status word: moving = `0x0D028000`, idle = `0x08000000`, stopped by `D8 01` = `0x08100000` (9.4a). S1's "0x10 = moving" is wrong for this controller. Still open: the word's value while a panel-started job runs or is paused. | Status display. |
| U6 | Whether the panel-key packets (`A5 50 xx`, UDP port 50207 only in S1) exist on USB, or whether jog must use `D9 00/01 <opt> <abscoord>` single-axis moves and `D8 00/01/02/03` start/stop/pause/resume. | Jog, frame, stop. |

### 9.3 Probe (read-only: nothing moves, nothing fires). Run 2026-11-14 13:26 to 13:40; results in 9.1

Scripts: `ruida-usb-probe.ps1` (four queries) and `ruida-usb-scan.ps1` (sweep of `DA 00 00 00` … `DA 00 0B 7F`, one query at a time, 250 ms timeout) in the session scratchpad, kept out of the repo because they do machine I/O outside `src/transport/`. PowerShell `System.IO.Ports.SerialPort`, no dependencies. Preconditions: LightBurn closed (it holds the port), laser powered, tube disabled anyway. The sweep was run twice, before and after a panel jog, and the two logs were diffed to find the position addresses.

1. Open COM9, 19200 8N1, RTS/CTS. Read for 1 s and log anything unsolicited.
2. Send the Card ID query `DA 00 05 7E` scrambled with 0x88, **no checksum**. Log the raw reply and its unscrambled form over 2 s.
3. If silent: the same query with the 2-byte checksum prefix, first summed over the plain bytes, then over the scrambled bytes. Log which one answers.
4. With the framing that answered: query `05 7F` (mainboard version), `00 60` (machine type), `04 00` (status).
5. Write every byte into 9.1 and move rows out of 9.2. Only then does any code in `src/transport/` get written.

The probe never sends anything starting `D8`, `D9`, `88`, `89`, `A8`-`AB`, `A5`, `E8`, `C6`, `C9`, `CA` or `D7`.

### 9.4 Live-control command leads (S1, unverified)

- Process: `D8 00` start, `D8 01` stop, `D8 02` pause, `D8 03` resume. Home XY: `D9 10 <opt>`. Single-axis absolute move: `D9 00 <opt> <abscoord>` (X), `D9 01` (Y); options `0` move with origin, `2` plain move, `1`/`3` with the red light on.
- File to controller memory: `E8 02` transfer start, `E7 01 <name\0>` file name, `E8 03 <index>` select, `E8 00` delete, `D7` end of file.
- Keep-alive `0xCE` and the `A5 50 xx` key packets are documented for the UDP command port 50207 only.
- Replying 0 to a `DA 00 04` query is said to cause a communication error on 644XS/320/633X/654XG (S1). Some queries expect a particular answer; this only matters if we ever emulate the controller.

### 9.4a Motion verified on the machine (2026-11-19, chiller and exhaust off, nothing fired)

Script: `docs/probes/ruida-usb-motion.ps1`, log `ruida-usb-motion.log`. Its allowlist admits only queries, `D9 00/01` moves, `89` and `D8 01`.

| Command (plain) | Result | Confidence |
|---|---|---|
| `D9 00 02 <int35>` | **Relative X move** by the value in µm, laser off. Negative values (two's complement int_35) work: `7F 7F 7E 63 60` = −20000 µm. Landed within 1 µm every time. | Verified |
| `D9 01 02 <int35>` | Relative Y move, same behaviour. A 20 mm square from four moves closed to 0 µm error. | Verified |
| `D9 00 00 <int35>` | **Absolute X move** to the value in µm, machine coordinates (head went towards X = 20 mm when told 20000). So option `02` = relative, `00` = absolute. Options `01`/`03` (red light) untested. | Verified |
| `D8 01` | **Stop.** Halted a 30 mm move after 8.4 mm, within about 1 s of sending. No reply byte. | Verified |
| Replies to moves and stop | **None.** No ACK, no error byte, nothing in 300 to 600 ms. The link is fire-and-forget for commands; only `DA 00` queries answer. (Answers U2 for these commands; job streaming may still differ.) | Verified |
| `88 <absX> <absY>`, `89 <relX> <relY>` | **Ignored live.** The file-style move commands do nothing over USB outside a job; the head did not move and nothing came back. Live motion must use `D9`. | Verified |
| Manual move speed | 5 mm/s on every `D9` move until `C9 02 <speed>` was sent; after `C9 02` 50 mm/s the next `D9` move was clearly faster. See 9.4b for the measured speeds. | Measured |
| Status word `04 00` | `0x08000000` idle after a completed move · `0x0D028000` while moving (bits `0x05028000` set) · `0x08100000` after a move was cut short by `D8 01` (also seen right after LightBurn released the port). | Verified for these three states |
| Position update | `04 21`/`04 31` track the head live during a move, 1 µm resolution, about 20 ms per query. | Verified |

Gotcha that bit us: the first test assumed option `02` meant absolute and sent "go to 154164", which the controller read as "+154 mm". Always check targets against the bed before sending, and treat a move as relative unless the option byte is `00`.

### 9.4b Speed of live moves (2026-11-19)

`C9 02 <speed µm/s>` sent before a `D9` move sets that move's speed. It is a runtime value: the stored parameters `02 31` (manual fast, 200 000) and `02 32` (manual slow, 50 000) read the same before and after. Without a `C9 02` since power-up the moves ran at 5 mm/s.

| `C9 02` value | Move | Average over the whole move (acceleration included) |
|---|---|---|
| none sent | 20 mm | 5.0 mm/s |
| 20 000 | 10 mm | 19.3 mm/s |
| 50 000 | 10 mm | about 17 mm/s (short move, mostly acceleration) |
| 100 000 | 60 mm | 90.0 mm/s |
| 200 000 | 60 mm | 133.6 mm/s |

For jog and frame the app should send `C9 02` once per speed change, then `D9` moves. Use 100 mm/s for framing, and keep jog steps at the panel's manual speeds (50 and 200 mm/s) or below.

### 9.4c Pause and resume (2026-11-19, laser key off)

`D8 02` (pause) and `D8 03` (resume) sent during a 100 mm `D9` move changed nothing: the head kept moving at the same speed and the status word stayed `0x0D028000`. `D8 01` during the same kind of move stops it as before, and a `D8 03` after a stop does not restart it (status went `0x08100000` then back to `0x08000000` after about a second). So pause/resume apply to running jobs only, which has not been tested. The app must not offer Pause for jogs or frames; Stop is the only interruption for manual moves. Script: `docs/probes/ruida-usb-pause.ps1`.

TODO at the machine, with someone at the panel: options `01`/`03` of `D9` for the red pointer; what `D9` does while a panel-started job runs; `D8 02`/`D8 03` during a job started from the panel; the status word during a running and a paused job.

### 9.4d Running a job over USB (2026-11-21, laser key off, dry-run file)

Script `docs/probes/ruida-usb-stream.ps1`, log `ruida-usb-stream.log`. The golden dry-run file `two-layers-two-passes-dry-run.rd` (885 bytes, laser-off moves, 0 % power) was written to the port as-is, in 256-byte chunks.

| Observation | Detail |
|---|---|
| **The controller runs the stream at once.** | Head started within 70 ms of the last byte, traced exactly the job box (X 90.000 to 169.999, Y 40.001 to 79.999 mm), then returned to where it had been. No `E8 02` or any other prefix needed; nothing was stored (document count stayed 20). This is how RDWorks "Start" works over USB. |
| No reply bytes | Nothing came back during or after the stream. |
| Dry-run speed | The `88` moves ran at travel speed: 7 s for a job whose cut time is 38 s. A dry run checks geometry and order, not duration. |
| **`D8 02` pauses the job** | Head froze within 200 ms at its current point; `D8 03` resumed it and the job finished normally. |
| **`D8 01` aborts the job** | Within half a second the head left the path and travelled back to its start position; the job did not continue. |
| Status word | Running `0x28018401`, paused `0x28018403`, finished or aborted `0x28010600`. Bit 0 = running, bit 1 = paused. Transients seen: `0x28418403`, `0x28818401`, `0x28538401`, `0x28038605`, `0x28110600`. Bit `0x20000000` stayed set after the first job; its meaning is unknown and it is ignored. |

Panel-side runs the same day: a dry-run export of a real part and a 50 × 30 mm cut, both from a USB stick, both correct in place and size (section 7a).

### 9.5 What the app implements (milestone 3, step 1: connect and status)

- `src/transport/webSerial.ts`: Web Serial link, chooser filtered to the FT245R (VID 0403, PID 6001), opened 19200 8N1 with hardware flow control. **Web Serial only exists on a secure page**: `http://localhost:5173` works, `http://192.168.x.x:5173` over the LAN does not (the panel says so). Options for LAN use later: serve over https, or the Node bridge.
- `src/transport/ruidaConnection.ts`: scrambles with 0x88, runs one query at a time, matches each `DA 01` reply to its query, 300 ms timeout. `isAllowedLiveCommand` is the only gate to the link: it admits `DA 00 <hi> <lo>` get-queries and the stop command `D8 01`, nothing else. Unit tests prove the allowlist rejects start, moves, cuts, set-param, file transfer and power commands.
- `src/transport/statusPoller.ts`: reads `04 21`, `04 31`, `04 00` every 200 ms. The UI shows machine-coordinate X/Y, the raw status word and a crosshair on the bed through `machineUmToJobPoint` with the Job panel's machine-zero setting. A mirrored marker means that setting is wrong, which is the cheapest test of assumption 6 in section 8.
- Stop: `connection.stop()` writes `D8 01` immediately, skipping the query queue, and cancels any jog or frame sequence in the store. Verified on manual moves (9.4a); its effect on a running job is still untested.

### 9.6 Step 2: jog and frame (2026-11-19)

- Allowlist now: `DA 00` queries, `D9 00/01` with option `00` (absolute) or `02` (relative), `C9 02` speed, `D8 01` stop. The red-pointer options, Z/U axes, home, pause, resume, start, file-style moves, cuts, power and file transfer are refused by `isAllowedLiveCommand`, with tests.
- `src/drivers/ruida/motion.ts` plans every move in document space and refuses anything that leaves the bed, then maps to machine coordinates through the same `jobPointToMachineUm` the file encoder uses. Jogs are absolute moves to the planned target, so repeated jogs do not drift. Frame goes to the job's four corners at 100 mm/s, one axis at a time, waiting for the status word to drop the moving bits between moves, then returns the head to where it was.
- Pause is deliberately absent: `D8 02` does nothing to manual moves (9.4c).
- Not done: go-to-position by clicking the canvas, set user origin, home.

### 9.7 Step 3: start, pause, resume a job over USB (2026-11-21)

- `RuidaConnection.sendJob` is the only path that can make the tube fire. It takes the scrambled `.rd` bytes the encoder produced, unscrambles them and runs `validateJobStream`: our exact preamble, every command known to the describer, `D7` last, and no power above the cap the user set. Then it writes the file in 512-byte chunks so a stop can go out between chunks; stop also abandons the rest of the transfer.
- `D8 02` / `D8 03` are now in the single-command allowlist; `D8 00` is not (a job starts only through `sendJob`).
- UI: "Start on laser" on the Job panel, enabled only when connected, idle, the job fits the bed and the "Ready to cut" box is ticked; the box clears after every start and on stop. Pause/Resume appear in the header and Machine panel while the status word says running or paused. Jog and Frame are refused while a job runs.
- Not verified: behaviour when the job stream is larger than the controller's input buffer (the FT245 and RTS/CTS should throttle; the biggest file sent so far is 885 bytes). Watch the first large job.
