import type { ShotEngine, ShotReview, ShotReviewCandidate, VisualToolsStatus } from './projectApi';

export function reviewWindow(first: number, last: number, candidate: ShotReviewCandidate) {
  const { start_us: start, end_us: end } = candidate;
  if (![first, last, start, end].every(Number.isSafeInteger) || first < 0 || first > start || start >= end || end > last) return;
  return { start: Math.max(first, start - 300_000) / 1e6, end: Math.min(last, end + 300_000) / 1e6 };
}

// Keep only the decisions, never source paths or frames. Each scan has a new
// identifier so stale decisions cannot migrate to a new cut or a changed file.
export type ReviewChoice = 'kept' | 'ignored' | 'pending';
export function reviewChoices(review: ShotReview, raw: string | null): ReviewChoice[] {
  return review.candidates.map((_, i) => raw?.length !== review.candidates.length ? 'pending'
    : raw[i] === 'k' ? 'kept' : raw[i] === 'i' ? 'ignored' : 'pending');
}
export function storeReviewChoices(choices: ReviewChoice[]) {
  return choices.map((choice) => choice === 'kept' ? 'k' : choice === 'ignored' ? 'i' : '-').join('');
}

export interface IndexedSourceStatus {
  source: string;
  status: string;
  threshold: number;
  engine?: string;
}

export function shotSourceKey(path: string): string {
  if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) return path;
  return path.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/([a-z]:\/)/i, '$1')
    .replace(/^[a-z](?=:)/i, (letter) => letter.toUpperCase());
}

export function withoutShotSources(paths: string[], removed: string[]): string[] {
  const keys = new Set(removed.map(shotSourceKey));
  return paths.filter((path) => !keys.has(shotSourceKey(path)));
}

export type ShotMethod = 'ffmpeg' | 'advanced' | 'hybrid';
export type ShotHardware = 'auto' | 'cpu' | 'nvidia';

export function shotMethod(engine: ShotEngine): ShotMethod {
  return engine === 'ffmpeg_scdet' ? 'ffmpeg' : engine.includes('_hybrid') ? 'hybrid' : 'advanced';
}

export function shotEngine(method: ShotMethod, hardware: ShotHardware, status?: VisualToolsStatus): ShotEngine {
  if (method === 'ffmpeg') return 'ffmpeg_scdet';
  // Classical CPU is the default. The long test did not find a consistent NVDEC gain.
  const nvidia = hardware === 'nvidia' || (hardware === 'auto' && method === 'hybrid'
    && status !== undefined && !status.inventory_only && !status.nvdec_error && !status.cuda_error);
  return method === 'hybrid' ? (nvidia ? 'amv_tools_hybrid_nvdec' : 'amv_tools_hybrid')
    : (nvidia ? 'amv_tools_nvdec' : 'amv_tools');
}

export function shotEngineError(engine: ShotEngine, status?: VisualToolsStatus): string | null {
  if (!status || status.inventory_only) return engine === 'ffmpeg_scdet' ? null : 'La disponibilité de ce détecteur reste à vérifier.';
  if (status.ffmpeg_error || engine === 'ffmpeg_scdet') return status.ffmpeg_error;
  const method = shotMethod(engine);
  const nvidia = engine.endsWith('_nvdec');
  if (method === 'hybrid' && !status.hybrid_supported) return 'Ce build ne propose pas le pack privé TransNetV2.';
  return status.visual_error ?? (method === 'hybrid' ? status.weights_error : null)
    ?? (nvidia ? status.nvdec_error : null)
    ?? (method === 'hybrid' ? nvidia ? status.cuda_error : status.cpu_error : null);
}

export const shotSensitivities: Record<ShotMethod, readonly [number, number, number, number]> = {
  ffmpeg: [18, 10, 7, 4],
  advanced: [56, 40, 32, 24],
  hybrid: [52, 40, 32, 24],
};

export function pathsRequiringShotIndex(paths: string[], indexed: IndexedSourceStatus[], threshold: number,
  engine = 'ffmpeg_scdet', applyDetectorSettings = true): string[] {
  const bySource = new Map(indexed.map((entry) => [shotSourceKey(entry.source), entry]));
  return paths.filter((path) => {
    const entry = bySource.get(shotSourceKey(path));
    return !entry || entry.status !== 'ready'
      || (applyDetectorSettings && (entry.threshold !== threshold || (entry.engine ?? 'ffmpeg_scdet') !== engine));
  });
}

type LibraryStatus = IndexedSourceStatus & { count: number; semantic_count: number; wd_count?: number; visual_ready: boolean };

export function needsContentAnalysis(entry?: LibraryStatus) {
  return entry?.status !== 'ready' || entry.semantic_count < entry.count;
}

export function needsVideoAnalysis(
  entry: LibraryStatus | undefined,
  needsCuts: boolean,
  enrichVisual: boolean,
  indexContent: boolean,
  indexWd = false,
) {
  return needsCuts || (entry?.status === 'ready'
    && ((enrichVisual && !entry.visual_ready) || (indexContent && needsContentAnalysis(entry))
      || (indexWd && (entry.wd_count ?? 0) < entry.count)));
}

// Estimate only the current stage and source, using progress observed in that stage.
export function estimateStageTime() {
  let reference: { stage: string; at: number; completed: number; total: number } | undefined;
  return (stage: string, completed: number, total: number | null, now: number): number | undefined => {
    if (total === null || total <= 0 || completed < 0 || completed >= total) {
      reference = undefined;
      return undefined;
    }
    if (!reference || reference.stage !== stage || reference.total !== total || completed < reference.completed) {
      reference = { stage, completed, total, at: now };
      return undefined;
    }
    const elapsed = (now - reference.at) / 1000;
    const measured = completed - reference.completed;
    if (elapsed < 4 || measured < total * 0.08 || completed < 2) return undefined;
    const remaining = elapsed * (total - completed) / measured;
    return Math.max(5, Math.round(remaining / 5) * 5);
  };
}

// Short videos often finish before enough samples exist for a per-video estimate.
// Exclude the first video, which also pays the model and runtime startup cost.
export function estimateBatchTime() {
  const durations: number[] = [];
  let first = true;
  return (durationMs: number, pending: number): number | undefined => {
    if (first) {
      first = false;
      return undefined;
    }
    if (Number.isFinite(durationMs) && durationMs > 0) {
      durations.push(durationMs);
      if (durations.length > 12) durations.shift();
    }
    if (durations.length < 5 || pending <= 0) return undefined;
    const sorted = durations.slice().sort((a, b) => a - b).slice(1, -1);
    const average = sorted.reduce((sum, duration) => sum + duration, 0) / sorted.length;
    const seconds = average * pending / 1000;
    return seconds < 30 ? Math.max(1, Math.round(seconds)) : Math.round(seconds / 5) * 5;
  };
}
