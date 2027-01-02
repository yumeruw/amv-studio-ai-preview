import { projectFrameRate } from './frameRate.js';
import type { MontagePlan } from './automaticMontage';

const SYNC_TOLERANCE = 0.10;

export type StudioPreviewHeight = 480 | 720;
export interface StudioPreviewProxy {
  height: StudioPreviewHeight;
  url?: string;
  failed?: boolean;
  reject?: () => void;
}
export interface StudioPreviewOutput {
  width: number;
  height: number;
  target?: StudioPreviewHeight;
  state: 'original' | 'preparing' | 'ready' | 'fallback';
}

// Match the two bounding boxes used by generate_proxy_video. A small preview
// on a high-density screen still benefits from the larger file.
export function autoPreviewHeight(width: number, height: number, pixelRatio: number): StudioPreviewHeight {
  return Math.min(height, width * 9 / 16) * pixelRatio > 480 ? 720 : 480;
}

export function startStudioPreview(
  music: HTMLAudioElement,
  videos: [HTMLVideoElement, HTMLVideoElement],
  plan: MontagePlan,
  urlFor: (path: string) => string | Promise<string>,
  onCut: (index: number) => void,
  onError: (failed: boolean) => void,
  proxyFor?: (path: string) => StudioPreviewProxy | undefined,
  onOutput?: (output: StudioPreviewOutput | undefined) => void,
) {
  const { numerator, denominator } = projectFrameRate(plan.fps);
  // Match the editor's exact frame boundaries. Multiplying by the rounded
  // duration of one frame can select the previous cut at a fractional rate.
  const seconds = (frames: number) => frames * denominator / numerator;
  const frameSeconds = seconds(1);
  const cuts = plan.cuts.map((cut) => ({
    ...cut,
    start: seconds(cut.startFrame),
    end: seconds(cut.startFrame + cut.frames),
    inPoint: cut.sourceInUs / 1e6,
  }));
  const slots = videos.map((video) => ({ video, index: -1, source: '', positioned: false, playRequested: false,
    loading: false, unavailable: false, loadAttempt: 0, playAttempt: 0, proxy: '' }));
  let visible = -1;
  let reported = -1;
  let failed = -1;
  let frame = 0;
  let stopped = false;
  let lastOutput: StudioPreviewOutput | undefined;

  function report(video: HTMLVideoElement, proxy: string, requested?: StudioPreviewProxy) {
    if (!onOutput) return;
    const state = !requested ? 'original' : requested.failed ? 'fallback'
      : proxy && proxy === requested.url ? 'ready' : 'preparing';
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (lastOutput && lastOutput.width === width && lastOutput.height === height
      && lastOutput.state === state && lastOutput.target === requested?.height) return;
    lastOutput = { width, height, target: requested?.height, state };
    onOutput(lastOutput);
  }

  function preferredProxy(source: string) {
    const requested = proxyFor?.(source);
    if (requested?.url && !requested.failed && slots.some(slot => slot.source === source
      && slot.proxy === requested.url && !slot.loading && (slot.video.error || slot.video.videoHeight > requested.height))) {
      requested.failed = true;
      requested.reject?.();
    }
    return requested;
  }

  function prepare(slot: typeof slots[number], index: number, target: number, proxy: string) {
    const source = cuts[index]!.source;
    const { video } = slot;
    if (slot.index !== index || slot.proxy !== proxy) {
      video.pause();
      slot.index = index;
      slot.positioned = false;
      slot.playRequested = false;
      slot.playAttempt++;
      if (slot.source !== source || slot.proxy !== proxy || slot.unavailable || video.error) {
        slot.source = source;
        slot.proxy = proxy;
        slot.loading = true;
        slot.unavailable = false;
        // A fast seek can revisit the same source while its first URL is still
        // pending. Only the most recent request for this slot owns its player.
        const attempt = ++slot.loadAttempt;
        const load = (url: string) => {
          if (stopped || slot.loadAttempt !== attempt) return;
          video.src = url;
          video.load();
          slot.loading = false;
        };
        const url = proxy || urlFor(source);
        if (typeof url === 'string') load(url);
        else void url.then(load, () => {
          if (stopped || slot.loadAttempt !== attempt) return;
          slot.loading = false;
          slot.unavailable = true;
        });
      }
    }
    if (slot.loading || slot.unavailable || video.error) return false;
    if (video.readyState < 1 || video.seeking) return false;
    if (!slot.positioned) {
      slot.positioned = true;
      if (Math.abs(video.currentTime - target) > 0.001) video.currentTime = target;
    }
    return !video.seeking && video.readyState >= 2;
  }

  function tick() {
    frame = requestAnimationFrame(tick);
    const time = music.currentTime;
    // The media clock can truncate a seek to whole microseconds. Allow the
    // remainder for cut selection only, without shifting the video position.
    const boundaryTime = time + 1e-6;
    let left = 0;
    let right = cuts.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (boundaryTime > cuts[mid]!.end) left = mid + 1;
      else right = mid;
    }
    const cut = cuts[left];
    if (!cut || boundaryTime <= cut.start) {
      if (visible >= 0) {
        const slot = slots[visible]!;
        const { video } = slot;
        video.pause();
        slot.playRequested = false;
        slot.playAttempt++;
        delete video.dataset.visible;
        visible = -1;
      }
      if (failed >= 0) { failed = -1; onError(false); }
      reported = -1;
      if (lastOutput) { lastOutput = undefined; onOutput?.(undefined); }
      return;
    }
    if (reported !== left) {
      reported = left;
      onCut(left);
      if (failed >= 0 && failed !== left) { failed = -1; onError(false); }
    }
    const active = slots[visible];
    const rate = cut.playbackRate ?? 1;
    const target = cut.inPoint + Math.max(0, time - cut.start) * rate;
    const requested = preferredProxy(cut.source);
    const current = active?.index === left;
    // Keep the current picture and clock while the other player decodes a
    // new quality at the same source position, even on a long single shot.
    const proxy = !requested || requested.failed ? '' : requested.url ?? (current ? active.proxy : '');
    const switching = current && active.proxy !== proxy;
    const nextVisible = current && !switching ? visible : visible === 0 ? 1 : 0;
    const next = slots[nextVisible]!;
    const seekingPrecisely = music.paused || music.seeking;
    if (active && (!current || seekingPrecisely)) {
      if (!active.video.paused) active.video.pause();
      active.playRequested = false;
      active.playAttempt++;
    }
    const upcoming = cuts[left + 1];
    const prepareUpcoming = () => {
      if (!upcoming) return;
      const light = preferredProxy(upcoming.source);
      prepare(slots[1 - nextVisible]!, left + 1, upcoming.inPoint, light?.failed ? '' : light?.url ?? '');
    };
    if (!prepare(next, left, target, proxy)) {
      if (visible === -1) prepareUpcoming();
      if (switching && !next.unavailable && !next.video.error) return;
      if (next.proxy && next.video.error) return; // Retry the original on the next tick.
      if (active && (seekingPrecisely || next.unavailable || next.video.error)) delete active.video.dataset.visible;
      if ((next.unavailable || next.video.error) && failed !== left) {
        failed = left;
        onError(true);
      }
      return;
    }
    const { video } = next;
    const tolerance = seekingPrecisely ? frameSeconds / 2 : SYNC_TOLERANCE;
    if (Math.abs(video.currentTime - target) > tolerance) {
      video.currentTime = target;
      if (video.seeking) {
        if (active && seekingPrecisely) delete active.video.dataset.visible;
        return;
      }
    }
    if (visible !== nextVisible) {
      if (active) {
        delete active.video.dataset.visible;
        if (switching) {
          active.video.pause();
          active.playRequested = false;
          active.playAttempt++;
        }
      }
      visible = nextVisible;
    }
    video.dataset.visible = '';
    report(video, next.proxy, requested);
    if (failed >= 0 && (failed !== left || !video.paused || music.paused)) {
      failed = -1;
      onError(false);
    }
    if (video.playbackRate !== music.playbackRate * rate) video.playbackRate = music.playbackRate * rate;
    if (!seekingPrecisely && video.paused && !video.seeking && !next.playRequested) {
      next.playRequested = true;
      const attempt = ++next.playAttempt;
      void video.play().catch((error: unknown) => {
        if (stopped || next.playAttempt !== attempt || video.dataset.visible === undefined) return;
        if (error instanceof DOMException && error.name === 'AbortError') next.playRequested = false;
        else {
          failed = left;
          onError(true);
        }
      });
    }
    if (upcoming) prepareUpcoming();
    else {
      // Discard the old resolution or an abandoned switch on the last shot.
      const unused = slots[1 - visible]!;
      if (unused.index === left) {
        unused.index = -1;
        unused.source = unused.proxy = '';
        unused.loadAttempt++;
        unused.video.removeAttribute('src');
        unused.video.load();
      }
    }
  }

  frame = requestAnimationFrame(tick);
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    for (const video of videos) {
      video.pause();
      delete video.dataset.visible;
      video.removeAttribute('src');
      video.load();
    }
  };
}
