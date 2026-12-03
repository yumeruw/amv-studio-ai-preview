export interface TimelineTrackHitArea {
  trackId: string;
  top: number;
  bottom: number;
}

export type TimelineDropHit =
  | { type: 'track'; trackId: string; index: number }
  | { type: 'insert'; insertTrackIndex: number };

/**
 * Resolves a vertical pointer position against the real rendered track bounds.
 * Existing tracks take precedence over their edges; only actual gaps and the
 * space outside the first/last track represent an automatic insertion target.
 */
export const resolveTimelineDropHit = (
  rows: TimelineTrackHitArea[],
  clientY: number,
): TimelineDropHit | null => {
  if (!Number.isFinite(clientY)) return null;

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row && clientY >= row.top && (clientY < row.bottom || (index === rows.length - 1 && clientY <= row.bottom))) {
      return { type: 'track', trackId: row.trackId, index };
    }
  }

  if (rows.length === 0) return { type: 'insert', insertTrackIndex: 0 };
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return null;
  if (clientY < first.top) return { type: 'insert', insertTrackIndex: 0 };
  if (clientY > last.bottom) return { type: 'insert', insertTrackIndex: rows.length };

  for (let index = 0; index < rows.length - 1; index += 1) {
    const current = rows[index];
    const next = rows[index + 1];
    if (current && next && clientY >= current.bottom && clientY < next.top) {
      return { type: 'insert', insertTrackIndex: index + 1 };
    }
  }
  return null;
};

/**
 * A clip's source row owns its immediately adjacent insertion gaps by default.
 * This prevents a pointer grazing the clip edge from creating a row. Holding
 * Alt explicitly opts into creating a neighboring row; distant gaps remain
 * valid targets because reaching them requires crossing another rendered row.
 */
export const resolveTimelineClipDropHit = (
  rows: TimelineTrackHitArea[],
  clientY: number,
  sourceTrackId: string,
  allowAdjacentInsertion = false,
): TimelineDropHit | null => {
  const hit = resolveTimelineDropHit(rows, clientY);
  if (hit?.type !== 'insert' || allowAdjacentInsertion) return hit;

  const sourceIndex = rows.findIndex((row) => row.trackId === sourceTrackId);
  if (sourceIndex < 0) return hit;
  if (hit.insertTrackIndex !== sourceIndex && hit.insertTrackIndex !== sourceIndex + 1) return hit;
  return { type: 'track', trackId: sourceTrackId, index: sourceIndex };
};
