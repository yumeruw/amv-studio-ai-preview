import { projectFramesToSeconds } from './frameRate.js';
import { normalizeMediaPath } from './mediaImport.js';
import { frameTimeToSeconds } from './timelineOperations.js';
import type { MontagePlan } from './automaticMontage';
import type { AgentChanges } from './localEditingAgent';
import type { ProjectDocument } from './projectApi';

export type DraftExcerpt = { source: string; sourceIn: number; duration: number; playbackRate?: number };
type DraftShot = { start: number; duration: number; excerpt?: DraftExcerpt };
export type DraftChange = { slot: string; kind: 'shotAdded' | 'shotRemoved' | 'shotReplaced' | 'shotTiming'; before?: DraftShot; after?: DraftShot };

function timelineShots(project: ProjectDocument) {
  const media = new Map(project.media.map((item) => [item.id.toLowerCase(), item]));
  return new Map(project.timeline.tracks.filter(({ kind }) => kind === 'video').flatMap(({ clips }) => clips.map((clip) => {
    const item = media.get(clip.media_id.toLowerCase());
    const duration = frameTimeToSeconds(clip.duration);
    return [clip.id, { start: frameTimeToSeconds(clip.start), duration,
      excerpt: item?.media_type === 'video' && !item.missing ? { source: item.path, sourceIn: frameTimeToSeconds(clip.source_in), duration,
        ...(clip.playback_rate === undefined ? {} : { playbackRate: clip.playback_rate }) } : undefined,
      media: clip.media_id,
    }] as const;
  })));
}

function studioShots(plan?: MontagePlan) {
  return new Map(plan?.cuts.map((cut) => {
    const duration = projectFramesToSeconds(cut.frames, plan.fps);
    return [String(cut.startFrame), { start: projectFramesToSeconds(cut.startFrame, plan.fps), duration,
      excerpt: { source: cut.source, sourceIn: cut.sourceInUs / 1e6, duration,
        ...(cut.playbackRate === undefined ? {} : { playbackRate: cut.playbackRate }) }, media: normalizeMediaPath(cut.source),
    }] as const;
  }));
}

export function describeAgentDraft(base: { project: ProjectDocument; plan?: MontagePlan }, draft: AgentChanges): DraftChange[] {
  const before = draft.project ? timelineShots(base.project) : studioShots(base.plan);
  const after = draft.project ? timelineShots(draft.project) : studioShots(draft.plan ?? base.plan);
  const changes = [...new Set([...before.keys(), ...after.keys()])].flatMap((key): DraftChange[] => {
    const first = before.get(key);
    const next = after.get(key);
    if (!first && next) return [{ slot: key, kind: 'shotAdded', after: next }];
    if (!next && first) return [{ slot: key, kind: 'shotRemoved', before: first }];
    if (!first || !next) return [];
    if (first.media !== next.media || first.excerpt?.sourceIn !== next.excerpt?.sourceIn
      || (first.excerpt?.playbackRate ?? 1) !== (next.excerpt?.playbackRate ?? 1)) return [{ slot: key, kind: 'shotReplaced', before: first, after: next }];
    if (first.start !== next.start || first.duration !== next.duration) return [{ slot: key, kind: 'shotTiming', before: first, after: next }];
    return [];
  });
  return changes.sort((a, b) => (a.after ?? a.before)!.start - (b.after ?? b.before)!.start);
}
