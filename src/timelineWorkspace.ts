export type TimelineWorkspaceMode = 'normal' | 'montage' | 'maximized';

export const MIN_WORKSPACE_TIMELINE_HEIGHT = 220;
export const NORMAL_WORKSPACE_MAIN_MIN_HEIGHT = 360;
export const MONTAGE_WORKSPACE_MAIN_MIN_HEIGHT = 260;
export const MAXIMIZED_WORKSPACE_MAIN_MIN_HEIGHT = 180;
export const NORMAL_WORKSPACE_TIMELINE_MAX_HEIGHT = 520;
export const MONTAGE_WORKSPACE_TIMELINE_HEIGHT = 620;
export const WORKSPACE_SPLITTER_HEIGHT = 9;
export const WORKSPACE_BOTTOM_MARGIN = 12;

export const minimumWorkspaceMainHeight = (mode: TimelineWorkspaceMode): number => {
  if (mode === 'maximized') return MAXIMIZED_WORKSPACE_MAIN_MIN_HEIGHT;
  if (mode === 'montage') return MONTAGE_WORKSPACE_MAIN_MIN_HEIGHT;
  return NORMAL_WORKSPACE_MAIN_MIN_HEIGHT;
};

export const getWorkspaceTimelineMaxHeight = (
  bodyHeight: number,
  mode: TimelineWorkspaceMode,
): number => {
  const available = bodyHeight
    - minimumWorkspaceMainHeight(mode)
    - WORKSPACE_SPLITTER_HEIGHT
    - WORKSPACE_BOTTOM_MARGIN;
  const modeLimit = mode === 'normal'
    ? NORMAL_WORKSPACE_TIMELINE_MAX_HEIGHT
    : mode === 'montage'
      ? MONTAGE_WORKSPACE_TIMELINE_HEIGHT
      : Number.POSITIVE_INFINITY;
  return Math.max(MIN_WORKSPACE_TIMELINE_HEIGHT, Math.min(modeLimit, available));
};

export const getWorkspaceTimelineTargetHeight = (
  mode: TimelineWorkspaceMode,
  maxHeight: number,
  rememberedHeight: number,
): number => {
  if (mode === 'maximized') return maxHeight;
  if (mode === 'montage') return Math.max(MIN_WORKSPACE_TIMELINE_HEIGHT, Math.min(MONTAGE_WORKSPACE_TIMELINE_HEIGHT, maxHeight));
  return Math.max(MIN_WORKSPACE_TIMELINE_HEIGHT, Math.min(rememberedHeight, maxHeight));
};

export const clampWorkspaceTimelineHeight = (height: number, maxHeight: number): number =>
  Math.max(MIN_WORKSPACE_TIMELINE_HEIGHT, Math.min(height, maxHeight));
