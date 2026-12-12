# Driving real stepper motors — the plan

*The last homage: in 1997 the point of all this mathematics was that a
physical robot moved. This document is the engineering plan for closing
that loop with hardware already on the shelf — the browser takes the
place of the DOS machine, a 2014 Raspberry Pi takes the place of the
8253 timer and the LPT1 port. Nothing here is speculative; every piece
is commodity.*

## 1. The shape of the problem

The 1997 stack was: trajectory math → TCA pulse schedule → timer
interrupt → parallel-port step/direction bits → motor drivers → RIP02.
The revival already has the first two layers running in the browser
(`src/trajectory`, `src/planner`, `src/stepper/tca.ts` produces exact
per-pulse timestamps). What a browser cannot do is the third: no page can
generate hard-real-time pulses — USB, network and OS scheduling add
milliseconds of jitter, and steppers care about microseconds.

The answer is the same division of labor Klipper uses for 3D printers:
**the host computes the full timed pulse schedule ahead of time; a
dedicated executor replays it from a buffer with hardware timing.** Our
host is a web page. This is architecturally identical to 1997 — TCA
tables precomputed, ISR executes — and the executor is a Raspberry Pi 1
Model B+ from 2014 whose DMA engine replays the schedule paced by a
hardware clock: the 8253, reprogrammed, inside a general-purpose
computer driving its own pins, as the DOS machine drove LPT1.

## 2. Recommended architecture

```
browser (existing code)                 Raspberry Pi 1 B+ (on the LAN)       power stage
┌──────────────────────────┐ WebSocket ┌─────────────────────────┐ step/dir ┌──────────┐
│ planner → quantizeSegment│──────────▶│ bridge  →  pigpiod      │─────────▶│ DRV8825  │──▶ NEMA17
│ pulse schedule (µs, axis)│  chunked, │ records → DMA waveforms │ per axis │ drivers  │    motors
│ progress UI, e-stop      │  flow ctl │ (hardware-clock paced)  │          │          │
└──────────────────────────┘           └─────────────────────────┘          └──────────┘
```

- **Browser side** (new `src/hardware/`): a WebSocket wrapper, an
  encoder that merges the per-joint `QuantizedSegment` pulse lists into
  one time-sorted stream of `(Δt µs, step-mask, dir-mask)` records — the
  direct descendant of the 1997 `bCommByte` that packed step and
  direction bits for three motors — and a small transfer protocol.
- **Executor**: a Raspberry Pi 1 Model B+ (owned; two on hand) running
  Raspberry Pi OS Lite 32-bit. Two pieces, deliberately separate:
  - **pigpiod**, the pigpio daemon, runs as a host service. It owns the
    DMA engine and the GPIO registers, so it is closer to a driver than
    an app, and only one instance can run.
  - **The bridge** is a small unprivileged Python service: WebSocket in,
    pigpio waveforms out, talking to pigpiod over its local socket.

  pigpio's pulse format — set these pins, clear those, wait N µs — is
  almost exactly our record. Waves are built in fixed-size padded slots
  (`gpioWaveCreatePad`) and queued with `PI_WAVE_MODE_ONE_SHOT_SYNC`, so
  one slot transmits while the next is filled: pigpio's documented
  pattern for "infinite wave sequences".
- **Verified on the bench Pi (2026-11-08):** pigpio v79 was built from
  source on Raspberry Pi OS Lite 32-bit (Trixie, kernel 6.18) on a Pi 1
  Model B+ rev 1.2. Its self-test `x_pigpio` passed every group,
  including all wave tests: generic waves, repeat and stop, padded wave
  slots freed and reused, and wave chains. Reported limits: 12,000
  pulses per wave, 25,016 DMA control blocks.
- **Fallback executor**: a Raspberry Pi Pico (RP2040/RP2350, ~$5) with
  its PIO state machines (§4.2). Its timing is tighter, and Web Serial
  would let the public GitHub Pages explorer drive the bench directly.
  Switch if pigpio ever stops building: it is unmaintained (last release
  v79, docs dated 2023), dropped from the Trixie archive, and has no
  Pi 5 support.
