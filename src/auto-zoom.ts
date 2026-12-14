// tau follows the 5x zoom, split out of src/auto-quality.ts (issue #86): the zoom is another scene for the GPU (the
// far forest at full detail). tau moves with the zoom as it eases, in and out (`zoomTau`), and nothing changes after:
// the LOD goes by tau / zoom, so up to tau x zoom a statue's cut is the one it had unzoomed, and past that it only gets
// finer, up to tau `auto.maxTau`. Stepping to the budget a second after the zoom took the wings off the small statues
// (Lucy forest `oblique` at 1440p, tau 4.7 to 8: 10 -> 21% of a 17-32 px statue's shape, `--lodcheck`; the user: "we
// should be making them finer, not coarser"), and lowering the resolution, which the LOD and the impostors' sizes go
// by, was worse ("it changes statues noticeably"). Holding the unzoomed tau instead overflowed the cluster list from
// tau ~4 down (`--probe=caps`), dropping runs of neighbours as the view panned (the user: "groups of adjacent statues"
// flicker; `--dolly --step=0 --turn=0.02`: 64k events at tau 1, 240 at 4.7 or 8) at 25-30 ms. Only frames over
// 1.5 x ZOOM_FLOOR coarsen it once zoomed (src/auto-quality.ts).
import type { AutoQuality } from './hud.ts';

/** The zoom's coarsest tau on the low-end tiers (`?zoomlowtau=`; see zoomTau). */
const ZOOM_LOW_TAU = Number(new URLSearchParams(location.search).get('zoomlowtau') ?? 16);

/** The zoomed view's state, as src/auto-quality.ts reads it. */
export interface AutoZoom {
  /** Zoomed in (`zoomTarget > 1`): the controller steers differently, the tiers don't change meanwhile. */
  readonly zoomed: boolean;
  /** A zoomed view saved the unzoomed (tau, scale) to restore as it zooms out. */
  readonly saved: boolean;
  /**
   * tau follows the zoom as it eases; zooming out restores the unzoomed setting. Called with the zoom, before the
   * culling: run after the frame, every frame was culled at the new zoom with the last frame's tau. The first frames of
   * the ease move the zoom by half each, and the Lucy forest's triangles go by about 1 / tau^2.5: 337k clusters
   * mid-way against 70k at either end (the user: "spikes to 20+ mil triangles").
   */
  follow(): void;
}

export function createAutoZoom(o: {
  auto: AutoQuality;
  tau: { value: number };
  /** The controls' zoom and its target (the swap happens as the button changes; null: one setting for both, ?autozoom=0). */
  zoom: { zoom: number; zoomTarget: number } | null;
  setScale: (s: number) => void;
  /** The low-end tier the controller is on (0: none). */
  tier: () => number;
  /** Starts the measurement over: the view just changed under it. */
  restart: () => void;
  /** Drops the resolution trial and its hold (a zoom change: the view is another). */
  clearTrial: () => void;
}): AutoZoom {
  const { auto, tau, zoom, setScale, tier, restart, clearTrial } = o;
  // the unzoomed (tau, scale) while zoomed
  let saved: [number, number] | null = null;
  let zoomState = false, wasOn = auto.on, lastZoom = zoom?.zoom ?? 1, written = tau.value;
  // (on the low-end tiers the zoom may coarsen to ZOOM_LOW_TAU: the AMD PC's Lucy forest zoomed at tau 8 was 14.9 ms, over its
  // budget, and the user saw it lag as they panned; at 16 11.5 ms, the small statues' faces gone but their shapes kept; 24 broke
  // them up. A fast GPU never gets to the tiers, so its zoom is as before)
  const zoomTau = (t: number, z: number): number => Math.min(t * z, Math.max(t, tier() >= 1 ? Math.max(auto.maxTau, ZOOM_LOW_TAU) : auto.maxTau));

  const follow = (): void => {
    if (auto.on && !wasOn) saved = null; // (a preset was on in between: start over)
    wasOn = auto.on;
    if (!zoom) return;
    // (the frames while it eases in or out are neither view's: zooming out at the zoomed tau they're slow, and they
    // stepped the unzoomed tau up)
    if (Math.abs(zoom.zoom - zoom.zoomTarget) > 0.05 * zoom.zoomTarget) restart();
    const z = zoom.zoomTarget > 1;
    if (z !== zoomState) {
      zoomState = z;
      clearTrial();
      if (z && !saved) {
        saved = [tau.value, auto.scale]; // (kept if it's zoomed again on the way out)
        written = tau.value;
      }
      else if (saved && auto.on && saved[1] !== auto.scale) setScale(saved[1]);
      restart();
    }
    // (a preset's or a manual tau too: at tau 1-3 the zoom filled the cluster list. One set by hand while zoomed stays:
    // nothing follows the zoom any more, nothing is restored)
    if (saved && !auto.on && tau.value !== written) saved = null;
    if (saved && zoom.zoom !== lastZoom) written = tau.value = zoomTau(saved[0], zoom.zoom);
    lastZoom = zoom.zoom;
    if (!z && zoom.zoom === 1) saved = null;
  };
  return {
    get zoomed() {
      return zoomState;
    },
    get saved() {
      return saved !== null;
    },
    follow,
  };
}
