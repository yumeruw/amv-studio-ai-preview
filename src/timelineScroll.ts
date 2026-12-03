export interface TimelineScrollMetrics {
  scrollWidth: number;
  clientWidth: number;
}

export const timelineMaxScrollLeft = ({ scrollWidth, clientWidth }: TimelineScrollMetrics) =>
  Math.max(0, scrollWidth - clientWidth);

export const clampTimelineScrollLeft = (requested: number, metrics: TimelineScrollMetrics) =>
  Math.min(timelineMaxScrollLeft(metrics), Math.max(0, Number.isFinite(requested) ? requested : 0));
