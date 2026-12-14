// Auto quality: steers the error threshold tau so the GPU frame time stays within the budget (a preset or manual [ ]
// turns it off).
// Changes are slow and have a dead band: every change of tau re-cuts the LOD of every tree on screen, so a controller
// that twitches every frame makes the whole forest shimmer. Past the coarsest tau it lowers the resolution instead
// (down to half the pixel ratio, in slower steps: each one restarts the TAA history); much of the cost doesn't depend
// on detail (fill, the culling of 2.5M instances), and phones hit that.
// Split by stage (issue #86): the zoom's tau is src/auto-zoom.ts, the resolution's trials and holds src/auto-trial.ts,
// the tiers what they switch (src/low-tiers.ts), what they save (src/tier-costs.ts) and where it settled
// (src/auto-remember.ts); this file is the controller: how it steps tau, resolution and tiers, and what it steers by.
import * as THREE from 'three/webgpu';
import type { AutoQuality } from './hud.ts';
import { gpuBackend } from './three-gaps.ts';
import { createTierCosts } from './tier-costs.ts';
import { createRemember } from './auto-remember.ts';
import { createAutoTrial, SETTLE } from './auto-trial.ts';
import { createAutoZoom } from './auto-zoom.ts';

/** While zoomed, `step`'s `over` is the frame time over this (ms): past 1.5 it coarsens, past ZOOM_RES the resolution drops. */
const ZOOM_FLOOR = 50;
const ZOOM_RES = 2.5;
/** Frames this much slower than the display, the main thread idle: the GPU is behind (`?behind=`, see behindMs). */
const BEHIND = Number(new URLSearchParams(location.search).get('behind') ?? 1.2);
/** The low-end tiers (see `tier`): how many, the least time on one before the next (ms), how far under the budget to come back. */
// (4 the lite tier, 5 it with the plain ground: src/low-tiers.ts. Past maxTau, up to LOW_MAX_TAU, from the lite tier on; 5 only
// after that: the plain ground reads as a lawn, coarser far trees hardly show)
const LITE_TIER = 4, MAX_TIER = 5, TIER_MS = 2500, TIER_BACK = 0.6;
// (the lite tier back to 3 only further under: it brings back the grass, god rays, the relief and nearer tree geometry at once,
// and in the Lucy forest on the AMD PC 7.8 ms of timers became 13 and frames waited 28 ms)
const LITE_BACK = 0.45;
// (the plain ground back to the floor sooner: it's 0.6-0.8 ms on the AMD PC, and at 0.6 the forest flew at a native FullHD render
// with 62% of the budget on the lawn-like ground)
const PLAIN_BACK = 0.75;
// (a first visit on a 60-80 Hz display starts at the last tier and half the resolution and comes back up from there:
// the AMD PC's first 10-15 s at full quality were 15-30 fps, and "we should start at 60+ FPS". ?autostart=full: as before)
const START_LITE = new URLSearchParams(location.search).get('autostart') !== 'full';
/** A tier stepped down to within BOUNCE_MS of coming back up from it is held for BOUNCE_HOLD (ms). */
const BOUNCE_MS = 30000, BOUNCE_HOLD = 120000;
/** The coarsest tau on the last tier at the lowest resolution (`?lowmaxtau=`). */
const LOW_MAX_TAU = Number(new URLSearchParams(location.search).get('lowmaxtau') ?? 16);
/** Far over the budget (x2): the wait between steps (ms). */
const HURRY_MS = 700;
/**
 * `?autosim=x,noise,pixels,output` (--probe=autosim), a weak GPU's controller on the dev GPU: its GPU samples x x, plus `pixels` ms at full
 * resolution (by the square of the scale; the dev GPU's cost hardly follows the pixels where the laptop's does), plus `output` ms per
 * million canvas pixels (the TAA and the output pass), +- noise re-rolled every half second (a real GPU's drift: per sample, the
 * medians cancel it).
 */
const SIM = new URLSearchParams(location.search).get('autosim')?.split(',').map(Number);
let simAt = 0, simRoll = 1;

