/**
 * sloteffect — SlotText (and the engine behind SlotLetter/SlotNumber).
 *
 * A hidden text run (kept for sizing, kerning and accessibility) is measured to
 * find each grapheme's real, kerned box. Every animatable grapheme then gets an
 * absolutely-positioned reel placed on that box; the reel spins from a random
 * same-kind glyph and *lands on its own glyph and stays there*. Because the reel
 * that animates is also the reel shown at rest, nothing is ever swapped out at
 * the end — so characters never shift, in any axis, once the roll settles.
 *
 * Each value is a self-contained animation: the previous roll is dropped and the
 * new text spins in from scratch (no morph from one value to the next). Digits
 * and same-case Latin letters roll their charset, ideographs and other scripts
 * spin through random in-script glyphs; symbols (currency, separators, spaces)
 * and emoji never spin. Honors `prefers-reduced-motion`.
 *
 * Only the *DOM nodes* are carried over: cells, strips and their animations are
 * recycled from value to value, so an update writes just what differs.
 */
import { type CSSProperties, useLayoutEffect, useRef } from "react";
import {
  buildRoll,
  charsetOf,
  chooseReel,
  DEFAULT_SPIN_POOL,
  DIGITS,
  glyphKind,
  hashSeed,
  loopRoll,
  makeRng,
  padOvershoot,
  prefersReducedMotion,
  ROW_H,
  rollDuration,
  SLOT_EASING,
  type SlotDirection,
  safeEasing,
  segmentWithOffsets,
} from "./reel";

/** Steady (un-jittered) roll duration used when `randomSpin` is off. */
const STEADY_COIN = 0.5;

/** Viewport and motion settings, read once per flush for all its jobs. */
interface FlushContext {
  reducedMotion: boolean;
  width: number;
  height: number;
}

/**
 * A build split into the scheduler's phases: `measure` (layout reads of the
 * hidden text), `mutate` (DOM writes — fill the cells), `remeasure` (layout
 * reads of the filled strips) and `commit` (transforms and animation starts).
 */
interface BuildJob {
  measure(ctx: FlushContext): void;
  mutate(): void;
  remeasure(): void;
  commit(): void;
}

// Pending builds, one per instance: scheduling another supersedes the first,
// which then never touches the DOM.
let queued = new Map<CellPool, BuildJob>();
let deferred = new Map<CellPool, BuildJob>();
/** Instances already built since the last frame was painted. */
const builtThisFrame = new Set<CellPool>();

/**
 * Shared build scheduler. Alternating one instance's layout reads with
 * another's DOM writes forces a synchronous layout per instance — a page of
 * counters updating together would thrash layout N times per frame. Instead
 * every build scheduled in the same task is flushed together in a microtask
 * (after React's commit, still before paint), one phase at a time across all
 * jobs, so a whole flush costs two forced layouts no matter how many slots update
 * at once — the two the browser would need before painting anyway.
 *
 * An instance builds at most once immediately per frame; further values within
 * that frame wait for its `requestAnimationFrame`, which still runs before
 * paint. So a value streaming in faster than the display refreshes costs one
 * build per frame (and nothing at all in a hidden tab), and looks the same: the
 * builds skipped are ones that would have been replaced before being painted.
 */
function scheduleBuild(pool: CellPool, job: BuildJob): void {
  if (builtThisFrame.has(pool)) {
    deferred.set(pool, job);
    return;
  }
  queued.set(pool, job);
  if (queued.size > 1) return; // a flush is already on its way
  queueMicrotask(() => {
    const jobs = queued;
    queued = new Map();
    flush(jobs);
  });
}

function cancelBuild(pool: CellPool): void {
  queued.delete(pool);
  deferred.delete(pool);
}

function flush(jobs: Map<CellPool, BuildJob>): void {
  if (jobs.size === 0) return;
  const ctx: FlushContext = {
    reducedMotion: prefersReducedMotion(),
    width: window.innerWidth,
    height: window.innerHeight,
  };
  for (const job of jobs.values()) job.measure(ctx);
  for (const job of jobs.values()) job.mutate();
  for (const job of jobs.values()) job.remeasure();
  for (const job of jobs.values()) job.commit();

  if (builtThisFrame.size === 0) requestAnimationFrame(onFrame);
  for (const pool of jobs.keys()) builtThisFrame.add(pool);
}

function onFrame(): void {
  builtThisFrame.clear();
  const jobs = deferred;
  deferred = new Map();
  flush(jobs);
}

/**
 * Every mounted instance's "fonts changed" check, behind one shared pair of
 * font-load hooks (a listener per instance would be added and removed on every
 * value change).
 */
