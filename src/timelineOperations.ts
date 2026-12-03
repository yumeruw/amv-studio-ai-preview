
import type { FrameTime, MediaReference, ProjectDocument, TimelineClip, TimelineTrack } from './projectApi';
import { frameTimeToProjectFrames, projectFrameRate, projectFrameTime, projectFramesToSeconds, secondsToProjectFrames } from './frameRate.js';

export const addVideoToTimeline = (
  project: ProjectDocument,
  media: MediaReference,
): ProjectDocument => addMediaAtTime(project, media, 0, true);

export const DEFAULT_IMAGE_DURATION_SECONDS = 5;
export const secondsToFrames = secondsToProjectFrames;
export const durationSecondsToFrames = (seconds: number, fps: number) => {
  const rate = projectFrameRate(fps);
  return Math.floor(seconds * rate.numerator / rate.denominator + 1e-9);
};

export const removeMediaAndClips = (project: ProjectDocument, mediaId: string): ProjectDocument => ({
  ...project,
  media: project.media.filter((media) => media.id.toLowerCase() !== mediaId.toLowerCase()),
  timeline: {
    ...project.timeline,
    tracks: project.timeline.tracks.map((track) => ({
      ...track,
      clips: track.clips.filter((clip) => clip.media_id.toLowerCase() !== mediaId.toLowerCase()),
    })),
  },
});

export const countClipsForMedia = (project: ProjectDocument, mediaId: string): number =>
  project.timeline.tracks.reduce((count, track) => count + track.clips.filter((clip) => clip.media_id.toLowerCase() === mediaId.toLowerCase()).length, 0);

export const removeTimelineClip = (project: ProjectDocument, clipId: string): ProjectDocument => ({
  ...project,
  timeline: {
    ...project.timeline,
    tracks: project.timeline.tracks.map((track) => ({
      ...track,
      clips: track.clips.filter((clip) => clip.id !== clipId),
    })),
  },
});

/** Updates only one clip's audio controls while leaving its media, timing and sibling clips untouched. */
export const updateTimelineClipAudio = (
  project: ProjectDocument,
  clipId: string,
  patch: { muted?: boolean; volume_db?: number },
): ProjectDocument => {
  const matches = project.timeline.tracks.flatMap((track) => track.clips.filter((clip) => clip.id === clipId));
  if (matches.length !== 1) throw new Error(matches.length ? 'Identifiant de clip ambigu.' : 'Clip introuvable dans la timeline.');
  const target = matches[0]!;
  if (patch.volume_db !== undefined && (!Number.isFinite(patch.volume_db) || patch.volume_db < -60 || patch.volume_db > 0)) {
    throw new Error('Le volume du clip doit être compris entre −60 et 0 dB.');
  }
  const current = {
    muted: target.audio?.muted === true,
    volume_db: Number.isFinite(target.audio?.volume_db) ? target.audio!.volume_db! : 0,
  };
  const next = { ...current, ...patch };
  if (next.muted === current.muted && next.volume_db === current.volume_db) return project;
  const audio = !next.muted && next.volume_db === 0 ? undefined : next;
  return {
    ...project,
    timeline: {
      ...project.timeline,
      tracks: project.timeline.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => {
          if (clip.id !== clipId) return clip;
          const { audio: _previousAudio, ...withoutAudio } = clip;
          return audio ? { ...withoutAudio, audio: { ...audio } } : withoutAudio;
        }),
      })),
    },
  };
};

export const removeTimelineClips = (project: ProjectDocument, clipIds: string[]): ProjectDocument => {
  const ids = new Set(clipIds);
  if (!ids.size || ids.size !== clipIds.length) return project;
  return {
    ...project,
    timeline: {
      ...project.timeline,
      tracks: project.timeline.tracks.map((track) => ({
        ...track,
        clips: track.clips.filter((clip) => !ids.has(clip.id)),
      })),
    },
  };
};

export interface TimelineClipCopy {
  sourceTrackId: string;
  clip: TimelineClip;
  offsetFrames: number;
}

const findTimelineClip = (project: ProjectDocument, clipId: string) => {
  const matches = project.timeline.tracks.flatMap((track) => track.clips
    .filter((clip) => clip.id === clipId).map((clip) => ({ track, clip })));
  if (matches.length !== 1) throw new Error(matches.length ? 'Identifiant de clip ambigu.' : 'Clip introuvable dans la timeline.');
  const match = matches[0];
  if (!match) throw new Error('Clip introuvable dans la timeline.');
  return match;
};