/**
 * The per-frame step of the controller. `tau`: the forest's error threshold; `setScale`: the resolution scale (of the
 * base pixel ratio); `maxScale`: the highest scale (the scene at the output's resolution, above 1 on a screen denser
 * than the base ratio); `zoom`: the controls' zoom and its target (the swap happens as the button changes; null: one
 * setting for both, ?autozoom=0).
 */
export function createAutoQuality(
  renderer: THREE.WebGPURenderer,
  auto: AutoQuality,
  tau: { value: number },
  setScale: (s: number) => void,
  maxScale: () => number,
  zoom: { zoom: number; zoomTarget: number } | null,
  setTier: (tier: number) => void = () => {},
): { step: (dt: number) => void; followZoom: () => void; log: (text: string) => void; hold: (tier: number) => void } {
  let lastAdjust = 0, underAt = 0;
  const minTau = (): number => auto.minTau ?? 1;
  // Past the coarsest tau, the low-end tiers, what's least seen first. Tier 1 comes before the resolution (it's hardly seen, the blur
  // is), the others after it: with the lowest resolution, or one that doesn't pay. (The laptop's report: a third cut-off and short
  // windows read a step as not paying, and it sat at 75% with tier 3's flat shadows, at 48 fps where 64% had 55: --probe=autosim.)
  // 1: tiny impostors as fewer, bigger quads (narrowest 4 px: 45% fewer on `laptop`, the same image and flicker), a third of the
  // grass, wider, the floor's relief in 8 steps, and the output within 2x the scene's pixel ratio (following the resolution down: an AMD iGPU upscaled 4x on DPR 3). 2: narrowest 6 px, less grass again, the shadow map half its side, and the output at one pixel per CSS pixel (the TAA and the output pass). 3: the map's shadows for the average shadow. On a $700 laptop's Intel Xe2 at
  // the limit: 27 ms in the forest, 14 in the Lucy forest, on a 60 Hz screen. The last in is the first out, once well under;
  // if that goes over again soon, it stays for a minute (each change is seen).
  let tier = 0, tierAt = 0, tierHold = 0, lastDown = -1e9, lowTauAt = -1e9;
  /** What it did and when (the report's `auto steps`, the trials too): a device's path can't be guessed from where it ended. */
  const logStep = (text: string): void => {
    (auto.trials ??= []).push(`${(performance.now() / 1000).toFixed(0)}s ${text}`);
    if (auto.trials.length > 16) auto.trials.shift();
  };
  let gen = 0; // (bumped while the view changes under it: a timestamp readback still in flight was the old view's)
  /** Starts the measurement over: the view just changed under it. */
  const restart = (): void => {
    auto.gpuMs = 0;
    gen++;
    lastAdjust = performance.now();
  };
  const trial = createAutoTrial({ auto, setScale, restart, log: logStep });
  /** tau follows the 5x zoom, in and out (src/auto-zoom.ts). */
  const zooming = createAutoZoom({ auto, tau, zoom, setScale, tier: () => tier, restart, clearTrial: () => trial.clear() });
  const costs = createTierCosts(); // (what each tier saves from submit to done: src/tier-costs.ts)
  let lastQ = 0;
  const setTierTo = (t: number): void => {
    costs.stepping(tier, t, lastQ);
    logStep(`tier ${tier}->${t} at ${auto.gpuMs.toFixed(1)} ms, resolution ${auto.scale.toFixed(2)}`);
    tier = t;
    if (t < LITE_TIER && tau.value > auto.maxTau && !zooming.zoomed) tau.value = auto.maxTau; // (past maxTau only from the lite tier)
    tierAt = performance.now();
    auto.tier = t;
    setTier(t);
  };
  auto.forget = (): void => trial.forget();

  const step = (over: number, timed: boolean): void => {
    const now = performance.now();
    if (over <= 1.1) underAt = now; // (a tier for what lasts: each is seen, and a second's swing isn't worth one)
    // far from the budget (after a jump in cost: the zoom, a turn): bigger, quicker steps; x1.3 a half second was
    // seconds of slow frames, and /1.1 seconds of lost detail after
    const far = over > 1.5 || over < 0.5;
    // (twice the budget or more: no trials and short waits. The AMD PC took 16 s at 15-17 fps to reach tier 3 from the start)
    const hurry = over > 2 && !zooming.zoomed;
    // (slower while the resolution is lowered: each change restarts the TAA history; quicker on the way back up)
    if (now - lastAdjust < (far ? 250 : auto.scale !== 1 ? (over < 0.85 ? 700 : 1500) : 500)) return;
    // (zoomed, only past the floor, and never back up: it stays at the setting it was zoomed in with)
    const limit = zooming.zoomed ? 1.5 : 1.1;
    if (zooming.zoomed && over <= limit) return;
    // over the budget, the resolution above the base goes first (it's the extra: full detail came before it)
    if (over > limit && auto.scale > 1) setScale(Math.max(1, auto.scale * (far ? 0.75 : 0.85)));
    else if (over > limit && tau.value < auto.maxTau) tau.value = Math.min(auto.maxTau, tau.value * Math.min(far ? 1.6 : 1.3, over));
    else if (!zooming.zoomed && over > limit && tier < MAX_TIER && tau.value >= (tier >= LITE_TIER ? LOW_MAX_TAU : auto.maxTau) && (tier === 0 || auto.scale <= 0.505 || trial.futile)) {
      const wait = hurry ? HURRY_MS : TIER_MS;
      if (now - tierAt < wait || now - underAt < wait) return;
      // (back down soon after coming back up: held there. Within 3 s it was a minute; the AMD PC flying between the statues and
      // above them came back 5-10 s into a cheap stretch and fell behind again at the next costly one, a few seconds of lag
      // each time, three times in 4 minutes)
      if (now - lastDown < BOUNCE_MS) tierHold = now + BOUNCE_HOLD;
      setTierTo(tier + 1);
      if (timed) restart();
      return;
    }
    else if (over > (zooming.zoomed ? ZOOM_RES : limit) && auto.scale > 0.505 && !trial.futile) {
      // (settled: a tier eases in over 1.5 s, and a short window of a noisy GPU's samples decides nothing)
      if (timed && !zooming.zoomed && now - lastAdjust < (hurry ? HURRY_MS : SETTLE)) return;
      const before = trial.median(Math.max(lastAdjust + 200, now - SETTLE), now);
      if (timed && !(before > 0)) return; // (not measured since the last change yet)
      const to = Math.max(0.5, auto.scale * (zooming.zoomed ? (far ? 0.75 : 0.85) : Math.SQRT1_2));
      // (a small last step saves too little to read: no trial. It's on the way to the lowest anyway)
      if (timed && !hurry && 1 - (to / auto.scale) ** 2 > 0.4) trial.start(auto.scale, before, now);
      // (back up too soon after coming down, it hunts, and each step is seen: the longer if it came straight back)
      if (!zooming.zoomed) trial.steppedDown(now, auto.scale);
      // (half the pixels at once, outside the zoom: what's over a noisy GPU's swings. In steps of 28% the laptop's trials could
      // read under the cut-off when half the pixels saved it 5 of 21 ms; the way back up is in small steps)
      setScale(to);
      if (timed) restart(); // (measure the new resolution afresh)
    }
    // at the last tier and the lowest resolution, still over: coarser past maxTau, up to LOW_MAX_TAU (the AMD PC among the
    // Lucy forest's statues: tier 3, 50%, tau 8, 15-16 ms of timers, 33-37 ms from submit to done; their geometry is ~6 ms
    // of it, and at 16 a zoomed statue kept its shape). Back to maxTau when the tier is left (setTierTo)
    else if (!zooming.zoomed && over > limit && tier >= LITE_TIER && auto.scale <= 0.505 && tau.value < LOW_MAX_TAU) {
      if (timed && now - lastAdjust < (hurry ? HURRY_MS : SETTLE)) return;
      tau.value = Math.min(LOW_MAX_TAU, tau.value * Math.min(1.3, over));
      lowTauAt = now;
    }
    // (nothing comes back while the frames wait or fall behind, however low the timers: in Chrome on the AMD PC it went back up to
    // tier 1 at 5.9 ms of timers with 27 ms from submit to done)
    else if (upBlocked) return;
    // and back down from there first, before anything else comes back: slowly (the route between the statues and above them
    // swung the cost every few seconds, and a quick way back undid each climb before it reached them)
    else if (!zooming.zoomed && tau.value > auto.maxTau && over < 0.6 && now - lowTauAt > 10000) tau.value = Math.max(auto.maxTau, tau.value / 1.15);
    // (nothing else comes back meanwhile, but the resolution at the lite tiers: the lite start's tau 16 held it at half on the AMD
    // PC at 68% of the budget, 9.1 of 13.3 ms, under 60 for good, the image "blurry" with ~40% of the frame to spare)
    else if (!zooming.zoomed && tau.value > auto.maxTau && !(tier >= LITE_TIER && auto.scale < 1)) return;
    // back up: the resolution first (it's what reads as sharp), under 85% of the budget (a step adds less than its
    // x1.38 pixels: the culling and the shadow map don't grow), then the detail, once the resolution is back.
    // "Under 60%" left it stuck blurry at ground level after the orbit (the user): 60-110% at half resolution.
    else if (zooming.zoomed) return;
    // (tier 1 goes last, with the resolution back: it came first)
    // (nothing else comes back while a tier's step is measured, src/tier-costs.ts: within those 3 s the resolution went 50 -> 81%
    // on the AMD PC, the cost was put down to tier 4, and it was held at 5 and 50% for the rest of the flight)
    else if (now - tierAt < 4000) return;
    // (from the lite tier on, the resolution comes back first: the user's "blurry because resolution is low")
    else if ((tier > 1 && !(tier >= LITE_TIER && auto.scale < 1)) || (tier === 1 && auto.scale >= 1)) {
      // (well under: the tier's saving comes back on top, and the steps above don't undo each other)
      const fits = !(lastQ + costs.saving(tier - 1) > (auto.budget / 0.8) * 0.9);
      if (over < (tier === LITE_TIER ? LITE_BACK : tier === MAX_TIER ? PLAIN_BACK : TIER_BACK) && fits && now - tierAt > (over < 0.35 ? TIER_MS / 2 : TIER_MS * 2) && now > tierHold) {
        lastDown = now;
        setTierTo(tier - 1);
        if (timed) restart();
      }
      return;
    }
    else if (auto.scale < 1 && over < 0.85 && trial.rises(now, over, auto.scale)) {
      trial.rose(now);
      setScale(Math.min(1, auto.scale / 0.85));
      // (each step up measured afresh before the next: the eased GPU time lags, and the AMD PC's spawn went 50 -> 69% in a
      // second, 14.7 ms, back to 50% and held there a minute)
      if (timed) restart();
      else lastAdjust = now;
      return;
    }
    else if (tier > 0) return;
    // (not before the resolution is back: it ate the room)
    else if (over < 0.75 && tau.value > minTau() && auto.scale >= 1) tau.value = Math.max(minTau(), tau.value / (far ? 1.25 : 1.1));
    // at full detail with room to spare, past the base towards the screen's own pixels (a dense screen at 1.5 of
    // its 3 read blurry, the scene's pixels upscaled 2x): a step is x1.32 the pixels (and finer LOD), so under 55%
    // it lands under the budget's 1.1 and doesn't swing back
    else if (over < 0.55 && tau.value <= minTau() && auto.scale >= 1 && auto.scale < maxScale()) setScale(Math.min(maxScale(), auto.scale * 1.15));
    else return;
    lastAdjust = now;
  };

  // where it settled, kept per screen, or the lite start (src/auto-remember.ts)
  const remember = createRemember(auto, tau, {
    start: (to) => {
      if (to.scale > 0 && to.scale < auto.scale) setScale(to.scale);
      if (to.tier > 0) setTierTo(Math.min(MAX_TIER, to.tier));
      // (the lite start at the floor's tau: from tau 8 it took 9 s to climb to 16, at ~55 fps, the leaves' prepass flipping off on
      // the way as the leaf density fell; it comes back down from there as room allows)
      tau.value = to.lite ? Math.max(tau.value, LOW_MAX_TAU) : Math.max(tau.value, Math.min(to.tau, auto.maxTau));
      if (to.lite) lowTauAt = performance.now();
      logStep(to.lite ? 'started lite: the last tier, half the resolution' : `started where it settled: tier ${to.tier}, resolution ${to.scale.toFixed(2)}, tau ${to.tau.toFixed(1)}`);
      lastAdjust = performance.now();
    },
    current: () => ({ tier, scale: auto.scale, tau: tau.value }),
    still: (now) => !zooming.zoomed && now - lastAdjust >= 8000 && now - tierAt >= 8000,
    lite: () => (START_LITE && auto.budget / 0.8 >= 12 ? MAX_TIER : 0),
  });

  // Frames behind the display with the main thread idle: the GPU is behind, whatever its timers say. The AMD PC after 2-3
  // minutes' flying: 42 fps, 40 ms from submit to done, while the timers read 14 ms (the browser's compositing of the canvas
  // and the iGPU's clocks aren't in them): auto quality had climbed back to 69% on the timers, and the frames queued (the
  // user: "enormous input lags and FPS drops"). Then the frame time stands in for the GPU's: budget x frame / display frame.
  // (only on a 60-80 Hz display or a low-end device: a fast GPU on a 144 Hz screen can be held back by the browser's own
  // presenting, which no quality step fixes)
  const slowGpu = (): boolean => auto.budget / 0.8 >= 12 || tier >= 1;
  const paces: [number, number][] = []; // (time, ms since the frame before) over the last second
  const behindMs = (now: number): number => {
    while (paces.length && paces[0][0] < now - 1000) paces.shift();
    if (paces.length < 20) return 0;
    const v = paces.map(([, d]) => d).sort((a, b) => a - b), paced = v[v.length >> 1], display = auto.budget / 0.8;
    if (!slowGpu()) return 0;
    return paced > display * BEHIND && (auto.mainMs ?? 0) < display * 0.5 ? (auto.budget * paced) / display : 0;
  };
  let behindLogged = 0, underRead = 1, underAt2 = 0, behindSince = 0;
  let queuedSince = 0, upBlocked = false;
  const BEHIND_LEARN = 3000, LEARN_AFTER = 20000, SUSTAIN = 1500;
  // (the under-read factor's excess halves in this long, ms)
  const UNDER_HALF = 180000;
  const perFrame = (dt: number): void => {
    remember(performance.now());
    paces.push([performance.now(), dt * 1000]);
    // (a preset or a manual tau: they're auto quality's to give up; Profile GPU only holds it still, and measures what's on)
    if (!auto.on && !auto.holding && tier > 0) setTierTo(0);
    if (auto.on && !zooming.saved && tau.value < minTau()) tau.value = minTau(); // (switched on from a finer preset)
    // frame time, always: under 20 fps it lowers the quality whatever the GPU timings say (a Mac's readback stalled
    // after two steps and left it at 6 fps with tau 1.69); without timestamp queries it's the only signal (vs 60 fps)
    auto.frameMs = auto.frameMs ? auto.frameMs * 0.95 + dt * 50 : dt * 1000;
    const timed = gpuBackend(renderer).trackTimestamp, now = performance.now();
    if (auto.on && (!timed || auto.frameMs > 50)) step(auto.frameMs / (zooming.zoomed ? ZOOM_FLOOR : timed ? 50 : 16.7), false);
    if (!timed) return;
    if (auto.busy && now - (auto.busySince ?? 0) < 1000) return; // (a readback that never settles is dropped)
    auto.busy = true;
    auto.busySince = now;
    const g0 = gen;
    Promise.all([renderer.resolveTimestampsAsync('render'), renderer.resolveTimestampsAsync('compute')]).then(([r, c]) => {
      auto.busy = false;
      if (r === undefined || !(r >= 0) || g0 !== gen) return;
      if (SIM && performance.now() - simAt > 500) {
        simAt = performance.now();
        simRoll = 1 + (SIM[1] ?? 0) * (Math.random() * 2 - 1);
      }
      const g = SIM ? ((r + (c || 0)) * SIM[0] + (SIM[2] ?? 0) * auto.scale ** 2 + ((SIM[3] ?? 0) * renderer.domElement.width * renderer.domElement.height) / 1e6) * simRoll : r + (c || 0), ease = (a: number | undefined, b: number): number => (a ? a * 0.9 + b * 0.1 : b);
      auto.gpuMs = ease(auto.gpuMs, g);
      auto.renderMs = ease(auto.renderMs, r);
      auto.computeMs = ease(auto.computeMs, c || 0);
      auto.onSample?.(r, c || 0);
      const t = performance.now();
      if (trial.sample(t, g)) return; // (a trial on, or just ended)
      const m = trial.median(Math.max(lastAdjust + 200, t - 1000), t);
      trial.lapse(m, t);
      // (the median of the last second: a single low sample after a change took a tier back, eased from nothing)
      const behind = behindMs(t);
      // (how much the timers under-read when the frames fell behind, kept and eased back to 1 over minutes: going by the timers
      // alone between those times, it went straight back up and behind again, tier 3 -> 1 -> 3 and 50% -> 69% -> 50% every
      // half a minute on the AMD PC, with 30-40 ms from submit to done throughout)
      // (learned only from frames behind for BEHIND_LEARN ms on end, not before LEARN_AFTER ms from the start: in the user's
      // Chrome stalls of 30-80 ms with 6 ms of timers (the GPU idle) taught it 3x, and it sat at its floor, blurry, for nothing)
      // (m is NaN for a moment after each change, too few samples: that's not the frames catching up)
      behindSince = behind > 0 && !(behind <= m) ? behindSince || t : 0;
      if (behind > m && m > 0 && t - behindSince > BEHIND_LEARN && t > LEARN_AFTER) underRead = Math.min(2, Math.max(underRead, behind / m));
      else underRead = 1 + (underRead - 1) * 0.5 ** ((t - underAt2) / UNDER_HALF);
      underAt2 = t;
      auto.underRead = underRead;
      if (behind > m && t - behindLogged > 10000 && auto.on && !zooming.zoomed) {
        behindLogged = t;
        logStep(`frames behind the display: ${(behind / 0.8).toFixed(1)} ms paced, GPU timers ${m.toFixed(1)} ms: steering by the frames`);
      }
      auto.behindMs = behind;
      // (and from submit to done: what a frame really costs the GPU, the browser's compositing too, and past a frame's time
      // the frames waiting: at 60 fps with 10-11 ms of timers the AMD PC's frames waited 26-37 ms, two frames of input lag,
      // with the frame rate never falling behind)
      // (both only when it lasts SUSTAIN ms: a stall isn't the GPU's load, and a lower quality can't fix it)
      const q = slowGpu() ? auto.queueMs ?? 0 : 0;
      lastQ = q;
      const display = auto.budget / 0.8;
      if (costs.sample(q, t, tier, display, logStep) && auto.on && !zooming.zoomed) {
        setTierTo(tier + 1);
        tierHold = t + BOUNCE_HOLD;
      }
      // (by the display's frame, not the budget: under a frame from submit to done no frame waits, and part of it is the browser's
      // compositing, which no step lowers. By the budget, the user's Chrome at 14.75 ms with 6.4 ms of timers was pushed to the
      // floor, tier 3 and tau 16, and held there: "no quality, blurry")
      // (until it's back under 90% of a frame: around a frame on end, a moment under restarted the wait each time, and at tier 1
      // the AMD PC's frames waited 26 ms for 40 s before it stepped)
      queuedSince = q > display || (queuedSince && q > display * 0.9) ? queuedSince || t : 0;
      const queued = queuedSince && t - queuedSince > SUSTAIN ? q * 0.8 : 0;
      const behindNow = behindSince && t - behindSince > SUSTAIN ? behind : 0;
      upBlocked = q > display * 0.9 || behind > 0;
      auto.steer = [m, behindNow, queued];
      if (auto.on && !zooming.zoomed && m > 0) step(Math.max(m * underRead, behindNow, queued) / auto.budget, true);
    }, (err) => {
      auto.busy = false;
      console.warn('GPU timestamp readback failed', err);
    });
  };
  /**
   * Holds a low-end tier with auto quality off (`?tier=N`, a test: `--query=auto=0&tier=4&pr=1.5` is FullHD's cost at the lite
   * tier; called once the setup is done, so still shots have it too).
   */
  const hold = (t: number): void => {
    if (auto.on) return;
    auto.holding = true;
    setTierTo(t);
  };
  return { step: perFrame, followZoom: zooming.follow, log: logStep, hold };
}
