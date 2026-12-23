/**
 * A/B benchmark harness: baseline (bench/.work/baseline/src) vs current
 * (bench/.work/current/src) interleaved in one page load, several rounds,
 * medians reported — controls for page-level state and thermal/GC noise
 * that plagues separate-page-load comparisons (±50% variance observed).
 *
 * Methodology notes (see bench/README.md for the full rationale):
 *  - Both kits must resolve "react"/"react-dom" to the SAME copy (this repo's
 *    node_modules) or the library's useLayoutEffect build never runs and this
 *    only measures vdom diffing (~1.5ms) instead of the real DOM build
 *    (~25ms). bench/run.ts verifies this after bundling.
 *  - Each iteration is flushSync(render) followed by a queueMicrotask tick,
 *    because the library defers its DOM build to a queueMicrotask flush
 *    (see scheduleBuild in src/SlotText.tsx); the tick lets that flush land
 *    inside the measured window.
 *  - Start is gated on a short setTimeout, never requestAnimationFrame —
 *    rAF never fires in a backgrounded tab, which would hang the benchmark.
 */
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import {
  SlotNumber as NumBaseline,
  SlotText as TextBaseline,
} from "./.work/baseline/src/index";
import {
  SlotNumber as NumCurrent,
  SlotText as TextCurrent,
} from "./.work/current/src/index";

declare global {
  interface Window {
    __abResults?: Record<string, string>;
    __benchDone?: boolean;
    __benchError?: string;
  }
}

const LONG_TEXT = "The Quick Brown Fox 12345 jumps over 67890 Lazy Dogs ABCXYZ";
const CJK_TEXT = "股票代碼 7203 豐田汽車 上漲 3.5% 收盤價 2891 日圓";

const tick = (): Promise<void> => new Promise((r) => queueMicrotask(r));

/**
 * Let the browser finish a frame (untimed). Without this the whole run is one
 * long task: nothing paints, cancelled animations are never collected, and every
 * scenario gets slower the later it runs. Hidden tabs never fire rAF, so they
 * yield a plain macrotask instead (MessageChannel is not throttled there).
 */
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    const post = () => port2.postMessage(null);
    if (document.visibilityState === "visible") nativeRaf(post);
    else post();
  });

type Kit = { Text: typeof TextBaseline; Num: typeof NumBaseline };

const KITS: Record<"baseline" | "current", Kit> = {
  baseline: { Text: TextBaseline, Num: NumBaseline },
  current: { Text: TextCurrent, Num: NumCurrent },
};

const VERSIONS = ["baseline", "current"] as const;
type Version = (typeof VERSIONS)[number];

const SCENARIOS = [
  "long-text",
  "cjk-text",
  "counter-churn",
  "burst-10",
  "update-24",
  "mount-24",
  "mount-200",
] as const;
type ScenarioName = (typeof SCENARIOS)[number];

const samples: Record<string, number[]> = {};

async function scenario(
  name: ScenarioName,
  version: Version,
  iters: number,
  render: (root: Root, kit: Kit, i: number) => void | Promise<void>,
): Promise<void> {
  const kit = KITS[version];
  const stage = document.getElementById("stage");
  if (!stage) throw new Error("missing #stage element");
  const el = document.createElement("div");
  stage.appendChild(el);
  const root = createRoot(el);
  const key = `${name}/${version}`;
  samples[key] = samples[key] ?? [];
  // warmup — excluded from measurement, primes JIT + first-mount cost.
  await render(root, kit, -1);
  await tick();
  for (let i = 0; i < iters; i++) {
    await nextFrame();
    runFrameCallbacks();
    settle();
    const t0 = performance.now();
    await render(root, kit, i);
    await tick();
    runFrameCallbacks();
    // Force the layout the browser would otherwise do at the next frame, so
    // work deferred past our own code is still charged to the version causing it.
    settle();
    (samples[key] as number[]).push(performance.now() - t0);
  }
  root.unmount();
  el.remove();
  await tick();
}

