import { projectFramesToSeconds } from './frameRate.js';
import { normalizeMediaPath } from './mediaImport.js';
import { frameTimeToSeconds } from './timelineOperations.js';
import type { MontagePlan } from './automaticMontage.js';
import type { ProjectDocument } from './projectApi.js';

type ShotReference = { start: number; end: number; source: string; sourceIn: number; rate: number } & (
  { surface: 'studio'; slot: number } | { surface: 'montage'; slot: string }
);
export type AgentFinding = ShotReference & { reason: string; query?: string;
  activity?: { value: number; desired: 'more' | 'less' } };

export function studioShotReference(plan: MontagePlan, cut: MontagePlan['cuts'][number]): ShotReference {
  return { surface: 'studio', slot: cut.startFrame, start: projectFramesToSeconds(cut.startFrame, plan.fps),
    end: projectFramesToSeconds(cut.startFrame + cut.frames, plan.fps), source: cut.source,
    sourceIn: cut.sourceInUs / 1e6, rate: cut.playbackRate ?? 1 };
}

export function montageShotReference(project: ProjectDocument, id: string): ShotReference | undefined {
  for (const track of project.timeline.tracks) {
    if (track.kind !== 'video') continue;
    const clip = track.clips.find((item) => item.id === id);
    if (!clip) continue;
    const media = project.media.find((item) => item.id.toLowerCase() === clip.media_id.toLowerCase());
    if (media?.media_type !== 'video' || media.missing) return;
    const start = frameTimeToSeconds(clip.start);
    return { surface: 'montage', slot: clip.id, start, end: start + frameTimeToSeconds(clip.duration),
      source: media.path, sourceIn: frameTimeToSeconds(clip.source_in), rate: clip.playback_rate ?? 1 };
  }
  return undefined;
}

export function currentAgentFinding(finding: AgentFinding, project: ProjectDocument, plan?: MontagePlan) {
  const cut = finding.surface === 'studio' && plan?.cuts.find(({ startFrame }) => startFrame === finding.slot);
  const current = finding.surface === 'montage' ? montageShotReference(project, finding.slot)
    : cut && plan ? studioShotReference(plan, cut) : undefined;
  return Boolean(current && current.start === finding.start && current.end === finding.end
    && normalizeMediaPath(current.source) === normalizeMediaPath(finding.source)
    && current.sourceIn === finding.sourceIn && current.rate === finding.rate);
}
