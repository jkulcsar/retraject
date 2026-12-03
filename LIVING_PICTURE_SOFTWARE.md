# Living picture — the software plan

*The software track of [`LIVING_PICTURE.md`](LIVING_PICTURE.md), which is
the build plan for the frame. That plan's phases mention software here and
there (the plotter software in Phase 2, the player in Phase 4, the content
engine in §5); this document gathers it into one application with its own
architecture and phases.*

**Status: draft for review, 2026-12-03.** The decisions it needs from you
are in §11. Once the first one is settled, this document moves into the
new repository as its founding plan, as `REVIVAL.md` was for retraject.

## 1. What the software has to do

Seen from the wall, the frame draws a new picture every few hours, keeps
every drawing on the paper roll and later rolls them back into view. It
does this alone: no cloud, no browser at run time. Two commercial wall
robots, Scribit and iBoardbot, stopped working when their makers' servers
went down.

Seen from a phone or the Mac, there is an app, served by the frame itself,
to choose what it draws and to see what it is doing.

The jobs, grouped:

| Job | What it covers |
|---|---|
| Make pictures | generators, SVG uploads, the composer (clip, simplify, join, ink cap), path order, budget, captions |
| Draw them | the motion plan for CoreXY and the pen, step encoding, playing through the bridge, the pen servo, homing |
| Live with them | the schedule (live and gallery modes), quiet hours, the paper roll and its margin marks, power cuts, the log |
| Show and steer | the app: what is on the wall now, the studio, the queue, the gallery, manual controls, settings |

The host is a Raspberry Pi 1 B+: one ARMv6 core at 700 MHz, 426 MB of
usable memory, an SD card with 54 GB free. Its limits shape the plan
(§7).

## 2. Architecture

```
 Phone or Mac, any browser on the home WiFi            Frame Pi (Pi 1 B+)
┌──────────────────────────────┐               ┌─────────────────────────────────────────┐
│ The app, served by the Pi    │  http + ws    │ frame service (Node 22, TypeScript)     │
│  studio: generate, preview   ├──────────────►│  API · app files · scheduler · player   │
│  queue · gallery · controls  │◄──────────────┤  store on the SD card · engine          │
│  engine (the same code)      │ live status   │          │ ws://localhost:8765          │
└──────────────────────────────┘               │          ▼                              │
                                               │ bridge (Python, exists) → pigpiod       │
                                               └──────────┬──────────────────────────────┘
                                                          │ GPIO
                                                          ▼
                              shield + drivers → M1, M2 (CoreXY), M3 (paper)
                              pen servo · hall sensors · mark sensor · tilt sensor
```

| Component | Where | Language | State |
|---|---|---|---|
| **Engine** | the browser and the Pi | TypeScript, no DOM | the generators exist as a JavaScript prototype; the rest is new or comes from retraject |
| **App** | the browser, served by the Pi | TypeScript | new |
| **Frame service** | the Pi, a systemd service | TypeScript on Node 22 | new |
| **Bridge** | the Pi, a systemd service | Python | exists (`pi/bridge/`); grows into version 2 (§6) |
| **pigpiod** | the Pi, a systemd service | C | installed |

Four principles:

- **One engine, two places.** The same code runs in the browser for the
  preview and on the Pi for the drawing. What you preview is what gets
  drawn.
- **The Pi owns the drawing.** The app is a remote control. Closing it, or
  the phone being away, changes nothing on the wall.
- **Only the bridge is real-time.** Everything else may be slow, as long as
  it never competes with the bridge for the CPU while a drawing plays
  (§7).
- **Pictures are files.** A picture is its recipe (family, parameters,
  seed, engine version) and its paths in millimetres. Motion plans and step
  records are derived from them and can be recomputed, for example after a
  calibration change.

## 3. The engine

```
generator ─┐
           ├─► composer ─► path order ─► budget ─► caption ─► motion planner ─► encoder
SVG upload ┘   (clip, simplify, join, ink cap)                (CoreXY, pen)     (bridge records)
```

- **Generators.** The seven families of `prototypes/generators/`, ported to
  TypeScript: Chladni figures, flow past a spinning cylinder, the Kármán
  vortex street, the Bohmian double slit, the harmonograph, curl-noise
  flow and sweeps. Each is a pure function of its parameters and a seed.
  The prototype drew for 460 × 330 mm (sweeps for 350 × 330 mm); the port
  draws for the kit's 420 × 297 mm.
- **SVG import.** Curves flattened to about 0.1 mm (`LIVING_PICTURE.md`
  Phase 2, step 7).
