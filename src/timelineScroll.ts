export interface TimelineScrollMetrics {
  scrollWidth: number;
  clientWidth: number;
}

export const timelineMaxScrollLeft = ({ scrollWidth, clientWidth }: TimelineScrollMetrics) =>
  Math.max(0, scrollWidth - clientWidth);

export const clampTimelineScrollLeft = (requested: number, metrics: TimelineScrollMetrics) =>
  Math.min(timelineMaxScrollLeft(metrics), Math.max(0, Number.isFinite(requested) ? requested : 0));

// Only explicit jumps (Studio transfer, agent result, locate clip) should
// reframe the edit. The track controls cover the left side of the grid.
export function scrollToRevealCut(x: number, startLeft: number, metrics: TimelineScrollMetrics & { scrollLeft: number }) {
  const width = metrics.clientWidth - startLeft;
  if (width <= 0 || !Number.isFinite(x)) return;
  const offset = x - metrics.scrollLeft - startLeft;
  if (offset >= 0 && offset <= width * 0.75) return;
  const next = clampTimelineScrollLeft(x - startLeft - width * 0.15, metrics);
  return next === metrics.scrollLeft ? undefined : next;
}