- **Drivers**: A4988 or DRV8825 breakouts (~$2 each) or a CNC shield;
  NEMA17 motors (~$10 each); one 12–24 V PSU. Full three-axis bench:
  **under $70** with the owned Pi (a priced, beginner-proofed kit is in
  §8.1).

## 3. The protocol (host ↔ executor)

Binary, framed, credit-based, and small enough to specify completely.
Each frame travels as one binary WebSocket message. The full byte layout
is in [`pi/bridge/PROTOCOL.md`](pi/bridge/PROTOCOL.md):

| Frame | Payload | Direction |
|---|---|---|
| `HELLO` | protocol version, axis count, chunk size, buffer size, minimum record spacing | executor → host on connect |
| `CHUNK seq` | n × (Δt: uint16 µs, stepMask: uint8, dirMask: uint8) | host → executor |
| `ACK` | chunks of this run turned into waves so far | executor → host (flow control) |
| `START` | — enable the drivers and play | host → executor |
| `STOP` | — no more records: play the rest, then report | host → executor |
| `ESTOP` | — halt now; also implied when the WebSocket closes | host → executor |
| `DONE` | status, exact flag, records, µs elapsed, per-axis pulses and net steps | executor → host |
| `ERROR` | code, message | executor → host |

Flow control is the part 1997 never needed (the schedule lived in RAM).
The host buffers a few chunks, sends `START`, then one new `CHUNK` per
`ACK`, never more than the executor's announced capacity in flight. On
the Pi, two padded pigpio waves are queued back to back; each holds at
most 3,600 pulses (well inside half of pigpio's 25,016 DMA control
blocks) and at most 500 ms of motion, so a stalled bridge stops the
motors within about a second. Network hiccups vanish inside the host-side
buffer of six 1,024-record chunks. `Δt` as uint16 µs caps one record at
65 ms; longer gaps emit zero-mask keepalive records (exactly the NQPD+1
"no pulse" trick, reborn).

`DONE` is how the host checks every run: the per-axis step counts the Pi
actually played, compared with the counts the host planned.

## 4. Executor sketch

### 4.1 Raspberry Pi (pigpio)

1. **pigpiod**, set up once: build pigpio v79 from source (`make`,
   `sudo make install`, `sudo ldconfig`) and run it as a systemd service.
   The full steps are in
   [`pi/bridge/README.md`](pi/bridge/README.md#install-on-a-pi).
2. **The bridge** ([`pi/bridge/`](pi/bridge/)), while a run plays:
   - Turn records into pulses: direction pins (only when one changes),
     then step pins high, then low. Waves are cut at record boundaries
     and each ends exactly where the next begins, so the queued waves
     form one continuous timeline.
   - Upload the pulses as one packed buffer and create a padded wave
     (`wave_create_and_pad(50)`: two slots with half the resources each).
   - Queue it with `PI_WAVE_MODE_ONE_SHOT_SYNC`.
   - When `wave_tx_at()` reports the next slot transmitting, count and
     delete the finished wave. Send `ACK` whenever a chunk has been fully
     turned into waves.
3. **Pulse timing.** pigpio's waves are "accurate to a few
   microseconds", so step pulses are 10 µs high and at least 10 µs low,
   and direction changes land 10 µs before the step edge: records are at
   least 30 µs apart. That
   is well inside the DRV8825's limits (≥ 1.9 µs high and low, ≥ 650 ns
   direction setup) and the A4988's (~1 µs), and 10 µs pulses still fit
   at 20 kHz per axis (a 50 µs period). The 1997 code's three `uiTemp++`
   delay lines were this exact concern.
4. **`ESTOP`, or the WebSocket closing:** `wave_tx_stop`, step lines
   low, drivers disabled (GPIO 5, active low), `DONE` with the exact flag
   cleared: position lost, re-home. If the bridge itself dies, at most the
   two queued waves finish (500 ms each) and motion stops. The 12 V
   switch is the hard stop.

Pin map. All step and direction pins are GPIOs that default to pull-down
at power-on, so they sit low while the Pi boots. The enable pin defaults
to pull-up, towards "drivers off". The last column is the label on the
CNC shield's header (§8.1):