const fontChecks = new Set<() => void>();
const runFontChecks = () => {
  for (const check of fontChecks) check();
};
let fontsReadyQueued = false;

/** Call `check` whenever fonts finish loading. Returns the unsubscriber. */
function onFontsLoaded(check: () => void): () => void {
  const fonts = document.fonts;
  if (!fonts) return () => {};
  if (fontChecks.size === 0)
    fonts.addEventListener?.("loadingdone", runFontChecks);
  fontChecks.add(check);
  if (fonts.status !== "loaded" && !fontsReadyQueued) {
    fontsReadyQueued = true;
    fonts.ready.then(() => {
      fontsReadyQueued = false;
      runFontChecks();
    });
  }
  return () => {
    fontChecks.delete(check);
    if (fontChecks.size === 0)
      fonts.removeEventListener?.("loadingdone", runFontChecks);
  };
}

/** A recycled static glyph (currency, separator, punctuation, emoji). */
interface StaticCell {
  el: HTMLSpanElement;
  css: string;
}

/**
 * A recycled rolling reel: a vertical strip of glyph rows, as wide as its
 * grapheme, sliding behind the instance's shared window.
 */
interface ReelCell {
  el: HTMLSpanElement;
  /** The landing end of a counter digit's strip; see {@link loopRoll}. */
  tail: HTMLSpanElement | null;
  /** The `0…9` rows it spins through first (kept laid out between values). */
  loops: HTMLSpanElement | null;
  loopCount: number;
  anim: Animation | null;
  /** Timing `anim` was last given, to skip redundant updates. */
  duration: number;
  easing: string;
}

/** The DOM one instance currently shows, kept across value changes. */
interface CellPool {
  /** The one-row window every reel of the instance is clipped to. */
  window: HTMLSpanElement | null;
  reels: ReelCell[];
  statics: StaticCell[];
}

function span(css: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.style.cssText = css;
  return el;
}

/**
 * The window's row box is the *host's* line box (both are one line,
 * `line-height: ROW_H`), not a grapheme's own measured Range box — so it sits
 * flush with the host's top, always. This matters because a Range rect reflects
 * a glyph's own font metrics, and in Firefox a fallback font (e.g. CJK, when the
 * host's font doesn't cover it) can report a Range box that is *not* centered
 * within the shared line box the way the primary font's is — anchoring on that
 * rect's `top` would then misplace the reel by however far that box is
 * decentered. Strips render through that same line box, so a glyph's offset from
 * the row's top is identical in the hidden text and in the strip.
 *
 * `contain:strict` lets the engine skip rasterizing the (often very tall)
 * strips' off-screen rows, and keeps their layout from touching the page's.
 */
const WINDOW_CSS = `position:absolute;left:0;top:0;width:100%;height:${ROW_H}em;overflow:hidden;contain:strict;pointer-events:none`;
/**
 * A strip clips its own sides (a spinning "W" must not spill out of an "i"-wide
 * reel); the window clips top and bottom. `clip` is `hidden` without the cost of
 * a scroll container, for engines that have it.
 */
const STRIP_CSS = `position:absolute;top:0;white-space:pre;line-height:${ROW_H};overflow:hidden;overflow:clip`;

/** Set an element's text, reusing its text node and skipping no-op writes. */
function setText(el: HTMLElement, text: string): void {
  const node = el.firstChild;
  if (!(node instanceof Text)) el.textContent = text;
  else if (node.data !== text) node.data = text;
}

/**
 * Fill `cell` for a {@link loopRoll}: `count` or more `0…9` loops on one side of
 * `tail`. Loops only ever grow, so a scrubbed counter lays its long strip out
 * once and then re-lays out just the short tail on each change.
 */
function setLoops(
  cell: ReelCell,
  count: number,
  before: boolean,
  tail: string,
): void {
  if (!cell.loops || !cell.tail) {
    cell.loops = span("display:block");
    cell.tail = span("display:block");
    cell.loopCount = 0;
    cell.el.replaceChildren(cell.loops, cell.tail);
  }
  if (count > cell.loopCount) {
    cell.loopCount = count;
    const loop = Array.from(DIGITS).join("\n");
    setText(cell.loops, Array(count).fill(loop).join("\n"));
  }
  setText(cell.tail, tail);
  if ((cell.el.firstChild === cell.loops) !== before)
    cell.el.insertBefore(cell.tail, before ? null : cell.loops);
}

/** Fill `cell` with a single run of rows (dropping any loops). */
function setRows(cell: ReelCell, rows: string): void {
  cell.loops = null;
  cell.tail = null;
  setText(cell.el, rows);
}

