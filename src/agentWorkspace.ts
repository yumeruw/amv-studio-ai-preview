import type { MontagePlan } from './automaticMontage';
import type { ProjectDocument } from './projectApi';
import { validateTimelineDocument } from './timelineEditorAdapter.js';
import { changesLockedTracks } from './timelineOperations.js';

export type AgentSurface = 'montage' | 'studio';

export type AgentBase = { project: ProjectDocument; removed: readonly string[] } & (
  { surface: 'montage'; sources: readonly string[] }
  | { surface: 'studio'; plan?: MontagePlan; sources: readonly string[]; song: string; engine: string }
);

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((entry, index) => sameValue(entry, right[index]));
  }
  const first = left as Record<string, unknown>;
  const second = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(first), ...Object.keys(second)]);
  return [...keys].every((key) => sameValue(first[key], second[key]));
}
export { sameValue as sameAgentValue };

export function sameMontageContent(base: ProjectDocument, current: ProjectDocument) {
  return base.id === current.id && base.fps === current.fps && base.resolution === current.resolution
    && base.schema_version === current.schema_version && sameValue(base.timeline, current.timeline) && sameValue(base.media, current.media);
}

// Recheck the whole transaction, including restored drafts and resumed work.
// Validation of a single tool's target cannot cover a change to another clip.
export function keepsMontageLocks(base: ProjectDocument, next: ProjectDocument) {
  if (base === next) return true;
  if (changesLockedTracks(base, next)) return false;
  // A replacement may append a new reference. It must not retarget an existing
  // media ID (including one used by a locked clip) to a different file.
  if (base.media !== next.media && !base.media.every((media, index) => sameValue(media, next.media[index]))) return false;
  for (const [index, track] of base.timeline.tracks.entries()) {
    // Swapping two intact tracks can still hide a locked shot behind another layer.
    if (track.locked && next.timeline.tracks[index]?.id !== track.id) return false;
    const locked = track.clips.filter((clip) => clip.locked_for_agent);
    if (!locked.length) continue;
    const updated = next.timeline.tracks.find(({ id }) => id === track.id);
    if (!updated || updated.kind !== track.kind) return false;
    const byId = new Map(updated.clips.map((clip) => [clip.id, clip]));
    if (locked.some((clip) => !sameValue(clip, byId.get(clip.id)))) return false;
  }
  return true;
}

export function isAgentBaseCurrent(base: AgentBase, current: AgentBase) {
  if (base.project.id !== current.project.id || base.project.fps !== current.project.fps
    || base.surface !== current.surface || base.removed !== current.removed || !sameValue(base.sources, current.sources)) return false;
  if (base.surface === 'studio' && current.surface === 'studio') {
    return base.plan === current.plan && base.song === current.song && base.engine === current.engine
      && sameValue(base.project.studio_direction, current.project.studio_direction);
  }
  return sameMontageContent(base.project, current.project)
    && sameValue(base.project.studio_direction, current.project.studio_direction);
}

export function publishMontageAgentEdit(base: ProjectDocument, next: ProjectDocument, current: ProjectDocument,
  commit: (document: ProjectDocument) => boolean) {
  if (!sameMontageContent(base, current) || sameMontageContent(base, next) || !keepsMontageLocks(base, next)) return false;
  const updated = { ...current, timeline: next.timeline, media: next.media };
  return validateTimelineDocument(updated, current).valid && commit(updated);
}
