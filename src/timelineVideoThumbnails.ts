export interface TimelineVideoThumbnailSample {
  timeSeconds: number;
  leftPercent: number;
  widthPercent: number;
}

export const MAX_TIMELINE_VIDEO_THUMBNAILS = 8;
export const TIMELINE_VIDEO_THUMBNAIL_SPACING_PX = 112;

export function timelineVideoThumbnailSamples(
  sourceInSeconds: number,
  clipDurationSeconds: number,
  visibleWidthPixels: number,
): TimelineVideoThumbnailSample[] {
  if (![sourceInSeconds, clipDurationSeconds, visibleWidthPixels].every(Number.isFinite)
    || sourceInSeconds < 0 || clipDurationSeconds <= 0 || visibleWidthPixels <= 0) return [];

  const count = Math.max(1, Math.min(
    MAX_TIMELINE_VIDEO_THUMBNAILS,
    Math.ceil(visibleWidthPixels / TIMELINE_VIDEO_THUMBNAIL_SPACING_PX),
  ));
  return Array.from({ length: count }, (_, index) => ({
    timeSeconds: sourceInSeconds + clipDurationSeconds * ((index + 0.5) / count),
    leftPercent: index / count * 100,
    widthPercent: 100 / count,
  }));
}
