/**
 * The explorer's bench panel: connect to the Pi bridge, map three joints
 * to the three motors, run the current plan on the motors while the 3D
 * robot replays it, and check the Pi's step counts against the plan.
 *
 * Settings persist per browser (localStorage), wrapped so a blocked store
 * only costs the convenience.
 */
import type { FolderApi } from "tweakpane";
import type { PlannedPath } from "../planner/path";
import type { MotionState } from "../trajectory";
import {
  PI1_MAX_RECORD_RATE,
  encodePlannedPath,
  encodeSampled,
  stepsPerRadian,
  type AxisMap,
  type EncodedRun,
} from "./encode";
import { STATUS_NAMES } from "./protocol";
import { BridgeClient, compareDone } from "./socket";

export interface BenchPlan {
  duration: number;
  label: string;
  jointCount: number;
  /** Present for rest-to-rest paths: encoded through the 1997 quantizer. */
  path?: PlannedPath;
  stateAt(t: number): readonly MotionState[];
}

export interface BenchPanelDeps {
  getPlan(): BenchPlan | null;
  /** Start the on-screen replay; called the moment the motors start. */
  play(): void;
  status: HTMLElement;
  jointLabels: readonly string[];
}

const MOTORS = ["X", "Y", "Z"] as const;
const STORE_KEY = "retraject.bench";

interface Settings {
  url: string;
  x: number;
  y: number;
  z: number;
  stepsPerRev: number;
  microsteps: number;
  ratio: number;
}

const DEFAULTS: Settings = {
  url: "ws://192.168.10.106:8765",
  x: 0,
  y: 1,
  z: 2,
  stepsPerRev: 200,
  microsteps: 16,
  ratio: 1,
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    // private window or blocked storage: defaults
  }
  return { ...DEFAULTS };
}

function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(s));
  } catch {
    // not persisted; the panel still works
  }
}

