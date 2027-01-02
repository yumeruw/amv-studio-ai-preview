import { resolveEditorCommand } from './editorShortcuts.js';
import type { ExactFrameRate } from './projectApi';

export type PreviewCommand =
  | 'toggle-playback'
  | 'previous-frame'
  | 'next-frame'
  | 'previous-cut'
  | 'next-cut'
  | 'previous-marker'
  | 'next-marker'
  | 'seek-backward-5'
  | 'seek-forward-5';

export interface PreviewShortcutDispatchContext {
  command: PreviewCommand;
  repeat?: boolean;
  defaultPrevented?: boolean;
  targetIsEditing?: boolean;
  activeElementIsEditing?: boolean;
  targetIsInteractive?: boolean;
  activeElementIsInteractive?: boolean;
  targetInEditorScope?: boolean;
  activeElementInEditorScope?: boolean;
  timelineGestureActive?: boolean;
}

export const shouldIgnorePreviewShortcut = ({
  command,
  repeat = false,
  defaultPrevented = false,
  targetIsEditing = false,
  activeElementIsEditing = false,
  targetIsInteractive = false,
  activeElementIsInteractive = false,
  targetInEditorScope = false,
  activeElementInEditorScope = false,
  timelineGestureActive = false,
}: PreviewShortcutDispatchContext): boolean => {
  if (repeat || defaultPrevented || targetIsEditing || activeElementIsEditing || timelineGestureActive) return true;
  if (command === 'toggle-playback') {
    if (targetInEditorScope || activeElementInEditorScope) return false;
  }
  return targetIsInteractive || activeElementIsInteractive;
};

export interface PreviewAudioState {
  volume: number;
  muted: boolean;
  previousVolume: number;
}

export const INITIAL_PREVIEW_AUDIO_STATE: PreviewAudioState = {
  volume: 1,
  muted: false,
  previousVolume: 1,
};

export const setPreviewVolume = (
  state: PreviewAudioState,
  volume: number,
): PreviewAudioState => {
  const nextVolume = Number.isFinite(volume)
    ? Math.min(1, Math.max(0, volume))
    : state.volume;
  return {
    ...state,
    volume: nextVolume,
    previousVolume: nextVolume > 0 ? nextVolume : state.previousVolume,
  };
};

export const togglePreviewMute = (state: PreviewAudioState): PreviewAudioState => {
  if (state.muted || state.volume === 0) {
    const restoredVolume = state.volume > 0
      ? state.volume
      : state.previousVolume > 0
        ? state.previousVolume
        : 1;
    return {
      volume: restoredVolume,
      muted: false,
      previousVolume: restoredVolume,
    };
  }

  return {
    ...state,
    muted: true,
    previousVolume: state.volume,
  };
};

const INTERACTIVE_TARGET_SELECTOR =
  'input, textarea, select, button, a, video, [contenteditable], [role="button"], [role="slider"], [tabindex]:not([tabindex="-1"])';

export const isInteractivePreviewTarget = (element: Element | null): boolean =>
  Boolean(element?.closest(INTERACTIVE_TARGET_SELECTOR));

export const getFrameDuration = (
  frameRate: ExactFrameRate | null | undefined,
): number | null => {
  if (
    !frameRate ||
    !Number.isSafeInteger(frameRate.numerator) ||
    !Number.isSafeInteger(frameRate.denominator) ||
    frameRate.numerator <= 0 ||
    frameRate.denominator <= 0
  ) {
    return null;
  }

  return frameRate.denominator / frameRate.numerator;
};

export const clampPreviewTime = (
  time: number,
  duration: number | null | undefined,
): number => {
  const finiteTime = Number.isFinite(time) ? Math.max(0, time) : 0;
  return Number.isFinite(duration) && duration !== null && duration !== undefined && duration >= 0
    ? Math.min(finiteTime, duration)
    : finiteTime;
};

export const calculateFrameStepTime = (
  currentTime: number,
  duration: number | null | undefined,
  frameRate: ExactFrameRate | null | undefined,
  direction: -1 | 1,
  frames = 1,
): number | null => {
  if (!Number.isFinite(currentTime)) return null;
  const frameDuration = getFrameDuration(frameRate);
  if (frameDuration === null || !frameRate) return null;

  // Derive each target from the rational frame rate to avoid accumulating drift.
  const position = Math.max(0, currentTime) * frameRate.numerator / frameRate.denominator;
  const currentFrame = direction === 1 ? Math.floor(position + 1e-7) : Math.ceil(position - 1e-7);
  const targetFrame = Math.max(0, currentFrame + direction * frames);
  const targetTime = targetFrame * frameRate.denominator / frameRate.numerator;
  return clampPreviewTime(targetTime, duration);
};

export const previewHoldFrameStride = (heldMilliseconds: number): number =>
  Math.min(6, 1 + Math.floor(Math.max(0, heldMilliseconds - 280) / 260));

export const PREVIEW_PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const resolvePreviewShortcut = (
  input: string | KeyboardEvent,
  shiftKey = false,
  hasOtherModifier = false,
): PreviewCommand | null => {
  if (hasOtherModifier) return null;
  const command = resolveEditorCommand(typeof input === 'string' ? { key: input, shiftKey } : input);
  switch (command) {
    case 'toggle-playback': case 'previous-frame': case 'next-frame':
    case 'previous-marker': case 'next-marker':
    case 'previous-cut': case 'next-cut': case 'seek-backward-5': case 'seek-forward-5':
      return command;
    default: return null;
  }
};

export const formatPreviewTime = (seconds: number | null | undefined): string => {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--.---';
  }

  const totalMilliseconds = Math.round(seconds * 1000);
  const wholeSeconds = Math.floor(totalMilliseconds / 1000);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const remainder = wholeSeconds % 60;
  const milliseconds = totalMilliseconds % 1000;
  const clock = hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;

  return `${clock}.${String(milliseconds).padStart(3, '0')}`;
};
