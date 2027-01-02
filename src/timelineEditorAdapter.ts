import type { ProjectDocument, TimelineClip, TimelineTrack } from './projectApi';
import type { TimelineAction, TimelineRow } from '@xzdarcy/timeline-engine';
import { createTimelineTrack, MAX_TIMELINE_RATE, MIN_TIMELINE_RATE, normalizeTrackOrderAndNames, TRACK_LOCKED } from './timelineOperations.js';
import { nearestTimelineGuide, timelineGuidesBetween, type TimelineGuide } from './timelineGuides.js';
import { frameTimeToProjectFrames, projectFrameDurationSeconds, projectFrameRate, projectFrameTime, projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';

export interface TimelineDropPlan {
  clipId: string;
  targetTrackId: string | null;
  targetTrackKind: 'video' | 'audio';
  insertTrackIndex?: number;
  startSeconds: number;
  durationSeconds: number;
  snappedEdge?: 'start' | 'end';
  valid: boolean;
  error: string | null;
}

export interface TimelineOperationResult {
  valid: boolean;
  error: string | null;
}

const frameTimeSeconds = (time: TimelineClip['start']): number => {
  if (!Number.isSafeInteger(time.value) || !Number.isSafeInteger(time.timebase_num) || !Number.isSafeInteger(time.timebase_den) || time.timebase_num <= 0 || time.timebase_den <= 0) {
    throw new Error('Base de temps invalide.');
  }
  return time.value * time.timebase_num / time.timebase_den;
};

const secondsToFrame = (seconds: number, fps: number): number => {
  try {
    return secondsToProjectFrames(seconds, fps);
  } catch {
    throw new Error('Position temporelle ou cadence invalide.');
  }
};

const clipForTimelineRange = (project: ProjectDocument, clip: TimelineClip, startSeconds: number, endSeconds: number): TimelineClip => {
  const fps = project.fps;
  const frameDuration = projectFrameDurationSeconds(fps);
  const startFrame = secondsToFrame(startSeconds, fps);
  const endFrame = secondsToFrame(endSeconds, fps);
  const oldStartFrame = secondsToFrame(frameTimeSeconds(clip.start), fps);
  const durationFrame = endFrame - startFrame;
  const sourceInFrame = secondsToFrame(frameTimeSeconds(clip.source_in), fps);
  const isMove = Math.abs((endSeconds - startSeconds) - frameTimeSeconds(clip.duration)) < Math.max(1e-8, frameDuration / 4);
  if (isMove) return { ...clip, start: projectFrameTime(startFrame, fps) };
  const isLeftTrim = startFrame !== oldStartFrame;
  const media = mediaForClip(project, clip);
  const nextSourceIn = isLeftTrim && media.media_type !== 'image' ? sourceInFrame + startFrame - oldStartFrame : sourceInFrame;
  const rate = clip.playback_rate ?? 1;
  const alignedSource = Math.abs(sourceInFrame * frameDuration - frameTimeSeconds(clip.source_in)) < 1e-9;
  const trimSource = rate === 1 && alignedSource ? projectFrameTime(nextSourceIn, fps)
    : { value: Math.floor((frameTimeSeconds(clip.source_in) + (startFrame - oldStartFrame) * frameDuration * rate) * 1e6 + 1e-7), timebase_num: 1, timebase_den: 1_000_000 };
  if (startFrame < 0 || durationFrame < 1 || isLeftTrim && media.media_type !== 'image' && trimSource.value < 0) throw new Error('Le clip doit commencer après zéro et durer au moins une image.');
  return {
    ...clip,
    start: projectFrameTime(startFrame, fps),
    source_in: isLeftTrim && media.media_type !== 'image' ? trimSource : clip.source_in,
    duration: projectFrameTime(durationFrame, fps),
  };
};

const findClip = (project: ProjectDocument, clipId: string) => {
  for (const track of project.timeline.tracks) {
    const clip = track.clips.find((candidate) => candidate.id === clipId);
    if (clip) return { track, clip };
  }
  throw new Error('Clip introuvable dans la timeline.');
};

const mediaForClip = (project: ProjectDocument, clip: TimelineClip) => {
  const media = project.media.find((candidate) => candidate.id.toLowerCase() === clip.media_id.toLowerCase());
  if (!media) throw new Error(`Le média associé au clip « ${clip.id} » est absent du projet.`);
  return media;
};

const indexTimelineMedia = (media: ProjectDocument['media']) => {
  const byId = new Map<string, ProjectDocument['media'][number]>();
  for (const item of media) {
    const id = item.id.toLowerCase();
    if (!byId.has(id)) byId.set(id, item);
  }
  return byId;
};

const assertClipRange = (project: ProjectDocument, track: TimelineTrack, clip: TimelineClip, media = mediaForClip(project, clip)) => {
  const { fps } = project;
  projectFrameRate(fps);
  const start = frameTimeToProjectFrames(clip.start, fps);
  const sourceIn = frameTimeSeconds(clip.source_in);
  const durationFrames = frameTimeToProjectFrames(clip.duration, fps);
  const duration = frameTimeSeconds(clip.duration);
  if (![start, sourceIn, duration].every(Number.isFinite) || start < 0 || sourceIn < 0 || durationFrames < 1) {
    throw new Error('Le clip doit commencer après zéro et durer au moins une image.');
  }
  const expectedTrackKind = media.media_type === 'audio' ? 'audio' : 'video';
  if (track.kind !== expectedTrackKind) throw new Error('Le type de média ne correspond pas à la piste.');
  const rate = clip.playback_rate ?? 1;
  if (!Number.isFinite(rate) || !(rate >= MIN_TIMELINE_RATE && rate <= MAX_TIMELINE_RATE)
    || rate !== 1 && media.media_type !== 'video') throw new Error('La vitesse du clip est invalide.');
  const transform = clip.transform;
  if (transform && (track.kind !== 'video'
    || ![transform.x, transform.y, transform.zoom, transform.rotation, transform.opacity].every(Number.isFinite)
    || Math.abs(transform.x) > 100 || Math.abs(transform.y) > 100 || Math.abs(transform.rotation) > 180
    || transform.zoom < 10 || transform.zoom > 400 || transform.opacity < 0 || transform.opacity > 100)) {
    throw new Error('La transformation du clip est invalide.');
  }
  const sourceDuration = media.metadata?.duration_seconds;
  if (media.media_type !== 'image' && sourceDuration !== undefined) {
    if (!Number.isFinite(sourceDuration) || sourceDuration < 0 || sourceIn + duration * rate > sourceDuration + 1e-7) {
      throw new Error(`Le clip « ${media.name} » dépasse la durée disponible du média source.`);
    }
  }
};

/** Single document-level validation used by row edits, trims, previews and final drops. */
export const validateTimelineDocument = (project: ProjectDocument, previous: ProjectDocument = project): TimelineOperationResult => {
  try {
    projectFrameRate(project.fps);
    const trackIds = new Set<string>();
    const clipIds = new Set<string>();
    const mediaById = indexTimelineMedia(project.media);
    let previousClips: Map<string, TimelineClip> | undefined;
    for (const track of project.timeline.tracks) {
      if (!track.id || trackIds.has(track.id)) throw new Error('Identifiant de piste vide ou dupliqué.');
      trackIds.add(track.id);
      const ordered = [...track.clips].sort((a, b) => frameTimeSeconds(a.start) - frameTimeSeconds(b.start));
      let previousEnd = -Infinity;
      for (const clip of ordered) {
        if (!clip.id || clipIds.has(clip.id)) throw new Error('Identifiant de clip vide ou dupliqué.');
        clipIds.add(clip.id);
        const media = mediaById.get(clip.media_id.toLowerCase());
        if (!media) throw new Error(`Le média associé au clip « ${clip.id} » est absent du projet.`);
        assertClipRange(project, track, clip, media);
        const sourceHasKnownDuration = media.metadata?.duration_seconds !== undefined || media.media_type === 'image';
        if (!sourceHasKnownDuration) {
          if (!previousClips) {
            previousClips = new Map();
            for (const oldTrack of previous.timeline.tracks) {
              for (const oldClip of oldTrack.clips) {
                if (!previousClips.has(oldClip.id)) previousClips.set(oldClip.id, oldClip);
              }
            }
          }
          const oldClip = previousClips.get(clip.id);
          if (oldClip && frameTimeSeconds(clip.source_in) + frameTimeSeconds(clip.duration) * (clip.playback_rate ?? 1)
            > frameTimeSeconds(oldClip.source_in) + frameTimeSeconds(oldClip.duration) * (oldClip.playback_rate ?? 1) + 1e-9) {
            throw new Error(`La durée source de « ${media?.name ?? clip.id} » est inconnue ; l’extension du clip est refusée.`);
          }
          if (!oldClip) throw new Error(`La durée source de « ${media?.name ?? clip.id} » est inconnue ; impossible de valider ce nouveau clip.`);
        }
        const start = frameTimeSeconds(clip.start);
        const duration = frameTimeSeconds(clip.duration);
        const end = start + duration;
        if (start < previousEnd - 1e-9) throw new Error(`Piste occupée : emplacement indisponible sur ${track.name} (chevauchement interdit).`);
        previousEnd = end;
      }
    }
    return { valid: true, error: null };
  } catch (cause) {
    return { valid: false, error: cause instanceof Error ? cause.message : 'La timeline contient des données invalides.' };
  }
};

export const toTimelineRows = (project: ProjectDocument): TimelineRow[] => {
  const mediaById = indexTimelineMedia(project.media);
  return project.timeline.tracks.map((track) => ({
    id: track.id,
    actions: track.clips.map((clip) => {
      const media = mediaById.get(clip.media_id.toLowerCase());
      const start = frameTimeSeconds(clip.start);
      const end = start + frameTimeSeconds(clip.duration);
      const action: TimelineAction = {
        id: clip.id,
        start,
        end,
        effectId: media?.media_type ?? 'missing',
        minStart: 0,
        maxEnd: Number.MAX_SAFE_INTEGER,
        flexible: !track.locked,
        movable: !track.locked,
      };
      return action;
    }),
  }));
};

/** Reconciles the library's mutable row model without allowing it to add, drop or rehome clips. */
export const applyTimelineRows = (project: ProjectDocument, rows: TimelineRow[]): ProjectDocument => {
  if (rows.length !== project.timeline.tracks.length) throw new Error('La bibliothèque a modifié le nombre de pistes de façon inattendue.');
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const expectedTrackIds = new Set(project.timeline.tracks.map((track) => track.id));
  if (rowById.size !== rows.length || rows.some((row) => !expectedTrackIds.has(row.id))) throw new Error('La bibliothèque a modifié les identifiants de piste de façon inattendue.');

  const fps = project.fps;
  projectFrameRate(fps);
  const tracks = project.timeline.tracks.map((track) => {
    const row = rowById.get(track.id);
    if (!row) throw new Error(`Piste « ${track.name} » introuvable après modification.`);
    const actionById = new Map(row.actions.map((action) => [action.id, action]));
    if (actionById.size !== row.actions.length || actionById.size !== track.clips.length) throw new Error('La bibliothèque a ajouté ou supprimé un clip de façon inattendue.');
    const clips = track.clips.map((clip) => {
      const action = actionById.get(clip.id);
      if (!action) throw new Error(`Le clip « ${clip.id} » a disparu de sa piste.`);
      const oldStartSeconds = frameTimeSeconds(clip.start);
      const oldDurationSeconds = frameTimeSeconds(clip.duration);
      if (Math.abs(action.start - oldStartSeconds) < 1e-8 && Math.abs(action.end - (oldStartSeconds + oldDurationSeconds)) < 1e-8) return clip;
      if (track.locked) throw new Error(TRACK_LOCKED);
      return clipForTimelineRange(project, clip, action.start, action.end);
    });
    return { ...track, clips };
  });
  const candidate = { ...project, timeline: { ...project.timeline, tracks } };
  const result = validateTimelineDocument(candidate, project);
  if (!result.valid) throw new Error(result.error ?? 'Modification de timeline invalide.');
  return candidate;
};

const makeTransferCandidate = (project: ProjectDocument, clipId: string, targetTrackId: string | null, requestedSeconds: number, insertTrackIndex?: number): ProjectDocument => {
  const { track: sourceTrack, clip } = findClip(project, clipId);
  assertClipRange(project, sourceTrack, clip);
  const media = mediaForClip(project, clip);
  const requiredKind = media.media_type === 'audio' ? 'audio' : 'video';
  const targetTrack = targetTrackId ? project.timeline.tracks.find((candidate) => candidate.id === targetTrackId) : undefined;
  if (sourceTrack.locked || targetTrack?.locked) throw new Error(TRACK_LOCKED);
  if (targetTrackId && !targetTrack) throw new Error('Piste de destination introuvable.');
  if (targetTrack && targetTrack.kind !== requiredKind) throw new Error(`Le média « ${media.name} » ne peut pas être placé sur une piste ${targetTrack.kind === 'audio' ? 'audio' : 'visuelle'}.`);
  if (!targetTrack && (insertTrackIndex === undefined || !Number.isInteger(insertTrackIndex) || insertTrackIndex < 0 || insertTrackIndex > project.timeline.tracks.length)) {
    throw new Error('Zone de création de piste invalide.');
  }
  const fps = project.fps;
  const startFrame = secondsToFrame(requestedSeconds, fps);
  const durationFrame = frameTimeToProjectFrames(clip.duration, fps);
  if (startFrame < 0 || durationFrame < 1) throw new Error('Position ou durée de clip invalide.');
  const moved: TimelineClip = {
    ...clip,
    start: projectFrameTime(startFrame, fps),
    source_in: clip.source_in,
    duration: clip.duration,
  };
  let tracks = project.timeline.tracks.map((track) => {
    if (targetTrack && track.id === sourceTrack.id && track.id === targetTrack.id) return { ...track, clips: track.clips.map((item) => item.id === clipId ? moved : item) };
    if (track.id === sourceTrack.id) return { ...track, clips: track.clips.filter((item) => item.id !== clipId) };
    if (targetTrack && track.id === targetTrack.id) return { ...track, clips: [...track.clips, moved] };
    return track;
  });
  if (!targetTrack) {
    const sourceIndex = project.timeline.tracks.findIndex((track) => track.id === sourceTrack.id);
    const adjustedIndex = Math.max(0, Math.min(tracks.length, insertTrackIndex! - (sourceIndex < insertTrackIndex! ? 1 : 0)));
    const withTrack = createTimelineTrack({ ...project, timeline: { ...project.timeline, tracks } }, requiredKind, adjustedIndex);
    const newTrack = withTrack.timeline.tracks.find((track) => !tracks.some((existing) => existing.id === track.id));
    if (!newTrack) throw new Error('Impossible de créer la piste de destination.');
    tracks = withTrack.timeline.tracks.map((track) => track.id === newTrack.id ? { ...track, clips: [moved] } : track);
  }
  tracks = normalizeTrackOrderAndNames(tracks);
  const candidate = { ...project, timeline: { ...project.timeline, tracks } };
  const result = validateTimelineDocument(candidate, project);
  if (!result.valid) throw new Error(result.error ?? 'Emplacement indisponible.');
  return candidate;
};

const validateDropIntoNewTrack = (project: ProjectDocument, clipId: string, requestedSeconds: number, insertTrackIndex?: number): TimelineOperationResult => {
  try {
    const { track, clip } = findClip(project, clipId);
    if (track.locked) throw new Error(TRACK_LOCKED);
    assertClipRange(project, track, clip);
    mediaForClip(project, clip);
    if (insertTrackIndex === undefined || !Number.isInteger(insertTrackIndex) || insertTrackIndex < 0 || insertTrackIndex > project.timeline.tracks.length) {
      throw new Error('Zone de création de piste invalide.');
    }
    if (secondsToFrame(requestedSeconds, project.fps) < 0) throw new Error('Position ou cadence de clip invalide.');
    return { valid: true, error: null };
  } catch (cause) {
    return { valid: false, error: cause instanceof Error ? cause.message : 'Emplacement indisponible.' };
  }
};

export const validateTimelineDrop = (project: ProjectDocument, clipId: string, targetTrackId: string | null, requestedSeconds: number, insertTrackIndex?: number): TimelineOperationResult => {
  if (!targetTrackId) return validateDropIntoNewTrack(project, clipId, requestedSeconds, insertTrackIndex);
  try {
    makeTransferCandidate(project, clipId, targetTrackId, requestedSeconds, insertTrackIndex);
    return { valid: true, error: null };
  } catch (cause) {
    return { valid: false, error: cause instanceof Error ? cause.message : 'Emplacement indisponible.' };
  }
};

export const canDropTimelineClip = (project: ProjectDocument, clipId: string, targetTrackId: string | null, requestedSeconds: number, insertTrackIndex?: number): boolean =>
  validateTimelineDrop(project, clipId, targetTrackId, requestedSeconds, insertTrackIndex).valid;

export const dropTimelineClip = (project: ProjectDocument, clipId: string, targetTrackId: string | null, requestedSeconds: number, insertTrackIndex?: number): ProjectDocument => {
  if (!targetTrackId && insertTrackIndex === undefined) return project;
  return makeTransferCandidate(project, clipId, targetTrackId, requestedSeconds, insertTrackIndex);
};

export const canSetTimelineClipRange = (project: ProjectDocument, clipId: string, startSeconds: number, endSeconds: number): TimelineOperationResult => {
  try {
    const { track, clip } = findClip(project, clipId);
    if (track.locked) throw new Error(TRACK_LOCKED);
    const candidateClip = clipForTimelineRange(project, clip, startSeconds, endSeconds);
    const candidate = { ...project, timeline: { ...project.timeline, tracks: project.timeline.tracks.map((candidateTrack) => candidateTrack.id === track.id ? { ...candidateTrack, clips: candidateTrack.clips.map((item) => item.id === clipId ? candidateClip : item) } : candidateTrack) } };
    const result = validateTimelineDocument(candidate, project);
    return result;
  } catch (cause) {
    return { valid: false, error: cause instanceof Error ? cause.message : 'Trim refusé.' };
  }
};

/** Right trims of stills can meet a nearby cut without changing the source offset. */
export const snapTimelineStillEnd = (project: ProjectDocument, clipId: string, start: number, end: number, radius: number, playhead: number): number | null => {
  if (!(radius > 0)) return null;
  const source = project.timeline.tracks.find((track) => track.clips.some((clip) => clip.id === clipId));
  const clip = source?.clips.find((item) => item.id === clipId);
  if (!clip || project.media.find((media) => media.id.toLowerCase() === clip.media_id.toLowerCase())?.media_type !== 'image') return null;
  const originalEnd = frameTimeToProjectFrames(clip.start, project.fps) + frameTimeToProjectFrames(clip.duration, project.fps);
  let closest = radius;
  let target: number | null = null;
  const consider = (position: number) => {
    if (!Number.isFinite(position) || position <= start) return;
    const distance = Math.abs(position - end);
    if (distance > closest || secondsToFrame(position, project.fps) === originalEnd) return;
    closest = distance;
    target = projectFramesToSeconds(secondsToFrame(position, project.fps), project.fps);
  };
  consider(playhead);
  for (const track of project.timeline.tracks) {
    for (const other of track.clips) {
      if (other.id === clipId) continue;
      const edge = frameTimeSeconds(other.start);
      consider(edge);
      consider(edge + frameTimeSeconds(other.duration));
    }
  }
  return target !== null && canSetTimelineClipRange(project, clipId, start, target).valid ? target : null;
};

export function snapTimelineTrim(project: ProjectDocument, clipId: string, dir: 'left' | 'right',
  start: number, end: number, radius: number, playhead: number, guides: readonly TimelineGuide[]) {
  const target = nearestTimelineGuide(guides, dir === 'left' ? start : end, radius, clipId);
  if (target !== null) {
    const range = dir === 'left' ? { start: target, end } : { start, end: target };
    if (canSetTimelineClipRange(project, clipId, range.start, range.end).valid) return range;
  }
  const still = dir === 'right' ? snapTimelineStillEnd(project, clipId, start, end, radius, playhead) : null;
  return still === null ? null : { start, end: still };
}

export const planTimelineDrop = (
  project: ProjectDocument,
  clipId: string,
  hoveredTrackId: string | null,
  hoveredClipId: string | null,
  _pointerRatio: number | null,
  fallbackStartSeconds: number,
  pointerTimeSeconds?: number,
  snapToleranceSeconds = 0.12,
  insertTrackIndex?: number,
  references?: { playhead: number; end: number; guides?: readonly TimelineGuide[] },
): TimelineDropPlan | null => {
  let sourceTrack: TimelineTrack;
  let clip: TimelineClip;
  try { ({ track: sourceTrack, clip } = findClip(project, clipId)); } catch { return null; }
  let media: ProjectDocument['media'][number] | null = null;
  try { media = mediaForClip(project, clip); } catch {
    return { clipId, targetTrackId: sourceTrack.id, targetTrackKind: sourceTrack.kind === 'audio' ? 'audio' : 'video', startSeconds: fallbackStartSeconds, durationSeconds: frameTimeSeconds(clip.duration), valid: false, error: `Le média associé au clip « ${clip.id} » est introuvable.` };
  }
  const requiredKind = media.media_type === 'audio' ? 'audio' : 'video';
  let anchorTrack: TimelineTrack | undefined;
  if (hoveredClipId && hoveredClipId !== clipId) {
    anchorTrack = project.timeline.tracks.find((track) => track.clips.some((candidate) => candidate.id === hoveredClipId));
  } else if (hoveredClipId === clipId) {
    anchorTrack = sourceTrack;
  }
  let targetTrackId: string | null = insertTrackIndex === undefined ? hoveredTrackId ?? sourceTrack.id : null;
  let startSeconds = fallbackStartSeconds;
  let snappedEdge: TimelineDropPlan['snappedEdge'];

  if (anchorTrack && hoveredClipId !== clipId && insertTrackIndex === undefined) {
    const anchorIsIncompatible = anchorTrack.kind !== requiredKind;
    const magnetHasRadius = Number.isFinite(snapToleranceSeconds) && snapToleranceSeconds > 0;
    if (anchorIsIncompatible && magnetHasRadius) {
      // An incompatible clip can guide time snapping while the dragged clip
      // remains on its compatible source row. With the magnet off, the actual
      // pointer row remains the requested destination and will be validated.
      targetTrackId = sourceTrack.id;
    } else if (!hoveredTrackId) {
      targetTrackId = anchorTrack.id;
    }
  }
  if (hoveredTrackId) {
    const hoveredTrack = project.timeline.tracks.find((track) => track.id === hoveredTrackId);
    if (!hoveredTrack) return null;
  }

  // Magnetism uses pointer time (which includes the grab offset) and only a short,
  // deterministic proximity window. It never changes another clip or searches far away.
  if (pointerTimeSeconds !== undefined && Number.isFinite(pointerTimeSeconds) && Number.isFinite(snapToleranceSeconds) && snapToleranceSeconds > 0) {
    const duration = frameTimeSeconds(clip.duration);
    const originalStartFrame = secondsToFrame(frameTimeSeconds(clip.start), project.fps);
    const candidates: { start: number; edge: number; distance: number; snappedEdge: 'start' | 'end' }[] = [];
    const addNearbyEdge = (edge: number, movingEdge: 'start' | 'end', pointer: number) => {
      const start = movingEdge === 'start' ? edge : edge - duration;
      const distance = Math.abs(pointer - edge);
      if (!(distance <= snapToleranceSeconds)) return;
      // A shared cut must not pull an intentional same-track move back home.
      if (targetTrackId === sourceTrack.id && secondsToFrame(start, project.fps) === originalStartFrame) return;
      candidates.push({ start, edge, distance, snappedEdge: movingEdge });
    };
    const addPlacementEdges = (edge: number) => {
      if (!Number.isFinite(edge) || edge < 0) return;
      addNearbyEdge(edge, 'start', fallbackStartSeconds);
      addNearbyEdge(edge, 'end', fallbackStartSeconds + duration);
    };
    for (const track of project.timeline.tracks) {
      for (const anchor of track.clips) {
        if (anchor.id === clipId) continue;
        const start = frameTimeSeconds(anchor.start);
        const end = start + frameTimeSeconds(anchor.duration);
        if (references) {
          addPlacementEdges(start);
          addPlacementEdges(end);
        } else {
          addNearbyEdge(start, 'end', pointerTimeSeconds);
          addNearbyEdge(end, 'start', pointerTimeSeconds);
        }
      }
    }
    if (references) {
      if (references.guides?.length) {
        for (const edge of [fallbackStartSeconds, fallbackStartSeconds + duration]) {
          for (const guide of timelineGuidesBetween(references.guides, edge - snapToleranceSeconds, edge + snapToleranceSeconds)) {
            if (guide.clipId !== clipId) addPlacementEdges(guide.seconds);
          }
        }
      }
      addPlacementEdges(0);
      addPlacementEdges(references.playhead);
      addPlacementEdges(references.end);
    }
    candidates.sort((a, b) => a.distance - b.distance || a.edge - b.edge);

    // Keep the destination row chosen by the pointer. Other tracks provide time
    // anchors only; they must never silently rehome the clip.
    // A dense beat grid can produce dozens of equivalent edges. Test each
    // candidate against the destination only and validate the final edit once.
    const destination = project.timeline.tracks.find((track) => track.id === targetTrackId);
    const nearestValid = candidates.find((candidate) => {
      if (sourceTrack.locked || destination?.locked || (destination && destination.kind !== requiredKind)) return false;
      const start = projectFramesToSeconds(secondsToFrame(candidate.start, project.fps), project.fps);
      if (start < 0) return false;
      return !destination?.clips.some((item) => {
        if (item.id === clipId) return false;
        const placed = frameTimeSeconds(item.start);
        return start < placed + frameTimeSeconds(item.duration) - 1e-9 && start + duration > placed + 1e-9;
      });
    });
    const chosen = nearestValid ?? candidates[0];
    if (chosen) {
      startSeconds = chosen.start;
      if (references && nearestValid) snappedEdge = chosen.snappedEdge;
    }
  }

  let result: TimelineOperationResult;
  try {
    // Do not silently relocate an overlapping free placement to a distant
    // adjacent slot. A nearby valid edge is already resolved by the explicit
    // screen-space magnet above; otherwise collisions remain a clear refusal.
    startSeconds = projectFramesToSeconds(secondsToFrame(startSeconds, project.fps), project.fps);
    result = validateTimelineDrop(project, clipId, targetTrackId, startSeconds, insertTrackIndex);
  } catch (cause) {
    result = { valid: false, error: cause instanceof Error ? cause.message : 'Position temporelle invalide.' };
  }
  // For a blank incompatible row, explain the rejected transfer. An incompatible
  // clip acts as a time-only anchor only while magnetic snapping is enabled.
  if (insertTrackIndex === undefined && !anchorTrack && hoveredTrackId) {
    const hovered = project.timeline.tracks.find((track) => track.id === hoveredTrackId);
    if (hovered && hovered.kind !== requiredKind) result = { valid: false, error: `Déposez ce média sur une piste ${requiredKind === 'audio' ? 'audio' : 'visuelle'} ; une piste incompatible ne peut pas le recevoir.` };
  }
  return {
    clipId,
    targetTrackId,
    targetTrackKind: requiredKind,
    ...(insertTrackIndex === undefined ? {} : { insertTrackIndex }),
    startSeconds,
    durationSeconds: frameTimeSeconds(clip.duration),
    ...(result.valid && snappedEdge ? { snappedEdge } : {}),
    valid: result.valid,
    error: result.error,
  };
};

export const commitTimelineDrop = (project: ProjectDocument, clipId: string, plan: TimelineDropPlan | null): { project: ProjectDocument; error: string | null } => {
  if (!plan || plan.clipId !== clipId) return { project, error: 'Aucune destination de dépôt valide n’a été définie.' };
  try {
    return { project: makeTransferCandidate(project, clipId, plan.targetTrackId, plan.startSeconds, plan.insertTrackIndex), error: null };
  } catch (cause) {
    return { project, error: cause instanceof Error ? cause.message : 'Le dépôt a été refusé.' };
  }
};