| Signal | BCM GPIO | Pi header pin | Shield header |
|---|---|---|---|
| Axis 1 STEP / DIR | 17 / 27 | 11 / 13 | X.STEP/DIR |
| Axis 2 STEP / DIR | 22 / 23 | 15 / 16 | Y.STEP/DIR |
| Axis 3 STEP / DIR | 24 / 25 | 18 / 22 | Z.STEP/DIR |
| Driver enable, shared, active low | 5 | 29 | EN |
| Driver logic supply | 3V3 | 1 (or 17) | 5V (top-right block; not 3V3) |
| Ground | GND | 6 (or 9, 14, 20, 25) | GND (top-right block, beside 5V) |

The bridge is a small Python service. No kinematics on the Pi, ever —
the host owns all math, the executor owns only time. That boundary is
the whole design.

### 4.2 Fallback: Pico firmware (RP2040/RP2350)

1. Core 0: USB serial — parse frames, fill ring buffer, send `ACK`s.
2. Core 1 (or PIO + DMA): pop records; busy-wait on a µs hardware timer
   to each absolute timestamp; write dir bits, assert step bits for
   3–5 µs, clear, and keep them low at least as long (the DRV8825's
   ≥ 1.9 µs makes a bare 2 µs too tight). Direction must settle before
   the step edge (≥ 650 ns on the DRV8825).
3. `ESTOP`: flush buffer, step lines low, report position lost.

~200 lines of C (or MicroPython at reduced max step rate for a first
bench). The transport becomes Web Serial (a Chromium-only API) instead
of a WebSocket; the protocol is unchanged.

## 5. Browser-side changes (small)

Built on 2026-12-03. The list below describes what was built, and
[`src/hardware/README.md`](src/hardware/README.md) walks through a run;
`src/hardware/protocol.ts`, the frames, came on top of the plan. Two
details settled in the building: positions run on an absolute step grid
measured from the path's start, so a closed path brings every motor back
to its exact step; and plans that are not segment-based (blended vias,
Cartesian line moves) are encoded by sampling instead of through the
1997 quantizer. The panel refuses plans above the Pi 1's measured record
rate (about 5,000 records/s).

- `src/hardware/socket.ts` — connect/disconnect to the Pi's WebSocket,
  framing, the credit loop, progress events. WebSocket works in every
  browser, but **the page must not be the public HTTPS one**: an HTTPS
  page can't open an unencrypted `ws://` connection (mixed content), and
  Chrome 147+ also asks for local-network permission. Run the explorer
  from the development machine (`npm run dev`, served on
  `http://localhost`), or let the Pi serve the built site.
- `src/hardware/encode.ts` — `PlannedPath` → per-joint
  `quantizeSegment(…, { timing: "per-step" })` → merge-sort into the
  record stream. Pure function, unit-testable against the existing TCA
  tests' invariants (total steps per axis conserved, monotone time).
- `src/hardware/panel.ts` — the robot page's **"4 · Bench — real
  motors"** folder. Settings, kept per browser: the bridge address
  (default `ws://192.168.10.106:8765`, the bench Pi), which joint drives
  each motor (J1, J2, J3 → X, Y, Z by default), and microsteps and motor
  turns per joint turn, shared by all three motors (1/16 and 1 on the
  bench). Buttons: **connect**; **check plan**, which shows the records,
  duration, peak record rate and each motor's steps without moving
  anything, in place of the planned LED dry run; **run on the motors**,
  which refuses plans too fast for the Pi 1 and ends with MATCH or
  MISMATCH per motor from the Pi's DONE; and **e-stop**. The 3D robot
  starts its replay the moment START goes out: the screen robot and the
  bench motors moving in lockstep is the money shot.

## 6. Honest constraints

- **Open loop.** Steppers lose steps silently under overload — exactly
  as in 1997. The planner's acceleration limits are the first defense;
  conservative velocity limits the second; optional endstop homing the
  third. (Closed-loop upgrade path: cheap magnetic encoders, but that is
  a different project.)
- **Rates.** A4988 + ½-microstepping + NEMA17 tops out around 10–20 kHz
  per axis comfortably; our default virtual quantum (2 kHz) is far
  inside. The `saturated` flag in `tca.ts` maps directly to "this move
  exceeds the physical motor". On the Pi, the unmeasured link is how fast
  the bridge (Python on a 700 MHz core) can build waves; measure it in
  Phase 1.
