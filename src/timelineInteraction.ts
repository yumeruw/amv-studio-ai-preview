export type TimelineTool = 'select' | 'blade';
// Compatibility for callers of the old resolver. Keyboard handling and
// toolbar hints share the editor's live, customizable map.
export { resolveEditorCommand as resolveTimelineShortcut } from './editorShortcuts.js';

export const shouldReturnToSelectionAfterSplit = (activeTool: TimelineTool, splitSucceeded: boolean): boolean =>
  activeTool === 'blade' && splitSucceeded;

export const shouldToggleTimelineSelection = (input: { ctrlKey?: boolean; metaKey?: boolean }) =>
  Boolean(input.ctrlKey || input.metaKey);

export const shouldCommitClipExchange = (
  exchangeMode: boolean,
  recognizedDrag: boolean,
  sourceClipId: string | null,
  targetClipId: string | null,
) => exchangeMode && recognizedDrag && Boolean(sourceClipId && targetClipId && sourceClipId !== targetClipId);

export const resolveTimelineActionClick = (tool: TimelineTool, clipId: string, time: number) =>
  tool === 'blade'
    ? { type: 'split' as const, clipId, time }
    : { type: 'select' as const, clipId };
