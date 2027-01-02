import type { MediaReference, ProjectDocument, RelinkScan } from './projectApi';
import { normalizeMediaPath } from './mediaImport.js';
import type { MontagePlan } from './automaticMontage';
import type { StudioDirection } from './studioDirection';

export const fileName = (path: string) => path.split(/[\\/]/).pop() || path;
export function findMatches(missing: MediaReference[], scan: RelinkScan) {
  // The chosen folder determines the filesystem, including for relative paths
  // and projects moved between Windows and a case-sensitive filesystem.
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(scan.paths[0] ?? '');
  const nameKey = (path: string) => windows ? fileName(path).toLowerCase() : fileName(path);
  const sources = new Map<string, number>();
  const matches = new Map<string, string[]>();
  for (const media of missing) {
    const name = nameKey(media.path);
    sources.set(name, (sources.get(name) ?? 0) + 1);
  }
  for (const path of scan.paths) {
    const name = nameKey(path);
    const list = matches.get(name) ?? [];
    list.push(path);
    matches.set(name, list);
  }
  return missing.map(media => {
    const name = nameKey(media.path);
    const paths = matches.get(name) ?? [];
    // Incomplete scans can hide a second candidate. Never guess which episode was intended.
    const suggested = !scan.incomplete && paths.length === 1 && sources.get(name) === 1 ? paths[0] : undefined;
    return { media, paths, suggested };
  });
}

export function sourceEnds(project: ProjectDocument) {
  const ends = new Map<string, number>();
  for (const track of project.timeline.tracks) for (const clip of track.clips) {
    const id = clip.media_id.toLowerCase();
    const start = clip.source_in.value * clip.source_in.timebase_num / clip.source_in.timebase_den;
    const duration = clip.duration.value * clip.duration.timebase_num / clip.duration.timebase_den;
    ends.set(id, Math.max(ends.get(id) ?? 0, start + duration * (clip.playback_rate ?? 1)));
  }
  return ends;
}

export function compatibility(original: MediaReference, candidate: MediaReference, required = 0) {
  if (candidate.media_type !== original.media_type || candidate.missing) return 'relinkWrongType';
  const from = original.metadata;
  const to = candidate.metadata;
  if (original.media_type !== 'image') {
    if (!to?.duration_seconds || !Number.isFinite(to.duration_seconds)
      || to.duration_seconds <= 0 || to.duration_seconds + 1e-7 < required) return 'relinkShort';
    if (!from?.duration_seconds || Math.abs(from.duration_seconds - to.duration_seconds) > 0.05
      || (['width', 'height', 'channels', 'sample_rate_hz'] as const).some(k => from[k] && from[k] !== to[k])
      || (from.frame_rate && (!to.frame_rate || from.frame_rate.numerator * to.frame_rate.denominator
        !== to.frame_rate.numerator * from.frame_rate.denominator))) return 'relinkDifferent';
  }
  return undefined;
}

export type PathChanges = Map<string, string>;
export const remapPath = (links: PathChanges, path: string) => links.get(normalizeMediaPath(path)) ?? path;
export function changedMediaPaths(before: Pick<MediaReference, 'id' | 'path'>[], after: MediaReference[]): PathChanges {
  const links: PathChanges = new Map();
  if (before === after) return links;
  const previous = new Map(before.map(m => [m.id, m.path]));
  for (const item of after) {
    const original = previous.get(item.id);
    if (original && original !== item.path) links.set(normalizeMediaPath(original), item.path);
  }
  return links;
}

export function remapPlan(plan: MontagePlan | undefined, links: PathChanges) {
  if (!plan) return plan;
  const music = remapPath(links, plan.music);
  const cuts = plan.cuts.map(cut => {
    const source = remapPath(links, cut.source);
    return source === cut.source ? cut : { ...cut, source };
  });
  return music === plan.music && cuts.every((v, i) => v === plan.cuts[i]) ? plan : { ...plan, music, cuts };
}

export function remapDirection(direction: StudioDirection, links: PathChanges): StudioDirection {
  return {
    ...direction, music: remapPath(links, direction.music),
    ...(direction.excluded && { excluded: direction.excluded.map(range => ({
      ...range, source: remapPath(links, range.source),
    })) }),
  };
}

// Also used by undo/redo. Preserve any art direction entered after reconnecting.
export function withMedia(project: ProjectDocument, media: MediaReference[]): ProjectDocument {
  const links = changedMediaPaths(project.media, media);
  if (!links.size) return { ...project, media };
  const direction = project.studio_direction;
  const replace = (path: string) => remapPath(links, path);
  return {
    ...project, media,
    ...(project.studio_sources && { studio_sources: [...new Set(project.studio_sources.map(replace))] }),
    ...(direction && { studio_direction: remapDirection(direction, links) }),
  };
}

// A path already selected independently in Studio would be merged with a
// relinked source, making the reverse mapping on undo ambiguous.
export function studioPaths(project: Pick<ProjectDocument, 'studio_sources' | 'studio_direction'>,
  draft?: { song: string; sources: string[]; plan?: MontagePlan },
  history: { plan?: MontagePlan; direction?: StudioDirection }[] = []) {
  const paths = new Set<string>();
  const add = (path?: string) => { if (path) paths.add(normalizeMediaPath(path)); };
  project.studio_sources?.forEach(add);
  add(project.studio_direction?.music);
  project.studio_direction?.excluded?.forEach(range => add(range.source));
  draft?.sources.forEach(add);
  add(draft?.song);
  add(draft?.plan?.music);
  draft?.plan?.cuts.forEach(cut => add(cut.source));
  for (const { plan, direction } of history) {
    add(plan?.music);
    plan?.cuts.forEach(cut => add(cut.source));
    add(direction?.music);
    direction?.excluded?.forEach(range => add(range.source));
  }
  return paths;
}

export function applyReplacements(project: ProjectDocument, approved: Map<string, MediaReference>, reserved = studioPaths(project)) {
  const used = new Set<string>();
  const ends = sourceEnds(project);
  const media = project.media.map(original => {
    const next = approved.get(original.id);
    const path = normalizeMediaPath((next ?? original).path);
    if (used.has(path)) throw new Error('relinkDuplicate');
    used.add(path);
    if (!next) return original;
    if (path !== normalizeMediaPath(original.path) && reserved.has(path)) throw new Error('relinkStudioConflict');
    const issue = compatibility(original, next, ends.get(original.id.toLowerCase()));
    if (!original.missing || (issue && issue !== 'relinkDifferent')) throw new Error('relinkChanged');
    return { ...next, id: original.id, name: original.name === fileName(original.path) ? next.name : original.name };
  });
  return withMedia(project, media);
}