/** Drop the cells beyond the first `count`, cancelling their animations. */
function trim(cells: (StaticCell | ReelCell)[], count: number): void {
  for (const c of cells.splice(count)) {
    if ("anim" in c) c.anim?.cancel();
    c.el.remove();
  }
}

export interface SlotTextProps {
  /** The string (or number) to display. */
  text: string | number | bigint;
  /** Roll direction; defaults to `both` (random per cell). */
  direction?: SlotDirection;
  /**
   * Text direction. `auto` (default) infers LTR/RTL from the content; pass
   * `ltr`/`rtl` to force it.
   */
  dir?: "auto" | "ltr" | "rtl";
  /** Glyph pool ideographs spin through. Defaults to common Hanzi. */
  spinPool?: string;
  /**
   * When `false` (default) a value spins the same way every time and all
   * characters settle at the same rate. When `true`, each character starts and
   * settles randomly (a staggered roll that differs on every play).
   */
  randomSpin?: boolean;
  /**
   * Extra full revolutions for each successive digit cell (in reading order),
   * making lower-place digits spin faster. Used by `SlotNumber`'s `counter`
   * mode; see {@link odometerDigit}. Non-digit cells are unaffected.
   */
  digitCycles?: number[];
  /**
   * Explicit start glyph for each successive digit cell (in reading order) —
   * the value to roll *from*. When given, the digit rolls from this glyph
   * instead of a synthesized one; an unchanged digit with no extra revolutions
   * stays still. Used by `SlotNumber`'s odometer-style `counter` mode.
   */
  digitFrom?: string[];
  /** Settle curve (a CSS `linear()` easing). Defaults to {@link SLOT_EASING}. */
  easing?: string;
  /** Optional class on the container. */
  className?: string;
  /** Optional inline style merged onto the container. */
  style?: CSSProperties;
}

const HOST_STYLE: CSSProperties = {
  position: "relative",
  display: "inline-block",
  whiteSpace: "pre",
  lineHeight: ROW_H,
  fontKerning: "normal",
  textRendering: "optimizeLegibility",
};