/**
 * The library may defer work to requestAnimationFrame. Take over the callbacks
 * and run them inside the timed window, so that work is charged to the version
 * that scheduled it.
 */
const nativeRaf = window.requestAnimationFrame.bind(window);
let frameCallbacks: FrameRequestCallback[] = [];
window.requestAnimationFrame = (cb) => frameCallbacks.push(cb);
function runFrameCallbacks(): void {
  const callbacks = frameCallbacks;
  frameCallbacks = [];
  for (const cb of callbacks) cb(performance.now());
}

/** Flush pending style + layout. */
function settle(): void {
  document.getElementById("stage")?.getBoundingClientRect();
}

/** `n` counters; a changing `gen` remounts them, a stable one updates them. */
function grid(kit: Kit, n: number, i: number, gen: number): ReactElement {
  return (
    <div key={gen}>
      {Array.from({ length: n }, (_, k) => (
        <kit.Num key={k} value={1000 + k * 97 + i} />
      ))}
    </div>
  );
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] as number;
}

async function run(): Promise<void> {
  const fmt: Intl.NumberFormatOptions = { style: "currency", currency: "USD" };
  // Scenarios are the outer loop and the two versions run back to back in
  // alternating order (AB, BA, AB…), so drift and "second one pays" effects
  // cancel out: comparing a ref with itself should report ~1.0x.
  const ROUNDS = 8;
  const each = async (
    name: ScenarioName,
    iters: number,
    render: (root: Root, kit: Kit, i: number) => void | Promise<void>,
  ): Promise<void> => {
    for (let round = 0; round < ROUNDS; round++) {
      const order = round % 2 ? [...VERSIONS].reverse() : VERSIONS;
      for (const version of order) await scenario(name, version, iters, render);
    }
  };
  await each("long-text", 12, (root, kit, i) =>
    flushSync(() => root.render(<kit.Text text={`${LONG_TEXT} ${i}`} />)),
  );
  await each("cjk-text", 12, (root, kit, i) =>
    flushSync(() => root.render(<kit.Text text={`${CJK_TEXT}${i}`} />)),
  );
  await each("counter-churn", 40, (root, kit, i) =>
    flushSync(() =>
      root.render(
        <kit.Num value={1234567.89 + i * 137.41} format={fmt} counter cents />,
      ),
    ),
  );
  // Ten values between two paints, as from a fast data stream.
  await each("burst-10", 12, async (root, kit, i) => {
    for (let k = 0; k < 10; k++) {
      flushSync(() =>
        root.render(<kit.Num value={1000 + i * 970 + k * 97} format={fmt} />),
      );
      await tick();
    }
  });
  await each("update-24", 8, (root, kit, i) =>
    flushSync(() => root.render(grid(kit, 24, i, 0))),
  );
  await each("mount-24", 8, (root, kit, i) =>
    flushSync(() => root.render(grid(kit, 24, i, i))),
  );
  await each("mount-200", 4, (root, kit, i) =>
    flushSync(() => root.render(grid(kit, 200, i, i))),
  );

  const results: Record<string, string> = {};
  const lines: string[] = [];
  for (const name of SCENARIOS) {
    const b = median(samples[`${name}/baseline`] ?? []);
    const c = median(samples[`${name}/current`] ?? []);
    const line = `${name}: baseline ${b.toFixed(3)}ms -> current ${c.toFixed(3)}ms (${(b / c).toFixed(2)}x)`;
    results[name] = line;
    lines.push(line);
  }

  window.__abResults = results;
  window.__benchDone = true;
  const pre = document.getElementById("results");
  if (pre) pre.textContent = lines.join("\n");
  await fetch("/results", { method: "POST", body: lines.join("\n") });
}

setTimeout(() => {
  run().catch((e: unknown) => {
    const message = e instanceof Error ? (e.stack ?? e.message) : String(e);
    window.__benchError = message;
    window.__benchDone = true;
    const pre = document.getElementById("results");
    if (pre) pre.textContent = `ERROR: ${message}`;
  });
}, 100);