const clipFrameRange = (clip: TimelineClip, fps: number) => {
  const start = frameTimeToProjectFrames(clip.start, fps);
  const duration = frameTimeToProjectFrames(clip.duration, fps);
  const sourceIn = frameTimeToSeconds(clip.source_in);
  if (![start, duration, sourceIn].every(Number.isFinite) || start < 0 || duration < 1 || sourceIn < 0) {
    throw new Error('Les temps du clip sont invalides.');
  }
  return { start, duration, end: start + duration, sourceIn };
};

/** Replaces source content within one slot, including its original timing and audio settings. */
export const replaceTimelineClipContent = (
  project: ProjectDocument, clipId: string, mediaId: string, sourceIn: FrameTime, availableUntil: number, playbackRate = 1,
): ProjectDocument => {
  const { track, clip } = findTimelineClip(project, clipId);
  const media = project.media.find((item) => item.id === mediaId);
  if (track.kind !== 'video' || !media || media.missing || media.media_type !== 'video') {
    throw new Error('Le plan de remplacement doit être une vidéo disponible dans le projet.');
  }
  const start = frameTimeToSeconds(sourceIn);
  const end = start + frameTimeToSeconds(clip.duration) * playbackRate;
  if (!(playbackRate >= 0.9 && playbackRate <= 1.1) || !Number.isFinite(start) || start < 0 || !Number.isFinite(end) || !Number.isFinite(availableUntil) || end > availableUntil + 1e-7
    || (media.metadata?.duration_seconds !== undefined && end > media.metadata.duration_seconds + 1e-7)) {
    throw new Error('Le plan de remplacement est trop court pour cet emplacement.');
  }
  const { playback_rate: _oldRate, ...slot } = clip;
  const replacement = { ...slot, media_id: mediaId, source_in: sourceIn,
    ...(playbackRate === 1 ? {} : { playback_rate: playbackRate }) };
  return { ...project, timeline: { ...project.timeline, tracks: project.timeline.tracks.map((entry) => entry === track
    ? { ...track, clips: track.clips.map((item) => item === clip ? replacement : item) }
    : entry) } };
};

/** Atomically exchanges source content while each timeline slot keeps its id, start and duration. */
export const swapTimelineClipContents = (
  project: ProjectDocument,
  firstClipId: string,
  secondClipId: string,
): ProjectDocument => {
  if (!firstClipId || !secondClipId || firstClipId === secondClipId) throw new Error('Sélectionnez deux clips distincts à échanger.');
  const first = findTimelineClip(project, firstClipId);
  const second = findTimelineClip(project, secondClipId);
  if (first.track.kind !== 'video' || second.track.kind !== 'video') throw new Error('Seuls les clips visuels peuvent être échangés comme des plans.');
  const firstMedia = project.media.find((item) => item.id.toLowerCase() === first.clip.media_id.toLowerCase());
  const secondMedia = project.media.find((item) => item.id.toLowerCase() === second.clip.media_id.toLowerCase());
  if (!firstMedia || !secondMedia) throw new Error('Un média associé aux clips est absent du projet.');
  if (!['video', 'image'].includes(firstMedia.media_type) || !['video', 'image'].includes(secondMedia.media_type)) {
    throw new Error('Les deux clips doivent contenir des médias visuels.');
  }

  const firstRange = clipFrameRange(first.clip, project.fps);
  const secondRange = clipFrameRange(second.clip, project.fps);
  const checkIncomingSource = (media: MediaReference, sourceIn: number, destinationFrames: number, donorFrames: number, rate = 1) => {
    if (media.media_type === 'image') return;
    const sourceDuration = media.metadata?.duration_seconds;
    if (sourceDuration !== undefined && (!Number.isFinite(sourceDuration) || sourceDuration < 0)) {
      throw new Error(`La durée source de « ${media.name} » est invalide.`);
    }
    const destinationDuration = projectFramesToSeconds(destinationFrames, project.fps) * rate;
    const available = sourceDuration !== undefined ? sourceDuration - sourceIn : projectFramesToSeconds(donorFrames, project.fps) * rate;
    if (available + 1e-7 < destinationDuration) {
      throw new Error(`La source « ${media.name} » n’a pas assez de durée pour l’emplacement cible.`);
    }
  };
  checkIncomingSource(secondMedia, secondRange.sourceIn, firstRange.duration, secondRange.duration, second.clip.playback_rate);
  checkIncomingSource(firstMedia, firstRange.sourceIn, secondRange.duration, firstRange.duration, first.clip.playback_rate);

  return {
    ...project,
    timeline: {
      ...project.timeline,
      tracks: project.timeline.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => {
          const donor = clip.id === firstClipId ? second.clip : clip.id === secondClipId ? first.clip : undefined;
          if (donor) {
            const { playback_rate: _rate, ...slot } = clip;
            return { ...slot, media_id: donor.media_id, source_in: donor.source_in,
              ...(donor.playback_rate === undefined ? {} : { playback_rate: donor.playback_rate }) };
          }
          return clip;
        }),
      })),
    },
  };
};