- **Composer, path order, budget.** From the prototype: clipping,
  simplifying to 0.1 mm, joining ends within 0.15–0.5 mm, the ink cap per
  5 mm square, and nearest-neighbour ordering with reversal. Once the
  motion planner exists, the budget uses its real drawing time instead of
  the prototype's estimate.
- **Captions.** Family, parameters, seed and date in the margin, in a
  single-stroke Hershey font.
- **Motion planner.** New, and the heart of the drawing:
  - CoreXY: motor A = k·(x + y), motor B = k·(x − y), with k in steps per
    mm.
  - A look-ahead planner with constant acceleration: each segment gets a
    trapezoidal speed profile, and corners get speeds that keep the pen
    within a set deviation. This is the approach of Michael Fogleman's
    `axi` and of saxi; it is written fresh here. Its profiles come from
    retraject's trajectory laws, extended from rest-to-rest to non-zero
    entry and exit speeds.
  - Pen up and pen down as timed events with a settle time, at saxi's
    starting speeds (pen down 50 mm/s at 200 mm/s², pen up 200 mm/s at
    400 mm/s²), limited by what the Pi 1 can play (§7).
- **Encoder.** From retraject (`src/hardware/encode.ts`): step times on a
  20 kHz grid, merged into the bridge's records with keep-alives, on an
  absolute step grid so a drawing ends exactly on its last vertex.

**Tests.**
- The ported generators reproduce the prototype: the same seed gives the
  same paths and the same budget.
- The planner never exceeds a speed or acceleration limit on either motor,
  passes through every vertex, and stops at rest.
- The encoder keeps retraject's invariants: exact step counts, minimum
  spacing, home on a closed drawing.

## 4. The frame service

The service on the Pi. It runs the frame and answers the app.

- **Store.** Files on the SD card:
  - `pictures/<id>/`: the recipe, the paths, and a preview SVG;
  - `plans/<id>.records`: the step records, derived. A 40-minute drawing at
    an average of 2,000 records/s is about 20 MB.
  - A **journal**: one append-only file of everything that happens, such
    as picture added, drawing started, path 412 finished, paper advanced,
    powered on, homed. The service rebuilds its state from the journal at
    start: the queue, the roll's position, what is on the wall. That is
    what makes power cuts survivable, and the journal doubles as the log
    the app shows.
- **Scheduler.** Live mode (draw, cap, park, advance), gallery mode
  (rewind to an earlier mark, show), quiet hours. It needs the right time,
  and the Pi has no battery clock: it does not draw until the clock is
  synchronised over the network (§10).
- **Player.**
  - Streams a plan's records to the bridge with retraject's
    `BridgeClient`, which runs unchanged on Node 22's built-in WebSocket.
  - Writes progress to the journal path by path.
  - After a power cut it homes, then resumes at the first unfinished path.
- **Engine work** happens between drawings: generating, planning and
  encoding the next picture while the current one hangs. While a drawing
  plays, the player only reads finished records from the SD card.
- **API.** HTTP with JSON, plus one WebSocket for live status. A first
  sketch:

  | Call | What it does |
  |---|---|
  | `GET /api/status` | the mode, what is on the wall, the drawing's progress, the next picture and when |
  | `GET`, `POST /api/pictures` | list pictures; add one (recipe and paths) |
  | `POST /api/queue` | queue, reorder or remove pictures |
  | `POST /api/control/…` | pen up or down, jog, home, park, paper advance, e-stop |
  | `GET /api/journal?since=` | the log |
  | `GET`, `PUT /api/settings` | calibration, speeds, schedule, quiet hours |
  | `WS /api/live` | pen position, progress and journal events as they happen |

  The API is the contract a later mobile app uses too.
- **The app's files** are served by the same service. Since the page comes
  from the Pi over plain http, it can open the Pi's `ws://` sockets, which
  the public https site cannot (`src/hardware/README.md` §7).

## 5. The app

Phone first, usable on the Mac. Screens:

- **Now.** The picture on the wall; while drawing, the progress with the
  live pen position drawn on the preview, and the time left; the next
  picture and when.
- **Studio.** Pick a family, its parameters and a seed; see the picture,
  its budget (drawing time, line length, pen lifts) and the ink preview
  that darkens where lines pile up. Add it to the queue, or a whole series
  for a roll ("Chladni modes, climbing, 15 pictures"). Upload an SVG.