export function createBenchPanel(folder: FolderApi, deps: BenchPanelDeps): void {
  const settings = loadSettings();
  let client: BridgeClient | null = null;
  let running: AbortController | null = null;
  const lines: string[] = [];

  const show = (...text: string[]) => {
    lines.splice(0, lines.length, ...text);
    deps.status.hidden = lines.length === 0;
    deps.status.textContent = lines.join("\n");
  };

  const insecure = location.protocol === "https:";
  if (insecure) {
    show(
      "Bench  this page is served over https, which cannot open the Pi's ws:// socket.",
      "Run the explorer locally (npm run dev) or from the Pi to drive the motors.",
    );
  }

  const jointOptions = Object.fromEntries(deps.jointLabels.map((label, i) => [label, i]));
  folder.addBinding(settings, "url", { label: "bridge" }).on("change", () => saveSettings(settings));
  for (const [i, motor] of MOTORS.entries()) {
    const key = (["x", "y", "z"] as const)[i];
    folder
      .addBinding(settings, key, { label: `motor ${motor} ←`, options: jointOptions })
      .on("change", () => saveSettings(settings));
  }
  folder
    .addBinding(settings, "microsteps", {
      label: "microsteps",
      options: { "1 (full)": 1, "1/2": 2, "1/4": 4, "1/8": 8, "1/16": 16, "1/32": 32 },
    })
    .on("change", () => saveSettings(settings));
  folder
    .addBinding(settings, "ratio", { label: "motor turns / joint turn", min: 0.25, max: 4, step: 0.25 })
    .on("change", () => saveSettings(settings));

  const axes = (): AxisMap[] => {
    const spu = stepsPerRadian(settings.stepsPerRev, settings.microsteps, settings.ratio);
    return [settings.x, settings.y, settings.z].map((joint) => ({ joint, stepsPerUnit: spu }));
  };

  const motorLine = (run: EncodedRun, k: number) =>
    `${MOTORS[k]} ← ${deps.jointLabels[[settings.x, settings.y, settings.z][k]]}  ${run.pulses[k]} steps, net ${run.net[k] >= 0 ? "+" : ""}${run.net[k]}` +
    (run.saturated[k] ? "  (saturated)" : "");

  const encode = (): EncodedRun | string => {
    const plan = deps.getPlan();
    if (!plan) return "Bench  teach a path (or a line move) first.";
    try {
      const minDtUs = client?.hello.minDtUs ?? 30;
      return plan.path
        ? encodePlannedPath(plan.path, axes(), { minDtUs })
        : encodeSampled(plan.duration, plan.stateAt, axes(), { minDtUs });
    } catch (err) {
      return `Bench  ${(err as Error).message}`;
    }
  };

  const connectButton = folder.addButton({ title: "connect" });
  connectButton.disabled = insecure;
  connectButton.on("click", async () => {
    if (client?.isOpen) {
      client.close();
      return;
    }
    show(`Bench  connecting to ${settings.url} …`);
    connectButton.disabled = true;
    try {
      client = await BridgeClient.connect(settings.url);
      const h = client.hello;
      show(
        `Bench  connected: ${h.axes} motors, protocol ${h.version}, chunks of ${h.maxRecords} records, ` +
          `buffer ${h.capacityChunks}, min spacing ${h.minDtUs} µs`,
      );
      connectButton.title = "disconnect";
      client.onclose = () => {
        connectButton.title = "connect";
        client = null;
        if (!running) show("Bench  disconnected.");
      };
    } catch (err) {
      show(`Bench  ${(err as Error).message}`);
    } finally {
      connectButton.disabled = false;
    }
  });

  folder.addButton({ title: "check plan" }).on("click", () => {
    const run = encode();
    if (typeof run === "string") return show(run);
    show(
      `Bench  ${run.records.length} records, ${(run.durationUs / 1e6).toFixed(2)} s, ` +
        `peak ${run.peakRecordRate} records/s (Pi 1 limit about ${PI1_MAX_RECORD_RATE})`,
      ...run.pulses.map((_, k) => motorLine(run, k)),
    );
  });

  folder.addButton({ title: "run on the motors" }).on("click", async () => {
    if (!client?.isOpen) return show("Bench  connect to the bridge first.");
    if (running) return;
    const run = encode();
    if (typeof run === "string") return show(run);
    if (run.saturated.some(Boolean)) {
      return show("Bench  the plan is too fast for the step grid on a motor; slow it down or lower the ratio.",
        ...run.pulses.map((_, k) => motorLine(run, k)));
    }
    if (run.peakRecordRate > PI1_MAX_RECORD_RATE) {
      return show(
        `Bench  this plan needs ${run.peakRecordRate} records/s at its peak; the Pi 1 manages about ${PI1_MAX_RECORD_RATE}.`,
        "Lower the microsteps or the ratio, or slow the plan, then check again.",
      );
    }
    running = new AbortController();
    const total = Math.ceil(run.records.length / client.hello.maxRecords);
    show(`Bench  running: ${run.records.length} records in ${total} chunks …`);
    try {
      const { done, error } = await client.run(run.records, {
        onStart: deps.play,
        onProgress: (p) => show(`Bench  running: ${p.consumed} of ${p.total} chunks played into waves …`),
        signal: running.signal,
      });
      const verdict = compareDone(done, run);
      show(
        `Bench  ${STATUS_NAMES[done.status] ?? done.status}, ${(done.elapsedUs / 1e6).toFixed(2)} s` +
          (done.exact ? "" : ", position not exact: re-home") +
          (error ? `, bridge error: ${error.message}` : ""),
        ...verdict.axes.map(
          (a, k) =>
            `${MOTORS[k]}  ${a.pulses} of ${a.plannedPulses} steps, net ${a.net} (planned ${a.plannedNet})  ${a.match ? "MATCH" : "MISMATCH"}`,
        ),
        verdict.match ? "Every motor played exactly the planned steps." : "",
      );
    } catch (err) {
      show(`Bench  ${(err as Error).message}`);
    } finally {
      running = null;
    }
  });

  folder.addButton({ title: "e-stop" }).on("click", () => {
    if (running) running.abort();
    else client?.estop();
  });
}
