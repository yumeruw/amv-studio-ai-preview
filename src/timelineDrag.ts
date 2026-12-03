import type { MediaReference } from './projectApi';
import { interfaceLocalizer } from './interfaceMessages.js';
import type { Locale } from './localization.js';
import { projectFrameRate, projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';

export const TIMELINE_DRAG_THRESHOLD_PX = 6;

export const isTimelineDrag = (startX: number, startY: number, x: number, y: number) =>
  Math.hypot(x - startX, y - startY) >= TIMELINE_DRAG_THRESHOLD_PX;

export const canDropMediaOnTrack = (media: Pick<MediaReference, 'media_type' | 'missing'>, track: 'video' | 'audio') =>
  !media.missing && (track === 'audio' ? media.media_type === 'audio' : media.media_type !== 'audio');

export const timelinePointerSeconds = (clientX: number, trackLeft: number, pixelsPerSecond: number) =>
  Math.max(0, (clientX - trackLeft) / pixelsPerSecond);

export const TIMELINE_MIN_MANUAL_ZOOM = 0.25;
export const TIMELINE_MAX_ZOOM = 4;

/** Converts a screen-space snap radius to time without depending on clip length. */
export const timelineSnapToleranceSeconds = (
  zoom: number,
  enabled = true,
  pixelsPerSecond = 100,
  maxPixels = 10,
) => enabled && Number.isFinite(zoom) && zoom > 0 && pixelsPerSecond > 0
  ? maxPixels / (pixelsPerSecond * zoom)
  : 0;

/** Resolves a clip's requested start from pointer movement plus timeline autoscroll. */
export const timelineStartFromPointerDelta = (
  originalStartSeconds: number,
  pointerDeltaPixels: number,
  scrollDeltaPixels: number,
  pixelsPerSecond: number,
) => Number.isFinite(originalStartSeconds)
  && Number.isFinite(pointerDeltaPixels)
  && Number.isFinite(scrollDeltaPixels)
  && Number.isFinite(pixelsPerSecond)
  && pixelsPerSecond > 0
  ? Math.max(0, originalStartSeconds + (pointerDeltaPixels + scrollDeltaPixels) / pixelsPerSecond)
  : Number.NaN;

/** Timeline action geometry, matching the editor's start/end-to-pixel mapping. */
export const timelineClipPixelGeometry = (
  startSeconds: number,
  durationSeconds: number,
  pixelsPerSecond: number,
  originPixels = 0,
) => {
  if (![startSeconds, durationSeconds, pixelsPerSecond, originPixels].every(Number.isFinite)
    || startSeconds < 0 || durationSeconds < 0 || pixelsPerSecond <= 0) return null;
  const left = originPixels + startSeconds * pixelsPerSecond;
  const right = originPixels + (startSeconds + durationSeconds) * pixelsPerSecond;
  return { left, right, width: right - left };
};

/** Displays the actual frame-aligned time represented by a project position. */
export const timelineFramePositionLabel = (seconds: number, fps: number, locale: Locale = 'fr') => {
  const { t, preciseNumber } = interfaceLocalizer(locale);
  if (!Number.isFinite(seconds)) return t('positionUnavailable');
  try {
    const rate = projectFrameRate(fps);
    const frame = Math.max(0, secondsToProjectFrames(seconds, fps));
    const frameLabel = rate.denominator === 1
      ? `f${frame}/${rate.numerator}`
      : `f${frame} @ ${t('frameRateRational', { rate: `${rate.numerator}/${rate.denominator}` })}`;
    return `${preciseNumber(projectFramesToSeconds(frame, fps))} s · ${frameLabel}`;
  } catch {
    return t('positionUnavailable');
  }
};

export const fitTimelineZoom = (endSeconds: number, viewportWidth: number, startLeft: number, basePixelsPerSecond: number) => {
  if (endSeconds <= 0 || viewportWidth <= startLeft + 24) return 1;
  return Math.min(TIMELINE_MAX_ZOOM, (viewportWidth - startLeft - 24) / (endSeconds * basePixelsPerSecond));
};

export const timelineRulerStep = (pixelsPerSecond: number) => {
  if (pixelsPerSecond >= 25) return 1;
  const target = 50 / pixelsPerSecond;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  return ([1, 2, 5].find((step) => step * magnitude >= target) ?? 10) * magnitude;
};

export const zoomAtPointer = (params: { zoom: number; deltaY: number; pointerX: number; scrollLeft: number; startLeft: number; scaleWidth: number; minimumZoom?: number }) => {
  const nextZoom = Math.max(params.minimumZoom ?? TIMELINE_MIN_MANUAL_ZOOM, Math.min(TIMELINE_MAX_ZOOM, params.zoom * (params.deltaY < 0 ? 1.12 : 1 / 1.12)));
  const timeAtPointer = Math.max(0, (params.scrollLeft + params.pointerX - params.startLeft) / params.scaleWidth);
  return { zoom: nextZoom, scrollLeft: Math.max(0, timeAtPointer * params.scaleWidth * (nextZoom / params.zoom) + params.startLeft - params.pointerX) };
};
