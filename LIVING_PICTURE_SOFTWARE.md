# Living picture — the software plan (moved)

The software plan for the living picture, a pen plotter in a picture frame
that draws a new picture every few hours, moved on 2026-12-04 to the Living
Picture project's own repository, [living-picture](https://github.com/jkulcsar/living-picture), where it
became that repository's founding plan, [`PLAN.md`](https://github.com/jkulcsar/living-picture/blob/master/PLAN.md),
next to the build plan.

The draft kept here, written on 2026-12-03 and never changed since, is at
commit `b1ed0bf`:
[`LIVING_PICTURE_SOFTWARE.md` at b1ed0bf](https://github.com/jkulcsar/retraject/blob/b1ed0bf/LIVING_PICTURE_SOFTWARE.md).
The plan has moved on from it: the engine is one Rust crate instead of
TypeScript, compiled to WebAssembly for the browser and natively for the
Pi, and the frame service and the bridge's version 2 are to be written in
Rust as well, with Node gone from the Pi.