export function SlotText({
  text,
  direction = "both",
  dir = "auto",
  spinPool = DEFAULT_SPIN_POOL,
  randomSpin = false,
  digitCycles,
  digitFrom,
  easing = SLOT_EASING,
  className,
  style,
}: SlotTextProps) {
  const label = String(text);
  const hostRef = useRef<HTMLSpanElement>(null);
  const poolRef = useRef<CellPool>({ window: null, reels: [], statics: [] });

  useLayoutEffect(() => {
    const host = hostRef.current;
    const textEl = host?.firstElementChild as HTMLElement | null | undefined;
    if (!host || !textEl) return;

    const pool = poolRef.current;

    // A grapheme's kerned box plus how (whether) it rolls.
    interface Plan {
      g: string;
      reel: ReturnType<typeof chooseReel>;
      rect: DOMRect;
      cycles: number;
    }

    /** A filled reel waiting to be animated. */
    interface Roll {
      cell: ReelCell;
      rowCount: number;
      firstRow: number;
      landRow: number;
      duration: number;
    }

    // One build = measure the hidden text, then write the cells and animate —
    // split into the scheduler's phases (see scheduleBuild) so simultaneous
    // instances share the forced layouts.
    const makeJob = (): BuildJob => {
      // Off → a per-value seed makes the roll identical every play; on → truly
      // random each play. `rand` drives the start glyph, spin glyphs, direction.
      const rand = randomSpin ? Math.random : makeRng(hashSeed(label));
      let empty = false;
      let hostRect!: DOMRect;
      const plans: Plan[] = [];
      const rolls: Roll[] = [];
      let advances: number[] = [];

      return {
        // Layout reads: every grapheme's kerned box (via a Range against the
        // real, hidden text run) and the host origin.
        measure(ctx) {
          textWidth = textEl.getBoundingClientRect().width;
          const node = textEl.firstChild;
          if (!node || ctx.reducedMotion) {
            empty = true;
            return;
          }
          const toG = segmentWithOffsets(label);
          hostRect = host.getBoundingClientRect();
          // Below (or above, or beside) the fold at build time: nobody sees
          // this roll, so skip it entirely and show the resting text — a
          // dashboard's off-screen rows would otherwise all build reels and
          // run 750–1050ms WAAPI animations at onload for no visible benefit,
          // competing for main-thread time with the rows that *are* visible.
          // A synchronous rect check (reusing the read just above — no extra
          // layout) rather than IntersectionObserver: IO's first callback is
          // asynchronous (a task, not this microtask flush), so it can't gate
          // the very first build, and a plain viewport test is exactly what a
          // default-root IO would report anyway. The element is left at rest
          // if it's later scrolled into view — it was hidden at load either
          // way, so there's nothing to animate into.
          if (
            hostRect.bottom < 0 ||
            hostRect.top > ctx.height ||
            hostRect.right < 0 ||
            hostRect.left > ctx.width
          ) {
            empty = true;
            return;
          }

          // Other-script letters spin through this value's own same-kind
          // glyphs, so a roll uses in-script characters (e.g. CJK through CJK).
          const letterPool = [
            ...new Set(
              toG.map((x) => x.g).filter((g) => glyphKind(g) === "letter"),
            ),
          ];

          // One Range reused across all graphemes — creating one per glyph
          // churns allocations on a path that reruns per value change.
          const range = document.createRange();
          let digitIdx = 0;
          for (const grapheme of toG) {
            const isDigit = charsetOf(grapheme.g) === DIGITS;
            let cycles = 0;
            let reel: ReturnType<typeof chooseReel>;
            if (isDigit) {
              const i = digitIdx++;
              cycles = digitCycles?.[i] ?? 0;
              if (digitFrom) {
                // Odometer mode: roll from the supplied previous digit. An
                // unchanged digit with no extra revolutions holds still.
                const from = digitFrom[i] ?? grapheme.g;
                reel =
                  from === grapheme.g && cycles === 0
                    ? null
                    : { from, fill: [] };
              } else {
                reel = chooseReel(grapheme.g, null, letterPool, spinPool, rand);
              }
            } else {
              reel = chooseReel(grapheme.g, null, letterPool, spinPool, rand);
            }
            // Whitespace has no ink and never animates — skip it entirely.
            if (!reel && grapheme.g.trim() === "") continue;
            range.setStart(node, grapheme.start);
            range.setEnd(node, grapheme.start + grapheme.g.length);
            plans.push({
              g: grapheme.g,
              reel,
              rect: range.getBoundingClientRect(),
              cycles,
            });
          }
        },

        // DOM writes: re-fill the recycled cells with this value's glyphs.
        mutate() {
          if (empty) {
            // Show the real (kerned) text; nothing animates.
            trim(pool.reels, 0);
            trim(pool.statics, 0);
            textEl.style.visibility = "visible";
            return;
          }
          // Hide the measured text; the cells are the visible, resting glyphs.
          textEl.style.visibility = "hidden";

          if (!pool.window) {
            pool.window = span(WINDOW_CSS);
            pool.window.setAttribute("aria-hidden", "true");
            host.appendChild(pool.window);
          }
          // New cells are collected in fragments and attached together, so the
          // live DOM is touched once per build.
          const newReels = document.createDocumentFragment();
          const newStatics = document.createDocumentFragment();
          let reelCount = 0;
          let staticCount = 0;
          for (const { g, reel, rect, cycles } of plans) {
            const left = rect.left - hostRect.left;

            if (!reel) {
              // A symbol (currency, separator, punctuation): render statically,
              // at its own measured top (`line-height:1`, so this glyph's own
              // box — not a shared ROW_H row — is what has to line up).
              const top = rect.top - hostRect.top;
              const css = `position:absolute;left:${left}px;top:${top}px;line-height:1;white-space:pre;pointer-events:none`;
              let cell = pool.statics[staticCount++];
              if (!cell) {
                cell = { el: span(css), css };
                pool.statics.push(cell);
                cell.el.setAttribute("aria-hidden", "true");
                newStatics.appendChild(cell.el);
              } else if (cell.css !== css) {
                cell.el.style.cssText = css;
                cell.css = css;
              }
              setText(cell.el, g);
              continue;
            }

            let cell = pool.reels[reelCount++];
            if (!cell) {
              cell = {
                el: span(STRIP_CSS),
                tail: null,
                loops: null,
                loopCount: 0,
                anim: null,
                duration: 0,
                easing: "",
              };
              pool.reels.push(cell);
              newReels.appendChild(cell.el);
            }
            const style = cell.el.style;
            style.left = `${left}px`;
            style.width = `${rect.width}px`;

            const coin = rand();
            // randomSpin staggers each character's settle; otherwise all settle
            // as one.
            const duration = rollDuration(
              randomSpin ? Math.random() : STEADY_COIN,
            );
            // A digit landing in a cell with loops laid out uses them either way.
            if (cycles > 0 || (cell.loops && charsetOf(g) === DIGITS)) {
              const roll = loopRoll(reel.from, g, direction, coin, cycles);
              setLoops(cell, roll.loops, roll.loopsFirst, roll.tail.join("\n"));
              // The strip may keep more loops than this roll needs; when they
              // sit above the tail, every row index shifts down past them.
              const extra = (cell.loopCount - roll.loops) * DIGITS.length;
              const shift = roll.loopsFirst ? extra : 0;
              rolls.push({
                cell,
                rowCount: roll.rowCount + extra,
                firstRow: roll.firstRow + shift,
                landRow: roll.landRow + shift,
                duration,
              });
              continue;
            }

            const roll = buildRoll(reel.from, g, direction, coin, reel.fill);
            // Pad the strip past its landing row with the landing glyph so the
            // spring easing's overshoot slides through that glyph instead of
            // empty space (see padOvershoot).
            const { rows, firstRow, landRow } = padOvershoot(
              roll.rows,
              roll.startRow,
              roll.endRow,
            );
            // One multi-line text node: O(1) DOM nodes per reel, ~30× cheaper to
            // build than a span per row.
            setRows(cell, rows.join("\n"));
            const rowCount = rows.length;
            rolls.push({ cell, rowCount, firstRow, landRow, duration });
          }
          trim(pool.reels, reelCount);
          trim(pool.statics, staticCount);
          pool.window.appendChild(newReels);
          host.appendChild(newStatics);
        },

        // Layout reads: the rendered row advance per strip — total height over
        // row count. It must be measured, not assumed: the font's real line box
        // can exceed `line-height` (notably Safari/CoreText with tall serifs).
        // Nor can a `%` transform stand in for it: Safari resolves that against
        // a pixel-snapped height, leaving glyphs to rest up to half a pixel off.
        remeasure() {
          advances = rolls.map(
            (r) => r.cell.el.getBoundingClientRect().height / r.rowCount,
          );
        },

        // Writes: land on the final glyph and stay (the reel itself is the rest
        // state), then play the roll towards it. The animation promotes the
        // strip to its own compositor layer only while it runs, so resting reels
        // hold no layers. safeEasing falls back from CSS linear() on engines
        // that can't parse it.
        commit() {
          const settle = safeEasing(easing);
          rolls.forEach(({ cell, firstRow, landRow, duration }, i) => {
            const advance = advances[i] as number;
            const rest = `translateY(${-landRow * advance}px)`;
            cell.el.style.transform = rest;
            const frames = {
              transform: [`translateY(${-firstRow * advance}px)`, rest],
            };
            if (cell.anim) {
              // Restarting an animation skips re-creating it (and, with steady
              // timing, re-parsing the spring curve) for every reel.
              const effect = cell.anim.effect as KeyframeEffect;
              effect.setKeyframes(frames);
              if (cell.duration !== duration || cell.easing !== settle)
                effect.updateTiming({ duration, easing: settle });
              cell.anim.currentTime = 0;
              cell.anim.play();
            } else {
              cell.anim = cell.el.animate(frames, { duration, easing: settle });
            }
            cell.duration = duration;
            cell.easing = settle;
          });
        },
      };
    };

    // The hidden text run's width as of the last build — the cheap "did the
    // text reflow" probe for the font-load rebuild below.
    let textWidth = 0;
    const build = () => scheduleBuild(pool, makeJob());
    build();

    // Rebuild when fonts finish loading — boxes first measured against a
    // fallback font would otherwise leave the cells (and the cents group)
    // mispositioned — but only if the text actually reflowed: an unrelated or
    // metric-compatible font must not restart the roll mid-flight. This covers
    // faces already loading at mount as well as ones that only *start* loading
    // because of it (Firefox kicks the fetch off after these effects run).
    const unsubscribe = onFontsLoaded(() => {
      if (textEl.getBoundingClientRect().width !== textWidth) build();
    });

    // The cells stay for the next value's build to recycle.
    return () => {
      cancelBuild(pool);
      unsubscribe();
    };
  }, [label, direction, spinPool, randomSpin, digitCycles, digitFrom, easing]);

  // Release the cells and their animations on unmount.
  useLayoutEffect(() => {
    const pool = poolRef.current;
    return () => {
      trim(pool.reels, 0);
      trim(pool.statics, 0);
    };
  }, []);

  return (
    <span
      ref={hostRef}
      role="img"
      aria-label={label}
      dir={dir}
      className={className}
      style={style ? { ...HOST_STYLE, ...style } : HOST_STYLE}
    >
      <span>{label}</span>
    </span>
  );
}
