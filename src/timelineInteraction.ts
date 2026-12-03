export type TimelineTool = 'select' | 'blade';
export type TimelineShortcut = 'blade' | 'select' | 'split' | 'exchange' | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'duplicate' | 'select-all' | 'delete' | null;

export const resolveTimelineShortcut = (input: {
  key: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): TimelineShortcut => {
  const key = input.key.toLowerCase();
  const ctrl = Boolean(input.ctrlKey);
  if (input.altKey || input.metaKey) return null;
  if (ctrl) {
    if (key === 'b' && !input.shiftKey) return 'split';
    if (key === 'x' && !input.shiftKey) return 'cut';
    if (key === 'c' && !input.shiftKey) return 'copy';
    if (key === 'v' && !input.shiftKey) return 'paste';
    if (key === 'd' && !input.shiftKey) return 'duplicate';
    if (key === 'a' && !input.shiftKey) return 'select-all';
    if (key === 'z') return input.shiftKey ? 'redo' : 'undo';
    if (key === 'y' && !input.shiftKey) return 'redo';
    return null;
  }
  if (input.shiftKey) return null;
  if (key === 'delete' || key === 'backspace') return 'delete';
  if (key === 'e') return 'exchange';
  if (key === 'b') return 'blade';
  if (key === 'v') return 'select';
  return null;
};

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
