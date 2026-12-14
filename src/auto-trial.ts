// The resolution's trials and holds, split out of src/auto-quality.ts (issue #86).
// A resolution step down is a trial: if it saved under a fifth of its share of the pixels, the cost isn't the pixels
// (a phone 8 km up: 317k impostors and their shadows, half the pixels saved 9%), so it goes back and the resolution
// holds (see `futile`): it only blurred the image ("makes it look lame", the user). And the holds a step down leaves:
// a step back up waits (each one restarts the TAA history, so it is slower down than up), and the resolution stays
// under the one it last had to leave (a noisy GPU's good seconds climbed back to it, 50% to 96% and down every 20 s).
// (compared by the median of the raw samples since the last change: the eased time lags every tau step)
import type { AutoQuality } from './hud.ts';

/** A resolution step's trial: how long it's measured before and after (ms), and the share of its share of the pixels it must save. */
export const SETTLE = 2000;
const PAYS = 5;

type Trial = { from: number; before: number; at: number };
type Futile = { gpu: number; at: number };

export interface AutoTrial {
  /** The median of the raw GPU samples in (from, to] (NaN with fewer than 3). */
  median(from: number, to: number): number;
  /** True while a step down that didn't pay holds the resolution (the cost isn't the pixels). */
  readonly futile: boolean;
  /** A resolution step down just happened (`from`: the scale before it, `before`: its median GPU ms) and is timed. */
  start(from: number, before: number, at: number): void;
  /** A step down outside the zoom leaves its holds: the resolution stays down a while, under the one it left. */
  steppedDown(now: number, scale: number): void;
  /** Whether the resolution may step back up: its hold is over, and not (yet) the ceiling it last had to leave. */
  rises(now: number, over: number, scale: number): boolean;
  /** The resolution stepped up. */
  rose(now: number): void;
  /** Each GPU sample (time, ms). True: the sample is spent (a trial is on, or ended) and no step comes of it. */
  sample(t: number, g: number): boolean;
  /** Lets a futile hold lapse once the cost has changed by half (past 10 s), or after a minute. */
  lapse(m: number, t: number): void;
  /** Drops the trial, the holds and the samples (a new view, a prepass trial that changed the cost, the harness). */
  forget(): void;
  /** Drops the trial and the futile hold only (a zoom change: the view is another). */
  clear(): void;
}

export function createAutoTrial(o: {
  auto: AutoQuality;
  setScale: (s: number) => void;
  restart: () => void;
  log: (text: string) => void;
}): AutoTrial {
  const { auto, setScale, restart, log } = o;
  let trial: Trial | null = null;
  let futile: Futile | null = null;
  let scaleHold = 0, lastUp = -1e9;
  /** The resolution it last had to leave, and until when it stays below it. */
  let ceiling = Infinity, ceilingUntil = 0;
  const recent: [number, number][] = []; // (time, GPU ms) of each raw sample, the last 3 s
  const median = (from: number, to: number): number => {
    const v = recent.filter(([t]) => t > from && t <= to).map(([, m]) => m).sort((a, b) => a - b);
    return v.length >= 3 ? v[v.length >> 1] : NaN;
  };
  return {
    median,
    get futile() {
      return futile !== null;
    },
    start(from, before, at) {
      trial = { from, before, at };
    },
    steppedDown(now, scale) {
      // (back up too soon after coming down, it hunts, and each step is seen: the longer if it came straight back)
      scaleHold = now + (now - lastUp < 10000 ? 60000 : 10000);
      ceiling = scale;
      ceilingUntil = now + 60000;
    },
    rises(now, over, scale) {
      if (now <= scaleHold) return false;
      if (over > 0.5 && now < ceilingUntil && scale / 0.85 >= ceiling) return false; // (far under: the cost has changed)
      return true;
    },
    rose(now) {
      lastUp = now;
    },
    sample(t, g) {
      recent.push([t, g]);
      while (recent.length && recent[0][0] < t - 3000) recent.shift();
      if (trial && t - trial.at > SETTLE) {
        const after = median(trial.at + 300, t);
        if (!(after > 0) && t - trial.at < SETTLE * 2) return true; // (a few more samples)
        const pixels = 1 - (auto.scale / trial.from) ** 2, saved = 1 - after / trial.before;
        log(`${trial.from.toFixed(2)}->${auto.scale.toFixed(2)} ${trial.before.toFixed(2)}->${after.toFixed(2)} ms: saved ${(saved * 100).toFixed(0)}% of ${(pixels * 100).toFixed(0)}% pixels`);
        if (saved < pixels / PAYS && auto.on) {
          setScale(trial.from);
          futile = { gpu: trial.before, at: t };
          restart();
        }
        trial = null;
        return true;
      }
      return trial !== null; // (no other step while one is on trial)
    },
    lapse(m, t) {
      // (held until the cost changes by half, not before 10 s, or for a minute: each retry is a second of blur, and
      // GPU timings drift by 30% on their own)
      if (futile && ((m > 0 && Math.abs(m / futile.gpu - 1) > 0.5 && t - futile.at > 10000) || t - futile.at > 60000)) futile = null;
    },
    forget() {
      trial = futile = null;
      recent.length = 0;
      // (and the holds a step down left: the AMD PC's spawn stepped 69 -> 50% with the leaf prepass off, the prepass trial found it
      // paid 1 ms a few seconds later, and the resolution was still held at 50% for a minute)
      scaleHold = ceilingUntil = 0;
      ceiling = Infinity;
    },
    clear() {
      trial = futile = null;
    },
  };
}
