import { projectFramesToSeconds } from './frameRate.js';
import type { MontagePlan } from './automaticMontage';

const SYNC_TOLERANCE = 0.10;

export function startStudioPreview(
  music: HTMLAudioElement,
  videos: [HTMLVideoElement, HTMLVideoElement],
  plan: MontagePlan,
  urlFor: (path: string) => string | Promise<string>,
  onCut: (index: number) => void,
  onError: (failed: boolean) => void,
  lightUrlFor?: (path: string) => string | undefined,
) {
  const frameSeconds = projectFramesToSeconds(1, plan.fps);
  const cuts = plan.cuts.map((cut) => ({
    ...cut,
    start: cut.startFrame * frameSeconds,
    end: (cut.startFrame + cut.frames) * frameSeconds,
    inPoint: cut.sourceInUs / 1e6,
  }));
  const slots = videos.map((video) => ({ video, index: -1, source: '', positioned: false, playRequested: false,
    loading: false, unavailable: false, playAttempt: 0, proxy: '', rejectedProxy: '' }));
  let visible = -1;
  let reported = -1;
  let failed = -1;
  let frame = 0;
  let stopped = false;

  function prepare(slot: typeof slots[number], index: number, target: number) {
    const source = cuts[index]!.source;
    const { video } = slot;
    const availableProxy = lightUrlFor?.(source) ?? '';
    if (slot.proxy && video.error) slot.rejectedProxy = slot.proxy;
    const preferred = availableProxy === slot.rejectedProxy ? '' : availableProxy;
    const proxy = slot.index !== index || video.error || music.paused ? preferred : slot.proxy;
    if (slot.index !== index || slot.proxy !== proxy) {
      video.pause();
      slot.index = index;
      slot.positioned = false;
      slot.playRequested = false;
      slot.playAttempt++;
      if (slot.source !== source || slot.proxy !== proxy) {
        slot.source = source;
        slot.proxy = proxy;
        slot.loading = true;
        slot.unavailable = false;
        const load = (url: string) => {
          if (stopped || slot.source !== source || slot.proxy !== proxy) return;
          video.src = url;
          video.load();
          slot.loading = false;
        };
        const url = proxy || urlFor(source);
        if (typeof url === 'string') load(url);
        else void url.then(load, () => {
          if (stopped || slot.source !== source || slot.proxy !== proxy) return;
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
    let left = 0;
    let right = cuts.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (time >= cuts[mid]!.end) left = mid + 1;
      else right = mid;
    }
    const cut = cuts[left];
    if (!cut || time < cut.start) {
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
    const nextVisible = active?.index === left ? visible : visible === 0 ? 1 : 0;
    const next = slots[nextVisible]!;
    const seekingPrecisely = music.paused || music.seeking;
    if (active && (visible !== nextVisible || seekingPrecisely)) {
      if (!active.video.paused) active.video.pause();
      active.playRequested = false;
      active.playAttempt++;
    }
    const upcoming = cuts[left + 1];
    if (!prepare(next, left, target)) {
      if (visible === -1 && upcoming) prepare(slots[1 - nextVisible]!, left + 1, upcoming.inPoint);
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
      if (active) delete active.video.dataset.visible;
      visible = nextVisible;
    }
    video.dataset.visible = '';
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
    if (upcoming) prepare(slots[1 - visible]!, left + 1, upcoming.inPoint);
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
