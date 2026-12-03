import type { TimelineWorkspaceMode } from './timelineWorkspace';

export const TIMELINE_WORKSPACE_PREFERENCE_KEY = 'amv-studio-ai.timeline-workspace-mode';
export const DEFAULT_TIMELINE_WORKSPACE_MODE: TimelineWorkspaceMode = 'montage';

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
