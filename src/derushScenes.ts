import type { ProjectDocument, ShotAnalysis } from './projectApi';
import type { ShotRange } from './derushInsertion';
import { normalizeMediaPath } from './mediaImport.js';
import { nearDuplicate, shotFingerprints } from './studioVisualContext.js';

export type ShotIndex = ShotAnalysis & { originalPath: string; threshold: number };
export type BoardShot = {
  source: string; path: string; scene: ShotRange; key: string; index: number; used: boolean;
};
export type SceneLibrary = { favorites: string[]; collections: { name: string; keys: string[] }[] };
export type Features = ReturnType<typeof shotFingerprints>;
export const BOARD_STORAGE = 'amv.derush.scenes.v1';

const sceneKey = (source: string, start: number, end: number) => JSON.stringify([normalizeMediaPath(source), start, end]);

function decodeKey(key: unknown): [string, number, number] | undefined {
  if (typeof key !== 'string') return;
  try {
    const parts = JSON.parse(key);
    if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string'
      && Number.isSafeInteger(parts[1]) && Number.isSafeInteger(parts[2]) && parts[1] >= 0 && parts[2] > parts[1]) {
      return [String(parts[0]), Number(parts[1]), Number(parts[2])];
    }
  } catch { /* Skip an incomplete bookmark, keeping the others. */ }
  return undefined;
}

export function readSceneLibrary(): SceneLibrary {
  const clean = (keys: unknown) => Array.isArray(keys) ? [...new Set<string>(keys.filter(key => decodeKey(key)))] : [];
  try {
    const value = JSON.parse(localStorage.getItem(BOARD_STORAGE) ?? 'null');
    if (value && Array.isArray(value.collections)) return {
      favorites: clean(value.favorites),
      collections: value.collections.flatMap((item: SceneLibrary['collections'][number]) =>
        typeof item?.name === 'string' && item.name.trim() ? [{ name: item.name, keys: clean(item.keys) }] : []),
    };
  } catch { /* The global library can also be used without storage. */ }
  return { favorites: [], collections: [] };
}

export function updateSceneSources(library: SceneLibrary, removed: string[], replacement?: string): SceneLibrary {
  const old = new Set(removed.map(normalizeMediaPath));
  const map = (keys: string[]) => [...new Set(keys.flatMap(key => {
    const parts = decodeKey(key);
    if (!parts || !old.has(parts[0])) return [key];
    return replacement ? [sceneKey(replacement, parts[1], parts[2])] : [];
  }))];
  return { favorites: map(library.favorites), collections: library.collections.map(item => ({ ...item, keys: map(item.keys) })) };
}

export function unopenedSources(keys: string[], loaded: BoardShot[]) {
  const open = new Set(loaded.map(item => normalizeMediaPath(item.source)));
  return new Set(keys.flatMap(key => {
    const parts = decodeKey(key);
    return parts && !open.has(parts[0]) ? [parts[0]] : [];
  }));
}

type Interval = { start: number; end: number };
function usedIntervals(project?: ProjectDocument) {
  const intervals = new Map<string, Interval[]>();
  if (!project) return intervals;
  const paths = new Map(project.media.map(item => [item.id.toLowerCase(), normalizeMediaPath(item.path)]));
  for (const track of project.timeline.tracks) {
    if (track.kind !== 'video') continue;
    for (const clip of track.clips) {
      const path = paths.get(clip.media_id.toLowerCase());
      if (!path) continue;
      const start = clip.source_in.value * clip.source_in.timebase_num / clip.source_in.timebase_den;
      const length = clip.duration.value * clip.duration.timebase_num / clip.duration.timebase_den * (clip.playback_rate ?? 1);
      const uses = intervals.get(path) ?? [];
      uses.push({ start: Math.round(start * 1e6), end: Math.round((start + length) * 1e6) });
      intervals.set(path, uses);
    }
  }
  for (const [path, ranges] of intervals) {
    const merged: Interval[] = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      const last = merged[merged.length - 1];
      if (last && last.end >= range.start) last.end = Math.max(last.end, range.end);
      else merged.push(range);
    }
    intervals.set(path, merged);
  }
  return intervals;
}

function overlaps(ranges: Interval[], scene: ShotRange) {
  let left = 0, right = ranges.length;
  while (left < right) {
    const center = (left + right) >> 1;
    if (ranges[center]!.end <= scene.start_us) left = center + 1;
    else right = center;
  }
  return left < ranges.length && ranges[left]!.start < scene.end_us;
}

export function boardShots(sources: ShotIndex[], project?: ProjectDocument): BoardShot[] {
  const used = usedIntervals(project);
  return sources.flatMap(({ source, originalPath, scenes }) => {
    const ranges = used.get(normalizeMediaPath(source)) ?? used.get(normalizeMediaPath(originalPath)) ?? [];
    return scenes.map((scene, index) => ({
      scene, source, path: originalPath, index, key: sceneKey(source, scene.start_us, scene.end_us), used: overlaps(ranges, scene),
    }));
  });
}

export function features(scene: ShotRange, cache: WeakMap<ShotRange, Features>) {
  const cached = cache.get(scene);
  if (cached) return cached;
  const values = shotFingerprints(scene.content);
  if (values.length) cache.set(scene, values);
  return values;
}

function bitCount(bits: number) {
  let count = 0;
  for (; bits; count++) bits &= bits - 1;
  return count;
}

export function visualDistance(first: Features, second: Features) {
  if (!first.length || !second.length) return Infinity;
  const distance = (a: Features, b: Features) => a.reduce((sum, [x, y]) =>
    sum + Math.min(...b.map(([u, v]) => bitCount(x ^ u) + bitCount(y ^ v))), 0) / a.length;
  return (distance(first, second) + distance(second, first)) / 2;
}

// Candidate lookup by shared bytes avoids a quadratic comparison of long episodes.
// Two frames up to six bits apart share at least two of their eight bytes.
export async function duplicateGroups(shots: BoardShot[], cache: WeakMap<ShotRange, Features>, signal: AbortSignal) {
  const buckets = new Map<number, BoardShot[]>();
  const groups = new Map<BoardShot, BoardShot[]>();
  let deadline = performance.now() + 8;
  for (const shot of shots) {
    if (performance.now() > deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (signal.aborted) return [];
      deadline = performance.now() + 8;
    }
    const values = features(shot.scene, cache);
    if (!values.length || shot.scene.content?.artifact === 'black') continue;
    const bands = new Set<number>();
    for (const [high, low] of values) for (let i = 0; i < 4; i++) {
      bands.add((i << 8) | ((high >>> (8 * i)) & 255));
      bands.add(((i + 4) << 8) | ((low >>> (8 * i)) & 255));
    }
    const seen = new Set<BoardShot>();
    let leader: BoardShot | undefined;
    for (const band of bands) {
      for (const candidate of buckets.get(band) ?? []) {
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (nearDuplicate(values, features(candidate.scene, cache))) { leader = candidate; break; }
      }
      if (leader) break;
    }
    if (leader) {
      const matches = groups.get(leader) ?? [leader];
      matches.push(shot);
      groups.set(leader, matches);
    } else {
      for (const band of bands) {
        const bucket = buckets.get(band) ?? [];
        // Bound comparisons even on nearly static titles and long black frames.
        if (bucket.length === 48) bucket.shift();
        bucket.push(shot);
        buckets.set(band, bucket);
      }
    }
  }
  return [...groups.values()];
}