- **Queue and schedule.** The order, live or gallery mode, quiet hours.
- **Gallery.** The roll so far, each picture with its recipe; bring one
  back into view.
- **Controls.** Pen, jog, home, park, paper, e-stop, and calibration:
  steps per mm, pen heights, speeds.
- **Journal.** The log.

Toolchain as in retraject: TypeScript, Vite, vitest. Retraject's chart and
scene code is at hand for a "virtual plotter" that draws the plan with its
real timing. Because the studio needs no Pi, it can also be published on
GitHub Pages, as retraject is, for designing pictures anywhere.

A mobile app comes later, on the same API. A first step costs nothing:
the web app added to the phone's home screen.

## 6. The bridge, version 2

The plotter needs four things the bench bridge lacks:

1. **Pen events in the timeline.** The servo moves at exact points between
   steps, with a settle time, through pigpio's `gpioServo` on GPIO 12. Not
   hardware PWM, which would cancel the running step waves
   (`LIVING_PICTURE.md` §6).
2. **Drivers held on for a whole drawing.** Version 1 switches the drivers
   off after every run. A drawing must be one run, or the drivers must
   stay on between runs: upright, a CoreXY with limp motors lets the
   carriage drop.
3. **Moves that stop on a sensor.** Homing on the hall sensors, and
   advancing the paper to the next margin mark. The bridge stops the wave
   when the sensor's pin changes and reports how far it got.
4. **Sensor reads.** The tilt sensor (an ADXL345 on I2C), and the pen rack's
   slot sensors in Phase 6.

Version 2 still speaks version 1 (HELLO carries the version), so
retraject's bench page keeps working against it.

## 7. The Pi 1's limits, in numbers

**Step records.**
- The Pi 1 plays about 5,000 records/s safely. On the bench (2026-12-03),
  one motor at 6,000 steps/s took 79–92 % of each wave's play time just to
  build the next wave.
- With a GT2 belt on 20-tooth pulleys (40 mm per motor turn; to be
  confirmed on the kit) and 1/16 microsteps, k = 80 steps per mm.
- In CoreXY the two motors turn at k·|vx + vy| and k·|vx − vy|. Their steps
  rarely coincide, so the records add up to as much as 2·k·v:
  - 8,000 records/s at the plan's 50 mm/s pen-down speed;
  - 32,000 records/s at the 200 mm/s pen-up speed.

  Both are over the limit.
- At 1/8 microsteps, k = 40 steps per mm, a step of 0.025 mm, still far
  finer than a 0.3 mm line. Pen down at 50 mm/s needs 4,000 records/s,
  which fits. Pen-up travel stays at about 60 mm/s.
- The TMC2209 drivers planned for the frame smooth any setting to 256
  microsteps internally, so 1/8 stays smooth and quiet on them.
- To win back fast pen-up travel:
  - build the waves in C instead of Python, in the bridge;
  - or accept slower travel: sweeps are mostly pen-down;
  - or, as a fallback, a newer Pi.

  S3 measures before anything is decided.

**CPU.**
- At its limit the bridge uses most of the single core. Engine work
  therefore runs between drawings, never during one (§4).

**Memory.**
- 426 MB, of which 118 MB are in use today. The frame service's share is
  measured in S0.

**Clock.**
- The Pi has no battery clock. After a power cut it learns the time only
  over the network (§10).

## 8. What comes from retraject

| From retraject | Used for | How |
|---|---|---|
| `src/trajectory/` | speed profiles in the motion planner | copied, extended to non-zero entry and exit speeds |
| `src/stepper/` | step times on the 1997 grid | copied |
| `src/hardware/` | records, the encoder's merge, `BridgeClient` | copied; `BridgeClient` runs unchanged on Node |
| `pi/bridge/` | the executor | copied; grows into version 2 |
| `pi/wifi/` | the WiFi watchdog and network tests | copied |
| `prototypes/generators/` | the generators, composer, ink preview | ported to TypeScript, with tests against the prototype |
| `src/charts.ts`, `src/scene/` | the virtual plotter, speed charts | as needed |

Copied rather than shared: retraject is finished and public, and copying
means neither project has to stay compatible with the other. Each copied
file names the retraject commit it came from.

## 9. Phases

The software track runs alongside the hardware phases of
`LIVING_PICTURE.md`. S0 to S3 need no plotter, so they fill the wait for
the kit. Every phase ends with a gate, as in the build plan.

### S0: the foundation

1. The repository, the toolchain (TypeScript, Vite, vitest, CI running the
   tests on every push), and the modules copied from retraject with their
   tests.