/** Captures selected clips and their relative frame offsets for copy/paste. */
export const copyTimelineClips = (project: ProjectDocument, clipIds: string[]): TimelineClipCopy[] => {
  const ids = [...new Set(clipIds)];
  if (!ids.length || ids.length !== clipIds.length) throw new Error('La sélection à copier est vide ou contient des doublons.');
  const sources = ids.map((id) => ({ ...findTimelineClip(project, id), range: clipFrameRange(findTimelineClip(project, id).clip, project.fps) }));
  const origin = Math.min(...sources.map(({ range }) => range.start));
  return sources.map(({ track, clip, range }) => ({
    sourceTrackId: track.id,
    clip: { ...clip, ...(clip.audio ? { audio: { ...clip.audio } } : {}) },
    offsetFrames: range.start - origin,
  }));
};

/** Pastes copied clips as one atomic edit, preserving track choice, trims and group spacing. */
export const pasteTimelineClips = (
  project: ProjectDocument,
  copies: TimelineClipCopy[],
  requestedStartSeconds: number,
  newIds: string[] = copies.map(() => crypto.randomUUID()),
  targetTrackId?: string,
): { project: ProjectDocument; clipIds: string[] } => {
  if (!copies.length || copies.length !== newIds.length) throw new Error('Les données à coller sont invalides.');
  let origin: number;
  try {
    origin = secondsToFrames(requestedStartSeconds, project.fps);
  } catch {
    throw new Error('La position de collage ou la cadence est invalide.');
  }
  if (requestedStartSeconds < 0) {
    throw new Error('La position de collage est invalide.');
  }
  const existingIds = new Set(project.timeline.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  if (new Set(newIds).size !== newIds.length || newIds.some((id) => !id || existingIds.has(id))) throw new Error('Un identifiant de clip collé est invalide ou déjà utilisé.');
  if (targetTrackId && new Set(copies.map((copy) => copy.sourceTrackId)).size !== 1) {
    throw new Error('Le collage sur une piste précise est réservé aux clips copiés depuis une même piste.');
  }
  const planned: Array<{ trackId: string; clip: TimelineClip; range: { start: number; duration: number; end: number; sourceIn: number } }> = [];
  copies.forEach((copy, index) => {
    const track = project.timeline.tracks.find((item) => item.id === (targetTrackId ?? copy.sourceTrackId));
    if (!track) throw new Error('La piste source d’un clip copié n’existe plus.');
    const media = project.media.find((item) => item.id.toLowerCase() === copy.clip.media_id.toLowerCase());
    if (!media || (track.kind === 'audio' ? media.media_type !== 'audio' : media.media_type === 'audio')) throw new Error('Un média copié est absent ou incompatible avec sa piste.');
    const sourceRange = clipFrameRange(copy.clip, project.fps);
    if (media.media_type !== 'image' && media.metadata?.duration_seconds !== undefined
      && (!Number.isFinite(media.metadata.duration_seconds)
        || sourceRange.sourceIn + projectFramesToSeconds(sourceRange.duration, project.fps) > media.metadata.duration_seconds + 1e-7)) {
      throw new Error(`La durée disponible de « ${media.name} » ne couvre pas le clip copié.`);
    }
    const start = origin + copy.offsetFrames;
    if (!Number.isSafeInteger(copy.offsetFrames) || copy.offsetFrames < 0 || !Number.isSafeInteger(start)) throw new Error('Le décalage d’un clip copié est invalide.');
    const range = { ...sourceRange, start, end: start + sourceRange.duration };
    const nextClip: TimelineClip = {
      ...copy.clip,
      id: newIds[index]!,
      start: projectFrameTime(start, project.fps),
      source_in: { ...copy.clip.source_in },
      duration: { ...copy.clip.duration },
      ...(copy.clip.audio ? { audio: { ...copy.clip.audio } } : {}),
    };
    const existing = track.clips.map((clip) => ({ clip, range: clipFrameRange(clip, project.fps) }));
    if ([...existing, ...planned.filter((item) => item.trackId === track.id).map((item) => ({ clip: item.clip, range: item.range }))]
      .some(({ range: other }) => range.start < other.end && range.end > other.start)) {
      throw new Error(`La piste « ${track.name} » est occupée à la position de collage.`);
    }
    planned.push({ trackId: track.id, clip: nextClip, range });
  });
  const tracks = project.timeline.tracks.map((track) => ({
    ...track,
    clips: [...track.clips, ...planned.filter((item) => item.trackId === track.id).map((item) => item.clip)]
      .sort((a, b) => frameTimeToSeconds(a.start) - frameTimeToSeconds(b.start)),
  }));
  return { project: { ...project, timeline: { ...project.timeline, tracks } }, clipIds: [...newIds] };
};

/** Whether a copied group can be mapped to one existing compatible track. */
export const canPasteTimelineClipsOnTrack = (
  project: ProjectDocument,
  copies: TimelineClipCopy[],
  targetTrackId: string,
): boolean => {
  if (!copies.length || new Set(copies.map((copy) => copy.sourceTrackId)).size !== 1) return false;
  const target = project.timeline.tracks.find((track) => track.id === targetTrackId);
  if (!target) return false;
  return copies.every((copy) => {
    const source = project.timeline.tracks.find((track) => track.id === copy.sourceTrackId);
    const media = project.media.find((item) => item.id.toLowerCase() === copy.clip.media_id.toLowerCase());
    if (!source || !media) return false;
    const isAudio = media.media_type === 'audio';
    return (source.kind === 'audio') === isAudio && (target.kind === 'audio') === isAudio;
  });
};

export const duplicateTimelineClips = (
  project: ProjectDocument,
  clipIds: string[],
  newIds?: string[],
): { project: ProjectDocument; clipIds: string[] } => {
  const copies = copyTimelineClips(project, clipIds);
  const furthestEnd = Math.max(...copies.map(({ clip }) => {
    const range = clipFrameRange(clip, project.fps);
    return range.end;
  }));
  return pasteTimelineClips(project, copies, projectFramesToSeconds(furthestEnd, project.fps), newIds);
};

export const normalizeTrackOrderAndNames = (tracks: TimelineTrack[]): TimelineTrack[] => {
  let videoNumber = 0;
  let audioNumber = 0;
  return tracks.map((track) => {
    if (track.kind === 'video') return { ...track, name: `V${++videoNumber}` };
    if (track.kind === 'audio') return { ...track, name: `A${++audioNumber}` };
    return track;
  });
};

/** The serialized track array is the canonical mixed visual/audio order. */
export const timelineTracksForDisplay = (tracks: TimelineTrack[]): TimelineTrack[] => normalizeTrackOrderAndNames(tracks);

export const timelineTrackDisplayName = (track: TimelineTrack, tracks: TimelineTrack[]): string => {
  if (track.kind !== 'video' && track.kind !== 'audio') return track.name;
  const prefix = track.kind === 'video' ? 'V' : 'A';
  const sameKindTracks = tracks.filter((candidate) => candidate.kind === track.kind);
  const index = sameKindTracks.findIndex((candidate) => candidate.id === track.id);
  if (index < 0) return `${prefix}1`;
  return `${prefix}${index + 1}`;
};

const insertTimelineTrack = (
  project: ProjectDocument,
  kind: 'video' | 'audio',
  clips: TimelineClip[] = [],
  insertionIndex?: number,
): ProjectDocument => {
  const track: TimelineTrack = { id: crypto.randomUUID(), name: '', kind, clips };
  const index = insertionIndex ?? (kind === 'video' ? 0 : project.timeline.tracks.length);
  if (!Number.isInteger(index) || index < 0 || index > project.timeline.tracks.length) throw new Error('Position d’insertion de piste invalide.');
  const tracks = [...project.timeline.tracks];
  tracks.splice(index, 0, track);
  return {
    ...project,
    timeline: { ...project.timeline, tracks: normalizeTrackOrderAndNames(tracks) },
  };
};

export const createTimelineTrack = (project: ProjectDocument, kind: 'video' | 'audio', insertionIndex?: number): ProjectDocument =>
  insertTimelineTrack(project, kind, [], insertionIndex);

export const reorderTimelineTracks = (project: ProjectDocument, orderedTrackIds: string[]): ProjectDocument => {
  const existingIds = project.timeline.tracks.map((track) => track.id);
  if (orderedTrackIds.length !== existingIds.length
    || new Set(orderedTrackIds).size !== existingIds.length
    || orderedTrackIds.some((id) => !existingIds.includes(id))) {
    throw new Error('Le nouvel ordre doit contenir chaque piste exactement une fois.');
  }
  const byId = new Map(project.timeline.tracks.map((track) => [track.id, track]));
  const tracks = orderedTrackIds.map((id) => byId.get(id)!);
  return { ...project, timeline: { ...project.timeline, tracks: normalizeTrackOrderAndNames(tracks) } };
};

export interface TimelineTrackRemovalPlan {
  trackId: string;
  trackName: string;
  trackKind: 'video' | 'audio';
  clipCount: number;
}

export const planTimelineTrackRemoval = (
  project: ProjectDocument,
  trackId: string,
): TimelineTrackRemovalPlan => {
  const track = project.timeline.tracks.find((candidate) => candidate.id === trackId);
  if (!track) throw new Error('Piste introuvable dans la timeline.');
  if (track.kind !== 'video' && track.kind !== 'audio') {
    throw new Error('Seules les pistes vidéo et audio peuvent être supprimées.');
  }
  return {
    trackId: track.id,
    trackName: track.name,
    trackKind: track.kind === 'audio' ? 'audio' : 'video',
    clipCount: track.clips.length,
  };
};

export const removeTimelineTrack = (
  project: ProjectDocument,
  trackId: string,
  confirmedWithClips = false,
): ProjectDocument => {
  const plan = planTimelineTrackRemoval(project, trackId);
  if (plan.clipCount > 0 && !confirmedWithClips) {
    throw new Error(`Confirmation requise : cette piste contient ${plan.clipCount} clip(s).`);
  }
  const tracks = normalizeTrackOrderAndNames(
    project.timeline.tracks.filter((track) => track.id !== trackId),
  );
  return { ...project, timeline: { ...project.timeline, tracks } };
};

export const planMediaInsertion = (
  project: ProjectDocument,
  media: MediaReference,
  requestedStartSeconds: number,
  appendOnConflict = false,
  targetTrackKind?: 'video' | 'audio',
  targetTrackId?: string,
  insertTrackIndex?: number,
  sourceRange?: { start: FrameTime; end: FrameTime },
) => {
  if (media.missing) throw new Error('Ce média est manquant.');
  const trackKind: 'audio' | 'video' = media.media_type === 'audio' ? 'audio' : 'video';
  if (targetTrackKind && trackKind !== targetTrackKind) throw new Error('Ce média ne peut pas être déposé sur cette piste.');
  const mediaDuration = media.media_type === 'image'
    ? DEFAULT_IMAGE_DURATION_SECONDS
    : media.metadata?.duration_seconds;
  if (!Number.isFinite(mediaDuration) || mediaDuration === undefined || mediaDuration <= 0) throw new Error('La durée réelle de ce média est indisponible.');
  let duration = mediaDuration;
  if (sourceRange) {
    rationalTime(sourceRange.start);
    rationalTime(sourceRange.end);
    const start = frameTimeToSeconds(sourceRange.start);
    const end = frameTimeToSeconds(sourceRange.end);
    if (media.media_type !== 'video' || start < 0 || end <= start || end > mediaDuration + 1e-7) {
      throw new Error('Les limites du plan ne correspondent pas à la vidéo.');
    }
    duration = end - start;
  }
  if (!Number.isFinite(requestedStartSeconds) || requestedStartSeconds < 0) throw new Error('La position de dépôt est invalide.');
  const fps = project.fps;
  try {
    projectFrameRate(fps);
  } catch {
    throw new Error('La fréquence d’images du projet est invalide.');
  }

  if (insertTrackIndex !== undefined && (!Number.isInteger(insertTrackIndex) || insertTrackIndex < 0 || insertTrackIndex > project.timeline.tracks.length)) {
    throw new Error('Position d’insertion de piste invalide.');
  }
  const track = insertTrackIndex !== undefined ? undefined : targetTrackId === undefined
    ? project.timeline.tracks.find((candidate) => candidate.kind === trackKind)
    : project.timeline.tracks.find((candidate) => candidate.id === targetTrackId);
  if (targetTrackId !== undefined && track?.kind !== trackKind) throw new Error('Piste incompatible ou introuvable.');
  const clips = track?.clips ?? [];
  let startFrame = secondsToFrames(requestedStartSeconds, fps);
  const rate = projectFrameRate(fps);
  const durationFrames = media.media_type === 'image'
    ? Math.max(1, Math.ceil(duration * rate.numerator / rate.denominator))
    : durationSecondsToFrames(duration, fps);
  if (durationFrames < 1) throw new Error('La durée de ce média est inférieure à une frame du projet.');
  const overlaps = (start: number) => clips.some((clip) => {
    const range = clipFrameRange(clip, fps);
    return start < range.end && start + durationFrames > range.start;
  });
  if (overlaps(startFrame)) {
    if (!appendOnConflict) throw new Error('Cet emplacement chevauche un clip existant. Choisissez un espace libre.');
    startFrame = clips.reduce((end, clip) => Math.max(end, clipFrameRange(clip, fps).end), 0);
  }
  return { track, trackKind, startFrame, durationFrames, fps };
};

export const addMediaAtTime = (
  project: ProjectDocument,
  media: MediaReference,
  requestedStartSeconds: number,
  appendOnConflict = false,
  targetTrackKind?: 'video' | 'audio',
  targetTrackId?: string,
  insertTrackIndex?: number,
  sourceRange?: { start: FrameTime; end: FrameTime },
): ProjectDocument => {
  const { track, trackKind, startFrame, durationFrames, fps } = planMediaInsertion(project, media, requestedStartSeconds, appendOnConflict, targetTrackKind, targetTrackId, insertTrackIndex, sourceRange);
  const clip: TimelineClip = {
    id: crypto.randomUUID(),
    media_id: media.id,
    start: projectFrameTime(startFrame, fps),
    source_in: sourceRange?.start ?? projectFrameTime(0, fps),
    duration: projectFrameTime(durationFrames, fps),
  };
  if (!track) return insertTimelineTrack(project, trackKind, [clip], insertTrackIndex);
  const tracks: TimelineTrack[] = project.timeline.tracks.map((candidate) =>
    candidate === track ? { ...candidate, clips: [...candidate.clips, clip] } : candidate,
  );
  return { ...project, timeline: { ...project.timeline, tracks } };
};

export const frameTimeToSeconds = (value: { value: number; timebase_num: number; timebase_den: number }) =>
  value.value * value.timebase_num / value.timebase_den;

export function appendGeneratedMontage(
  project: ProjectDocument, startFrame: number, music: MediaReference, frames: number,
  cuts: { media: MediaReference; sourceInUs: number; startFrame: number; frames: number; locked?: boolean; playbackRate?: number }[],
): ProjectDocument {
  const fps = project.fps;
  const makeClip = (media: MediaReference, offset: number, length: number, sourceInUs: number, rate = 1): TimelineClip => {
    const duration = media.metadata?.duration_seconds;
    if (!Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(sourceInUs)
      || sourceInUs < 0 || media.missing || !Number.isFinite(duration)
      || !(rate >= 0.9 && rate <= 1.1) || projectFramesToSeconds(length, fps) * rate + sourceInUs / 1e6 > duration! + 1e-7
      || !project.media.some((entry) => entry.id === media.id)) {
      throw new Error('La durée ou la référence d’un média ne correspond plus à l’analyse.');
    }
    return {
      id: crypto.randomUUID(), media_id: media.id,
      start: projectFrameTime(startFrame + offset, fps), duration: projectFrameTime(length, fps),
      source_in: { value: sourceInUs, timebase_num: 1, timebase_den: 1_000_000 },
      ...(rate === 1 ? {} : { playback_rate: rate }),
    };
  };
  let cursor = 0;
  const video = cuts.map((cut) => {
    if (cut.media.media_type !== 'video' || cut.startFrame !== cursor) throw new Error('Proposition vidéo invalide.');
    cursor += cut.frames;
    return { ...makeClip(cut.media, cut.startFrame, cut.frames, cut.sourceInUs, cut.playbackRate), audio: { muted: true, volume_db: 0 },
      ...(cut.locked ? { locked_for_agent: true } : {}) };
  });
  if (cursor !== frames || music.media_type !== 'audio') throw new Error('La musique et les plans ne couvrent pas la même durée.');
  const next = insertTimelineTrack(project, 'video', video);
  const soundtrack = insertTimelineTrack(next, 'audio', [makeClip(music, 0, frames, 0)]);
  if (!project.timeline.tracks.some((track) => track.audio?.solo)) return soundtrack;
  const track = soundtrack.timeline.tracks.find((entry) => entry.kind === 'audio'
    && !project.timeline.tracks.some((previous) => previous.id === entry.id))!;
  return { ...soundtrack, timeline: { ...soundtrack.timeline, tracks: soundtrack.timeline.tracks.map((entry) =>
    entry === track ? { ...entry, audio: { solo: true, muted: false, volume_db: 0 } } : entry) } };
}

interface RationalTime { numerator: bigint; denominator: bigint }

const gcd = (left: bigint, right: bigint): bigint => {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a || 1n;
};

const rationalTime = (time: FrameTime): RationalTime => {
  if (!Number.isSafeInteger(time.value) || !Number.isSafeInteger(time.timebase_num)
    || !Number.isSafeInteger(time.timebase_den) || time.timebase_num <= 0 || time.timebase_den <= 0) {
    throw new Error('Base temporelle du clip invalide.');
  }
  const numerator = BigInt(time.value) * BigInt(time.timebase_num);
  const denominator = BigInt(time.timebase_den);
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
};

const addRational = (left: RationalTime, right: RationalTime): RationalTime => {
  const numerator = left.numerator * right.denominator + right.numerator * left.denominator;
  const denominator = left.denominator * right.denominator;
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
};

const subtractRational = (left: RationalTime, right: RationalTime): RationalTime => {
  const numerator = left.numerator * right.denominator - right.numerator * left.denominator;
  const denominator = left.denominator * right.denominator;
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
};

const compareRational = (left: RationalTime, right: RationalTime) => {
  const difference = left.numerator * right.denominator - right.numerator * left.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

const frameTimeFromRational = ({ numerator, denominator }: RationalTime): FrameTime => {
  if (numerator < 0n || numerator > BigInt(Number.MAX_SAFE_INTEGER) || denominator <= 0n
    || denominator > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('La découpe dépasse la précision temporelle prise en charge.');
  }
  return { value: Number(numerator), timebase_num: 1, timebase_den: Number(denominator) };
};

const projectFrameTimeRational = (frames: number, fps: number): RationalTime => {
  const rate = projectFrameRate(fps);
  const numerator = BigInt(frames) * BigInt(rate.denominator);
  const denominator = BigInt(rate.numerator);
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
};

export interface TimelineClipSplitPlan {
  trackId: string;
  clipId: string;
  cutFrame: number;
  leftDuration: FrameTime;
  rightStart: FrameTime;
  rightSourceIn: FrameTime;
  rightDuration: FrameTime;
}

/** Converts a rendered pointer position to the same project-frame grid used by split plans. */
export const timelineCutFrameAtPointer = (
  clientX: number,
  editAreaLeft: number,
  scrollLeft: number,
  startLeft: number,
  pixelsPerSecond: number,
  fps: number,
) => {
  if (![clientX, editAreaLeft, scrollLeft, startLeft, pixelsPerSecond].every(Number.isFinite)
    || pixelsPerSecond <= 0) {
    throw new Error('Coordonnées de découpe invalides.');
  }
  const seconds = Math.max(0, (clientX - editAreaLeft + scrollLeft - startLeft) / pixelsPerSecond);
  const frame = secondsToFrames(seconds, fps);
  if (!Number.isSafeInteger(frame)) throw new Error('Position de découpe trop éloignée.');
  return frame;
};

/** Plans a non-destructive cut on the project's frame grid without changing the document. */
export const planTimelineClipSplit = (
  project: ProjectDocument,
  clipId: string,
  requestedSeconds: number,
): TimelineClipSplitPlan => {
  projectFrameRate(project.fps);
  if (!Number.isFinite(requestedSeconds) || requestedSeconds < 0) throw new Error('Position de découpe invalide.');
  const matches = project.timeline.tracks.flatMap((track) => track.clips
    .filter((clip) => clip.id === clipId).map((clip) => ({ track, clip })));
  if (matches.length !== 1) throw new Error(matches.length ? 'Identifiant de clip ambigu.' : 'Clip introuvable dans la timeline.');
  const match = matches[0];
  if (!match) throw new Error('Clip introuvable dans la timeline.');
  const { track, clip } = match;
  const media = project.media.find((item) => item.id.toLowerCase() === clip.media_id.toLowerCase());
  if (!media) throw new Error('Le média associé au clip est absent du projet.');

  const cutFrame = secondsToFrames(requestedSeconds, project.fps);
  if (!Number.isSafeInteger(cutFrame)) throw new Error('Position de découpe trop éloignée.');
  const start = rationalTime(clip.start);
  const duration = rationalTime(clip.duration);
  const sourceIn = rationalTime(clip.source_in);
  const cut = projectFrameTimeRational(cutFrame, project.fps);
  const end = addRational(start, duration);
  const leftDuration = subtractRational(cut, start);
  const rightDuration = subtractRational(end, cut);
  const oneFrame = projectFrameTimeRational(1, project.fps);
  if (compareRational(leftDuration, oneFrame) < 0 || compareRational(rightDuration, oneFrame) < 0) {
    throw new Error('La découpe doit se trouver à au moins une image de chaque bord du clip.');
  }
  if (media.media_type !== 'image' && media.metadata?.duration_seconds !== undefined) {
    const sourceEndSeconds = frameTimeToSeconds(clip.source_in) + frameTimeToSeconds(clip.duration) * (clip.playback_rate ?? 1);
    if (!Number.isFinite(media.metadata.duration_seconds) || sourceEndSeconds > media.metadata.duration_seconds + 1e-7) {
      throw new Error('Le clip dépasse la durée disponible du média source.');
    }
  }

  return {
    trackId: track.id,
    clipId,
    cutFrame,
    leftDuration: frameTimeFromRational(leftDuration),
    rightStart: frameTimeFromRational(cut),
    rightSourceIn: media.media_type === 'image'
      ? clip.source_in
      : clip.playback_rate === undefined || clip.playback_rate === 1
        ? frameTimeFromRational(addRational(sourceIn, leftDuration))
        : { value: Math.floor((frameTimeToSeconds(clip.source_in)
          + frameTimeToSeconds(frameTimeFromRational(leftDuration)) * clip.playback_rate) * 1e6 + 1e-7), timebase_num: 1, timebase_den: 1_000_000 },
    rightDuration: frameTimeFromRational(rightDuration),
  };
};

/** Applies a planned cut; the left keeps its id and the right receives a new stable id. */
export const splitTimelineClip = (
  project: ProjectDocument,
  plan: TimelineClipSplitPlan,
  rightClipId = crypto.randomUUID(),
): ProjectDocument => {
  const matches = project.timeline.tracks.flatMap((track) => track.clips.filter((clip) => clip.id === plan.clipId));
  if (matches.length !== 1) throw new Error('Le clip à découper n’existe plus.');
  if (!rightClipId || project.timeline.tracks.some((track) => track.clips.some((clip) => clip.id === rightClipId))) {
    throw new Error('Identifiant du nouveau clip invalide ou déjà utilisé.');
  }
  const original = matches[0];
  if (!original) throw new Error('Le clip à découper n’existe plus.');
  const freshPlan = planTimelineClipSplit(project, plan.clipId, projectFramesToSeconds(plan.cutFrame, project.fps));
  if (freshPlan.trackId !== plan.trackId || freshPlan.cutFrame !== plan.cutFrame
    || JSON.stringify(freshPlan.leftDuration) !== JSON.stringify(plan.leftDuration)
    || JSON.stringify(freshPlan.rightStart) !== JSON.stringify(plan.rightStart)
    || JSON.stringify(freshPlan.rightSourceIn) !== JSON.stringify(plan.rightSourceIn)
    || JSON.stringify(freshPlan.rightDuration) !== JSON.stringify(plan.rightDuration)) {
    throw new Error('Le clip a changé depuis le calcul de la découpe. Réessayez.');
  }
  const leftClip: TimelineClip = {
    ...original,
    ...(original.audio ? { audio: { ...original.audio } } : {}),
    duration: plan.leftDuration,
  };
  const rightClip: TimelineClip = {
    ...original,
    ...(original.audio ? { audio: { ...original.audio } } : {}),
    id: rightClipId,
    start: plan.rightStart,
    source_in: plan.rightSourceIn,
    duration: plan.rightDuration,
  };
  let replaced = false;
  const tracks = project.timeline.tracks.map((track) => {
    if (track.id !== plan.trackId) return track;
    const clips: TimelineClip[] = [];
    for (const clip of track.clips) {
      if (clip.id === plan.clipId) {
        if (replaced) throw new Error('Identifiant de clip ambigu.');
        replaced = true;
        clips.push(leftClip, rightClip);
      } else clips.push(clip);
    }
    return replaced ? { ...track, clips } : track;
  });
  if (!replaced) throw new Error('La piste du clip à découper n’existe plus.');
  return { ...project, timeline: { ...project.timeline, tracks } };
};

export const resolveVisualAtTime = (project: ProjectDocument, timelineSeconds: number) => {
  const track = project.timeline.tracks.find((item) => item.kind === 'video');
  if (!track || timelineSeconds < 0 || !Number.isFinite(timelineSeconds)) return null;
  const clip = track.clips.find((item) => {
    const start = frameTimeToSeconds(item.start);
    return timelineSeconds >= start && timelineSeconds < start + frameTimeToSeconds(item.duration);
  });
  if (!clip) return null;
  const media = project.media.find((item) => item.id.toLowerCase() === clip.media_id.toLowerCase());
  if (!media || media.missing) return { clip, media: null, sourceSeconds: null };
  return { clip, media, sourceSeconds: frameTimeToSeconds(clip.source_in) + (timelineSeconds - frameTimeToSeconds(clip.start)) * (clip.playback_rate ?? 1) };
};
