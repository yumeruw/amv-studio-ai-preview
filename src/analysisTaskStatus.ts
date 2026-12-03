export type AnalysisTaskStatus = { kind: 'shots' | 'music' | 'studio' | 'montage' | 'proxy'; label: string; ratio?: number; completed?: number; total?: number; cancel?: () => void };
export type AnalysisNotice = { id: number; state: 'completed' | 'cancelled' | 'error'; message: string; details?: string };

const current = new Map<string, AnalysisTaskStatus>();
const listeners = new Set<() => void>();
const noticeListeners = new Set<() => void>();
let notice: AnalysisNotice | null = null;
let nextNoticeId = 0;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

export function setAnalysisTask(key: string, status: AnalysisTaskStatus | null) {
  if (status) current.set(key, status);
  else current.delete(key);
  for (const listener of listeners) listener();
}

export function subscribeAnalysisTask(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAnalysisTask() { return current.values().next().value ?? null; }

export function batchProgress(completed: number, currentRatio: number | undefined, total: number): number | undefined {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(completed)) return undefined;
  const done = Math.max(0, Math.min(total, completed));
  const active = Number.isFinite(currentRatio) ? Math.max(0, Math.min(1, currentRatio!)) : 0;
  // Reserve 100% for the terminal state after persistence and validation finish.
  return Math.min(0.99, (done + active) / total);
}

export function publishAnalysisNotice(input: Omit<AnalysisNotice, 'id'>, durationMs?: number) {
  if (noticeTimer !== undefined) clearTimeout(noticeTimer);
  notice = { ...input, id: ++nextNoticeId };
  for (const listener of noticeListeners) listener();
  if (durationMs !== undefined && durationMs > 0) {
    const id = notice.id;
    noticeTimer = setTimeout(() => dismissAnalysisNotice(id), durationMs);
  }
}

export function dismissAnalysisNotice(id: number) {
  if (!notice || notice.id !== id) return;
  if (noticeTimer !== undefined) clearTimeout(noticeTimer);
  noticeTimer = undefined;
  notice = null;
  for (const listener of noticeListeners) listener();
}

export function subscribeAnalysisNotice(listener: () => void) {
  noticeListeners.add(listener);
  return () => noticeListeners.delete(listener);
}

export function getAnalysisNotice() { return notice; }