2. Node 22 on the bench Pi (the unofficial ARMv6 build, installed under
   `/opt`, no system service yet). Run the prototype's generators and a
   sweep render on the Pi 1, and time them.

**Gate:**
- Every copied test passes in the new repository.
- The Pi 1's timings are known, and the decision is made: Node on the Pi,
  or the fallback. In the fallback, the frame service is Python, the
  generators run only in the browser, and the motion planner and encoder
  are ported to Python.

### S1: the engine and the studio

1. Port the generators, composer, path order, budget and ink preview.
2. Add captions and SVG import.
3. Build the studio screen, running on the Mac.

**Gate:**
- All seven families reproduce the prototype's pictures and budgets from
  the same seeds.
- A picture's recipe regenerates it exactly.

### S2: the frame service and the app on the Pi

1. The store, the journal and the API.
2. The Now, Queue and Journal screens.
3. The service installed on the bench Pi, serving the app.

**Gate:**
- From the phone, open the app on the Pi, make a picture in the studio and
  send it to the queue.
- Pull the power plug. After the reboot, the queue and the journal are
  intact.

### S3: motion on the bench

1. The motion planner and encoder for CoreXY and the pen.
2. Bridge version 2: pen events, drivers held on, moves stopped by a
   sensor.
3. The virtual plotter in the app.
4. The record-rate test at 1/8 microsteps, with two motors stepping
   independently as CoreXY makes them.

**Gate:**
- A studio picture "drawn in the air" on the bench: motors X and Y stand in
  for A and B, every step count matches the plan, and the virtual
  plotter's trace matches the picture.
- Pen events appear on GPIO 12: on a 9 g servo, or as a meter reading.
- The microstepping and speeds for the frame are chosen.

### S4: on the kit (hardware Phases 2 and 3)

1. Calibration: steps per mm, squareness, pen heights.
2. Homing with the hall sensors, and the Controls screen.
3. The tilt sensor picks the park border and the pen preload.

**Gate:** the hardware Phase 2 gate (a square drawn ten times, under
0.3 mm spread), driven from the app.

### S5: the living cycle (hardware Phase 4)

1. The scheduler with live and gallery modes and quiet hours.
2. The paper advance with its margin marks.
3. Resuming after a power cut.
4. The Gallery screen.

**Gate:** the hardware Phase 4 gate: ten pictures on the schedule,
replayed in order within 1 mm, with a power cut in the middle.

### S6: colours (hardware Phase 6)

Layers by stroke colour, and the pick, verify, draw, return sequence.

**Gate:** the hardware Phase 6 gate.

### S7: autonomy and reach

1. A curator on the Pi generates series for a roll without the app.
2. The mobile app.

## 10. Risks

| Risk | Retired by |
|---|---|
| Node 22 doesn't run, or is too slow, on the Pi 1 | the S0 benchmark; the fallback is in S0's gate |
| Node 22 is the last Node line built for ARMv6; its security support ends 2027-04-30 | the frame is reachable only on the home network; a newer Pi runs current Node with the same code |
| The Pi 1 cannot play CoreXY at the planned speeds | the S3 record-rate test; 1/8 microsteps; waves built in C; slower pen-up travel |
| The carriage drops upright when a run ends | bridge version 2 holds the drivers on (S3); the hardware Phase 3 parking test |
| A power cut mid-drawing loses the place | the journal and homing; the S2 and S5 gates |
| A wrong clock after a power cut with no network | no drawing until the time is synchronised; if that proves too fragile, a battery clock module (DS3231) on the I2C bus the tilt sensor uses |
| SD card wear or corruption | few writes, an append-only journal, an export of the store from the app |
| Anyone on the WiFi can drive the frame | acceptable at home; a PIN for the controls later if wanted |

## 11. Decisions to confirm

1. **A new repository, `living-picture`,** separate from retraject, with
   retraject's modules copied in (§8). It stays on the Mac until you
   choose GitHub, public or private.
2. **Node 22 on the Pi 1, TypeScript end to end,** if S0's benchmark
   agrees. The bridge stays Python.
3. **Preact for the app's screens.** It weighs a few kilobytes, writes
   screens the way React does, and fits Vite as it is. Retraject's pages
   are plain TypeScript, which suits single explorer pages, not an app
   with a dozen screens sharing live state.
4. **Which Pi becomes the frame.** arm32v6-01 has the bridge and is the
   bench. The proposal: develop on it until the kit arrives, then decide
   whether it moves into the frame or arm32v6-02 takes over.