- **Where the page runs.** The bench version runs from `localhost` or
  from the Pi, not from GitHub Pages (§5). Acceptable for a bench tool;
  the public page must degrade gracefully.
- **pigpio's future.** It works today on the Pi 1, built from source.
  The Pico fallback (§4.2) is the exit if that stops being true.
- **Safety.** Low-voltage DC, current-limited drivers, no blades — but
  set driver Vref properly and never hot-unplug a stepper. The Pi's
  GPIOs are 3.3 V and unprotected: 12 V on a header pin destroys the Pi.

## 7. Phases

1. **One axis on the bench** (a weekend): Pi + one driver + one motor.
   Bridge echo test, then a single quintic move streamed and executed.
   Success = a phone-slow-motion video of the motor easing in and out.
2. **Three axes, synchronized** (a second weekend): the merged-stream
   encoder, a taught path from the robot page running on three motors —
   the RIP02's axis count, reborn.
3. **The rig** (open-ended): three motors on an actual mechanism — the
   dream candidate is a small pen plotter drawing the TCP path of a
   taught program, so the trajectory mathematics leaves a physical trace
   on paper. The 1997 thesis, with a souvenir. The idea grew into a
   project of its own, a self-drawing picture frame with a paper roll:
   see [The Living Picture](README.md#the-living-picture).

## 8. Bill of materials (3-axis bench)

| Item | Qty | ~Cost |
|---|---|---|
| Raspberry Pi 1 Model B+ (owned) | 1 | $0 |
| A4988/DRV8825 driver breakout | 3 | $6 |
| NEMA17 stepper (1.8°, ~1.5 A) | 3 | $30 |
| 12–24 V / 5 A PSU | 1 | $20 |
| Breadboard, wiring, capacitors | — | $10 |
| **Total** | | **≈ $66** |

With the fallback Pico instead of the Pi, add about $5.

### 8.1 A sourced kit (October 2026, ordered November 2026)

The table above is the generic shape. This is the same bench bought at
one shop (bastelgarage.ch; CHF incl. VAT), adjusted for a builder with no
soldering iron and no bench supply. It was first priced on 2026-10-25,
revised on 2026-11-08 and ordered on 2026-11-14. What the revisions
changed:
- the owned Pi replaces the Pico 2H (CHF 9.90) and its USB cable
  (CHF 10.90);
- an owned multimeter and an owned 12 V / 1.5 A supply replace the XL830L
  and the 12 V / 4 A supply (CHF 18.90 each);
- one CNC shield replaces the three single-driver carrier boards
  (CHF 4.90 each), which had sold out by the order date, and the motor
  cables changed to the Dupont-ended version that fits it;
- the white breadboards had sold out too, so the breadboard is the
  transparent half-size one.

**The three-axis bench: CHF 103.70**

| Item | Product (bastelgarage article no.) | Qty | CHF |
|---|---|---|---|
| Executor | Raspberry Pi 1 Model B+ with 64 GB card, USB charger, micro-USB cable, Ethernet cable | 1 | owned |
| Drivers | DRV8825 module, header pins soldered, stick-on heatsink included (420396) | 3 | 23.70 |
| Driver board | CNC Shield V3.00, made for an Arduino Uno and used here without one: four driver sockets (X, Y, Z, A) listed for A4988 and DRV8825, a screw terminal for a 12–36 V motor supply, a labelled header for enable and for each axis's step and direction, a 4-pin motor header per socket (420294) | 1 | 8.90 |
| Motors | NEMA17 17HS4401: 1.8°, 1.7 A/phase, 0.45 Nm (421386) | 3 | 44.70 |
| Motor cables | 6-pin PH2.0 → 4-pin Dupont 2.54, 1 m (421228) | 3 | 8.70 |
| Power | 12 V / 1.5 A DC plug-in supply | 1 | owned |
| Jack adapter | 5.5/2.1 mm DC socket with screw terminals; match the supply's plug (420128) | 1 | 1.90 |
| Multimeter | any digital multimeter with a 2 V (or auto) DC range and a 200 Ω range | 1 | owned |
| Breadboard | half size, 400 points, transparent ZY-60 (420467). The bench does not need it; the Living Picture later uses it to share 3V3 and GND among its sensors | 1 | 6.90 |
| Jumper wires | Dupont set, 20 cm, 20 each of M/M, M/F and F/F (420025). F/F joins the Pi's header to the shield | 1 | 8.90 |

The order of 2026-11-14 came to CHF 106.50: this list plus two 13 mm
stick-on heatsinks for the Pis (CHF 1.40 each, 422701). That clears the
CHF 80 free-shipping threshold. Below it, shipping costs CHF 6.90
(Economy) or CHF 8.90 (Priority).

This shield and its three drivers are meant for the Living Picture's
frame, so the bench gets a shield and three drivers of its own, on the
second Pi 1; the three motors stay with the bench (the steps are in
§8.3). Still to buy, at the prices of November 2026:

| Item | Product (bastelgarage article no.) | Qty | CHF |
|---|---|---|---|
| Driver board | CNC Shield V3.00 (420294) | 1 | 8.90 |
| Drivers | DRV8825 module, header pins soldered (420396) | 3 | 23.70 |

Phase 1 (§7) uses one driver, one motor and one cable of this kit;
Phase 2 adds the other two. The owned 12 V / 1.5 A supply covers all
three motors at bench loads. A chopper driver draws roughly the power the
motor uses, not its coil current: about 0.3–0.4 A per motor at 1.0–1.2 A
coil current, so around 1 A for three. If a loaded mechanism later runs
fast, watch for the supply cutting out.

**Wiring the shield.** No Arduino is involved. The shield has pins
underneath, so stand it on something that does not conduct.

- **Pi → shield:** nine F/F jumper wires from the Pi's header to the
  shield's labelled header, as in the pin map in §4.1: enable, three
  times step and direction, 3V3 and ground. Each label names a pair of
  pins. If the print does not make clear which pin is which, a
  continuity test does: every GND pin connects to the screw terminal's
  minus pole, and the socket positions, counted from the corner marked
  EN, are EN, M0, M1, M2, RST, SLP, STEP, DIR.
- **Finding the EN corner** (the shield bought on 2026-11-14 hardly
  prints it): in each socket, the end hole that beeps to the screw
  terminal's plus is VMOT, and EN is the hole directly across from it,
  which also beeps to the header's EN pin. Mark the corner. Counted from
  the wrong end, holes 5 and 6 are M2 and M1, which read open and look
  like a missing RST–SLP link; that happened on 2026-11-30.
- **RST and SLP** are linked by the shield, not by the drivers: these
  DRV8825 modules leave them separate on their own board (checked on
  2026-11-30). A driver fitted to a board without the link stays in
  reset.
- **12 V:** jack adapter → the shield's screw terminal, plus to plus.
  Use two M/M jumper wires side by side for each pole: the wires are
  thin, and all three motors draw through them.
- **Motors:** each cable's 4-pin plug goes on the motor header beside
  its driver socket.
- **Microstepping:** each socket has three jumper positions, M0 to M2.
  The shield comes without jumper caps, and the shop's had sold out.
  Nothing bridged means full steps; an F/F jumper wire across a position
  does the job of a cap. For the DRV8825: M0 alone gives 1/2 steps, M1
  alone 1/4, M0 and M1 1/8, M2 alone 1/16, M0 and M2 1/32.
  On the bench shield the positions sit under the driver, where a jumper
  wire's plug won't fit; caps turned up after all. Fit the cap before
  seating the driver, and unplug the motor (12 V off) to lift a driver
  out.
- **Use 1/16, not full steps** (bench, 2026-12-03). An unloaded 17HS4401
  at 1.16 A and 12 V on full steps kept its position up to 188 steps/s
  but lost steps on a ramp to 375: it stalled just before top speed and
  clicked just before stopping. That is resonance, not too steep a ramp:
  the peak acceleration was under 80 steps/s². The same move at 1/16
  (6000 microsteps/s, 1.9 turns/s) ran smooth and came back exactly on
  its mark.
- **The Pi 1's ceiling at 1/16:** one motor at 6000 microsteps/s took 79
  and 92 % of each wave's play time to build, so that is about the
  limit. 4000 steps/s per motor (1.25 turns/s) fits; faster motion
  wants 1/8.
- **The fourth socket (A)** stays empty on the bench. It can copy another
  axis or run from its own step and direction pins.

**Checks when the shield arrives,** with the power off and no drivers
fitted. The product page does not answer these:

1. In each socket, the RST and SLP positions are connected to each other
   (rule 5 in §8.2).
2. The resistance between EN and the 5V pin. About 10 kΩ means the
   shield pulls enable up by itself. An open circuit means only the Pi's
   weak internal pull-up (§4.1) holds enable high while the Pi boots, and
   a 10 kΩ resistor from EN to 5V would hold the drivers off firmly; the
   bench does without, because its 12 V comes on only after the Pi has
   booted.
3. The capacitor beside each socket: read its value and voltage off the
   can. The driver needs at least 47 µF, rated above the supply voltage.

Answered on 2026-11-30 (the bench log's round 1): RST and SLP are linked
in every socket; EN reads about 10 kΩ to 5V, so the shield pulls enable
up itself and no extra resistor is needed; the capacitors are 100 µF,
50 V. The drivers carry R100 sense resistors and a 10 kΩ resistor from
FAULT to SLEEP. That resistor is how SLEEP goes high: the shield feeds the
socket's VDD position, where the DRV8825 has FAULT, from its 5V pin. So a
driver sleeps, and its potentiometer reads 0 V, until the shield's 5V pin
has the Pi's 3.3 V. Vref is set with the Pi on.

What changed against the generic table, and why:

- **The owned Pi as executor** (§2). It needs no new parts, only the
  F/F jumpers that are in the kit anyway.
- **DRV8825, not A4988.** It takes the Pi's 3.3 V logic directly and
  carries ~1.5 A per phase without a fan (A4988: ~1 A). Run the 1.7 A
  motor at 1.0–1.2 A: Vref 0.50–0.60 V with the usual R100 sense
  resistors (I = 2 × Vref).
- **A CNC shield instead of bare breakouts.** One board holds all the
  drivers. The motor supply goes to its screw terminal and never touches
  the breadboard, each socket has its own capacitor, and the labelled
  header takes the Pi's wires directly. It has one enable line for all
  drivers, which is what the bridge drives anyway; switching the drivers
  off one by one is not possible.
- **A closed plug-in supply** instead of an open-frame PSU: no mains
  wiring anywhere. It must be DC (`12V ⎓` on the label); an old AC
  adapter would destroy the driver.
- **A multimeter**, without which the current limit cannot be set.
- **If the fallback Pico is ever needed:** a Pico 2H (RP2350, headers
  pre-soldered, CHF 9.90; same PIO with 12 state machines instead of 8,
  SDK target `pico2`) plus a micro-B **data** cable whose other end fits
  the host (USB-C on current Macs). One caveat: RP2350 erratum E9 makes the internal
  pull-downs unreliable on early chip steppings. That touches endstop and
  e-stop inputs, not step/dir outputs; use external resistors there. An
  RP2040 Pico H works just as well.

### 8.2 First-bench rules

1. Never connect or disconnect a motor while its driver is powered: it
   can destroy the driver.
2. Set Vref with no motor connected, with the Pi on (its 3.3 V wakes the
   driver, §8.1); then 12 V off, connect the motor, 12 V on.
3. Keep 12 V off the breadboard and away from the Pi: jack adapter →
   the shield's screw terminal, nothing else. Before the first
   connection, measure the jack adapter's terminals: +12 V must be on the
   + terminal. Assume the shield has no reverse-polarity protection.
4. Feed the shield's logic pin (labelled 5V) from the Pi's 3V3 (header
   pin 1 or 17), never 5 V, and tie the Pi's GND (pin 6) to the shield's
   GND. On the shield bought on 2026-11-14 the clearly labelled 5V pin
   is in the top-right block (RX, TX, 5V, 3V3 beside SCL, SDA, GND,
   RST). Its 3V3 pin is a trap: it only passes an Arduino's own 3.3 V
   through and does not reach the drivers, so feeding the Pi's 3.3 V
   there leaves them asleep. The left header's bottom pair is printed
   "SV/GND" and is not used.
5. Before the first power-up, check with the multimeter: in each socket
   the RST and SLP positions must be connected (otherwise the driver
   never steps), and each motor coil pair reads ~1–2 Ω with the cross
   pairs open. At the cable's 4-pin plug, each coil must sit on two
   neighbouring pins (1–2 and 3–4).
6. Plug each driver in with its EN pin at the socket corner marked EN. A
   driver fitted the wrong way round can be destroyed when 12 V comes on.
7. Fit the stick-on heatsink so that it bridges no pins.
8. Switch the 12 V supply on only after the Pi has booted and the bridge
   is running, and off before the Pi shuts down or reboots. While the Pi
   boots (about a minute on a Pi 1), nothing drives its pins.
9. Shut the Pi down (`sudo shutdown -h now`) before pulling its power,
   to protect the SD card.

Sources: Pololu product pages for the DRV8825 (#2133) and the A4988
(#1182); the TI DRV8825 datasheet (STEP timing, microstep table); the
shop's product page and photos for the CNC shield; the pigpio C interface
and download pages (waves, padded waves, self-tests); the BCM2835 ARM
Peripherals datasheet (power-on pull states, table 6-31); Raspberry Pi's
Pico-series documentation and its RP2350 A4 stepping note.

### 8.3 Moving the bench to the second Pi

The first Pi, arm32v6-01, goes into the
[Living Picture](README.md#the-living-picture)'s frame, with the shield
and the three drivers of §8.1. The bench moves to its twin, arm32v6-02,
and keeps the three motors. Until the new shield and drivers are here,
nothing changes. The Living Picture's half of the move is in its
[`PLAN.md`](https://github.com/jkulcsar/living-picture/blob/master/PLAN.md#when-the-pis-swap-roles),
"When the Pis swap roles". It retires this repository's bridge on
arm32v6-01, after step 6 below.

1. [ ] **Order** the shield and the drivers (§8.1), and caps for the
   microstep positions, as the shield comes without them: 1/16 takes one
   cap per driver. Nothing else is needed: the 12 V / 1.5 A supply and
   its jack adapter stay with the bench (decided 2026-12-12), and the set
   of jumper wires is enough for both shields, as each takes nine F/F
   wires and the set has twenty.
2. [ ] **The Pi.** Switch on arm32v6-02 and give it a fixed address on
   the network. pigpio v79 is already built there, and its self-test
   passed (2026-11-08), so go on with step 2 of
   [`pi/bridge/README.md`](pi/bridge/README.md#install-on-a-pi), then the
   first two of its "First checks on the Pi", which need no motors.
3. [ ] **The new shield and drivers.** Repeat the three checks of §8.1
   and find the EN corner: the answers of 2026-11-30 are the first
   shield's. Read the sense resistors on the new drivers: I = 2 × Vref
   holds for R100. With everything off, fit the caps and the drivers and
   wire the shield to the Pi (§4.1, §8.1).
4. [ ] **The supply, then the motors.** The Living Picture may still want
   the motors for tests; its list says which. Then switch the 12 V off,
   unplug the motors from the first shield, and move the supply to the
   new one. Set every driver's Vref before its motor is connected (§8.2,
   rule 2). Don't trust the setting a driver comes with: one of the first
   three came at 1.66 V, which is 3.3 A. Then the 12 V off, the motors in.
5. [ ] **The robot page.** Change the default address in
   [`src/hardware/panel.ts`](src/hardware/panel.ts) to arm32v6-02's, and
   wherever else arm32v6-01 or its address is named: §5 above,
   [`src/hardware/README.md`](src/hardware/README.md) and the comment in
   `bridge.live.test.ts`. The page also remembers its settings in the
   browser, so type the new address into its folder once. Until then it
   can still connect to arm32v6-01, which is about to drive the frame.
6. [ ] **Run** a taught path on all three motors from the robot page:
   MATCH for each, and every shaft back at its paper pointer.
7. [ ] **This file.** Say in §8.1 that the results of 2026-11-30 are the
   first shield's, now in the frame, and add the new shield's. Drop
   "Still to buy", and say in §2 that one of the two Pis is the frame's.
