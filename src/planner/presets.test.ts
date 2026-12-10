import { describe, expect, it } from "vitest";
import { PI1_MAX_RECORD_RATE, encodePlannedPath, stepsPerRadian } from "../hardware/encode";
import { R6, homePose } from "../kinematics";
import { LAWS } from "../trajectory";
import { planPath } from "./path";
import { LONG_RUN, PRESETS, presetPath } from "./presets";

const RAD = Math.PI / 180;
/** The robot page's joint limits (robot-main.ts JOINT_LIMITS). */
const PAGE_LIMITS = { maxVelocity: 90 * RAD, maxAcceleration: 180 * RAD };

const plan = (id: keyof typeof PRESETS) => {
  const { waypoints, laws } = presetPath(PRESETS[id]);
  return planPath({
    waypoints,
    laws: laws.map((l) => LAWS[l]),
    limits: R6.joints.map(() => PAGE_LIMITS),
  });
};

describe.each(Object.keys(PRESETS) as (keyof typeof PRESETS)[])("preset %s", (id) => {
  const preset = PRESETS[id];

  it("has one law per segment and starts and ends at home", () => {
    expect(preset.laws).toHaveLength(preset.waypointsDeg.length - 1);
    const { waypoints } = presetPath(preset);
    for (const end of [waypoints[0], waypoints[waypoints.length - 1]]) {
      end.forEach((v, j) => expect(v).toBeCloseTo(homePose(R6)[j], 12));
    }
  });

  it("stays inside every joint's limits", () => {
    for (const wp of presetPath(preset).waypoints) {
      R6.joints.forEach((joint, j) => {
        expect(wp[j]).toBeGreaterThanOrEqual(joint.min);
        expect(wp[j]).toBeLessThanOrEqual(joint.max);
      });
    }
  });

  it("plays on the bench motors: home again, never saturated, within the Pi 1's rate", () => {
    const spr = stepsPerRadian(200, 16, 1);
    const run = encodePlannedPath(plan(id), [0, 1, 2].map((joint) => ({ joint, stepsPerUnit: spr })));
    expect(run.net).toEqual([0, 0, 0]);
    expect(run.saturated).toEqual([false, false, false]);
    expect(run.peakRecordRate).toBeLessThanOrEqual(PI1_MAX_RECORD_RATE);
  });
});

describe("the long run", () => {
  it("is fifteen moves, about 37 s, and streams beyond the bridge's buffer", () => {
    expect(LONG_RUN.waypointsDeg).toHaveLength(16);
    const p = plan("long");
    expect(p.duration).toBeCloseTo(37.11, 1);
    const spr = stepsPerRadian(200, 16, 1);
    const run = encodePlannedPath(p, [0, 1, 2].map((joint) => ({ joint, stepsPerUnit: spr })));
    // More than the six chunks of 1,024 records the bridge can hold, so the
    // run exercises flow control while the motors turn.
    expect(run.records.length).toBeGreaterThan(6 * 1024);
    expect(run.pulses).toEqual([12176, 7820, 9688]);
  });
});
