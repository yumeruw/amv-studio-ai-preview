import { timelinePointerSeconds } from './timelineDrag.js';
import { projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';

export interface TimelineContextMenuPositionInput {
  anchorX: number;
  anchorY: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface TimelineContextMenuPosition {
  left: number;
  top: number;
  maxHeight: number;
}

export const positionTimelineContextMenu = ({
  anchorX,
  anchorY,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  margin = 8,
}: TimelineContextMenuPositionInput): TimelineContextMenuPosition => {
  const safeMargin = Math.max(0, Math.min(margin, viewportWidth / 2, viewportHeight / 2));
  const maxWidth = Math.max(0, viewportWidth - safeMargin * 2);
  const maxHeight = Math.max(0, viewportHeight - safeMargin * 2);
  const width = Math.min(Math.max(0, menuWidth), maxWidth);
  const height = Math.min(Math.max(0, menuHeight), maxHeight);
  const left = Math.min(
    Math.max(safeMargin, anchorX + width <= viewportWidth - safeMargin ? anchorX : anchorX - width),
    Math.max(safeMargin, viewportWidth - safeMargin - width),
  );
  const spaceBelow = viewportHeight - safeMargin - anchorY;
  const spaceAbove = anchorY - safeMargin;
  const preferAbove = spaceBelow < height && spaceAbove > spaceBelow;
  const requestedTop = preferAbove ? anchorY - height : anchorY;
  const top = Math.min(Math.max(safeMargin, requestedTop), Math.max(safeMargin, viewportHeight - safeMargin - height));

  return { left, top, maxHeight };
};

export interface TimelineContextPastePositionInput {
  clientX: number;
  editAreaLeft: number;
  scrollLeft: number;
  startLeft: number;
  pixelsPerSecond: number;
  fps: number;
}

/** Converts the context-click position to the nearest project frame. */
export const timelineContextPasteSeconds = ({
  clientX,
  editAreaLeft,
  scrollLeft,
  startLeft,
  pixelsPerSecond,
  fps,
}: TimelineContextPastePositionInput): number => {
  if (![clientX, editAreaLeft, scrollLeft, startLeft, pixelsPerSecond, fps].every(Number.isFinite)
    || pixelsPerSecond <= 0 || fps <= 0) return Number.NaN;
  const contentLeft = editAreaLeft + startLeft - scrollLeft;
  const seconds = timelinePointerSeconds(clientX, contentLeft, pixelsPerSecond);
  try {
    return projectFramesToSeconds(secondsToProjectFrames(seconds, fps), fps);
  } catch {
    return Number.NaN;
  }
};
