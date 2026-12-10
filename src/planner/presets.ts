/**
 * Canned programs for the R6 arm, loadable from the robot page's buttons
 * and its `?demo=` links. Waypoints are in degrees, one row per pose, all
 * six joints, as a teach pendant would list them; `presetPath` turns a
 * preset into the radians the planner takes.
 *
 * Both start and end at the R6 home pose (0, 50, −60, 0, 40, 0), so on the
 * bench every motor finishes on the step it started from.
 */
import type { LawId } from "../trajectory";

export interface Preset {
  label: string;
  /** Joint angles in degrees, one row per waypoint. */
  waypointsDeg: readonly (readonly number[])[];
  /** One law per segment: waypointsDeg.length − 1 of them. */
  laws: readonly LawId[];
}

const HOME = [0, 50, -60, 0, 40, 0];

/** A three-segment tour whose middle segment is trapezoidal: its velocity
 * plateau shows between the quintic bells (`?demo=path`). */
export const SAMPLE_PATH: Preset = {
  label: "sample path",
  waypointsDeg: [HOME, [70, -85, 100, 45, -60, 90], [-40, 40, -55, -30, 60, -20], HOME],
  laws: ["quintic", "trapezoidal", "quintic"],
};

/**
 * Fifteen moves for a longer bench run (`?demo=long`), about 37 s on the
 * page's joint limits. J1, J2 and J3 drive motors X, Y and Z, so the
 * program exercises them alone, together, in small jogs and in long
 * sweeps, under every law but linear (its instant start would make a
 * stepper skip).
 */
export const LONG_RUN: Preset = {
  label: "long run",
  waypointsDeg: [
    HOME,
    [90, 50, -60, 0, 40, 0], //          1  X alone, a quarter turn
    [90, -20, -60, 0, 40, 0], //         2  Y alone
    [90, -20, 60, 0, 40, 0], //          3  Z alone
    [-60, 30, 20, 30, 0, 45], //         4  all three; X reverses 150°
    [-50, 40, 10, 30, 0, 45], //         5  a 10° jog on all three
    [120, -40, -100, -45, 60, -90], //   6  large moves on all three
    [0, 0, 0, 0, 0, 0], //               7  everything to zero
    [45, 45, 45, 45, 45, 45], //         8
    [-45, -45, -45, -45, -45, -45], //   9  the mirror image
    [-170, 60, -120, 0, 30, 0], //       10
    [170, 60, -120, 0, 30, 0], //        11 X turns 340°, almost a full turn
    [30, 100, 80, 0, 40, 0], //          12
    [30, -100, -80, 0, 40, 0], //        13 Y 200° and Z 160° together
    [60, 20, 0, 90, 0, 90], //           14
    HOME, //                             15 home
  ],
  laws: [
    "quintic", "trapezoidal", "quintic", "cubic", "quintic",
    "trapezoidal", "bangBang", "quintic", "cubic", "trapezoidal",
    "quintic", "quintic", "trapezoidal", "bangBang", "quintic",
  ],
};

export const PRESETS = { path: SAMPLE_PATH, long: LONG_RUN } as const;
export type PresetId = keyof typeof PRESETS;

/** A preset as the planner takes it: waypoints in radians, laws copied. */
export function presetPath(preset: Preset): { waypoints: number[][]; laws: LawId[] } {
  const RAD = Math.PI / 180;
  return {
    waypoints: preset.waypointsDeg.map((row) => row.map((d) => d * RAD)),
    laws: [...preset.laws],
  };
}
