import type { TimelineWorkspaceMode } from './timelineWorkspace';

export const TIMELINE_WORKSPACE_PREFERENCE_KEY = 'amv-studio-ai.timeline-workspace-mode';
export const DEFAULT_TIMELINE_WORKSPACE_MODE: TimelineWorkspaceMode = 'montage';
const LAYOUT_KEY = 'amv.editor.panels.v1';
export type PanelSizes = { width: number; heights: Partial<Record<TimelineWorkspaceMode, number>> };
export function readPanelSizes(storage = browserStorage()): PanelSizes {
  const sizes: PanelSizes = { width: 270, heights: {} };
  try {
    const saved = JSON.parse(storage?.getItem(LAYOUT_KEY) ?? '{}');
    if (Number.isFinite(saved.width)) sizes.width = Math.min(520, Math.max(180, saved.width));
    for (const mode of ['montage', 'normal', 'maximized'] as const) {
      const height = saved.heights?.[mode];
      if (Number.isFinite(height) && height >= 220) sizes.heights[mode] = height;
    }
  } catch { /* Invalid preferences are harmless. */ }
  return sizes;
}
export function savePanelSizes(sizes: PanelSizes, storage = browserStorage()) {
  try { storage?.setItem(LAYOUT_KEY, JSON.stringify(sizes)); } catch { /* Retain the live layout. */ }
}

export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const browserStorage = (): PreferenceStorage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

export const readTimelineWorkspacePreference = (
  storage: PreferenceStorage | undefined = browserStorage(),
): TimelineWorkspaceMode => {
  try {
    const value = storage?.getItem(TIMELINE_WORKSPACE_PREFERENCE_KEY);
    return value === 'normal' || value === 'montage' || value === 'maximized'
      ? value
      : DEFAULT_TIMELINE_WORKSPACE_MODE;
  } catch {
    return DEFAULT_TIMELINE_WORKSPACE_MODE;
  }
};

export const writeTimelineWorkspacePreference = (
  mode: TimelineWorkspaceMode,
  storage: PreferenceStorage | undefined = browserStorage(),
): void => {
  try {
    storage?.setItem(TIMELINE_WORKSPACE_PREFERENCE_KEY, mode);
  } catch {
    // A blocked preference store must not prevent using the editor.
  }
};
