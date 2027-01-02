import { projectFramesToSeconds } from './frameRate.js';
import type { ClipAudioSettings, MediaReference, ProjectDocument, TimelineClip, TimelineTrack, TrackAudioSettings } from './projectApi';

export const MIN_TRACK_GAIN_DB = -60;
export const MAX_TRACK_GAIN_DB = 0;

export const trackAudioSettings = (track: TimelineTrack): Required<TrackAudioSettings> => ({
  muted: track.audio?.muted === true,
  solo: track.audio?.solo === true,
  volume_db: Number.isFinite(track.audio?.volume_db)
    ? Math.min(MAX_TRACK_GAIN_DB, Math.max(MIN_TRACK_GAIN_DB, track.audio!.volume_db!))
    : 0,
});

export const trackAudioIsAudible = (track: TimelineTrack, tracks: TimelineTrack[]): boolean => {
  const settings = trackAudioSettings(track);
  return !settings.muted && (!tracks.some((candidate) => trackAudioSettings(candidate).solo) || settings.solo);
};

export const trackGainLinear = (track: TimelineTrack): number => 10 ** (trackAudioSettings(track).volume_db / 20);

export const clipAudioSettings = (clip: TimelineClip): Required<ClipAudioSettings> => ({
  muted: clip.audio?.muted === true,
  volume_db: Number.isFinite(clip.audio?.volume_db)
    ? Math.min(MAX_TRACK_GAIN_DB, Math.max(MIN_TRACK_GAIN_DB, clip.audio!.volume_db!))
    : 0,
});

export const clipGainLinear = (clip: TimelineClip): number => 10 ** (clipAudioSettings(clip).volume_db / 20);

/** Applies the editor monitor level once to the already-combined track and clip gain. */
export const montageMediaElementVolume = (monitorVolume: number, trackAndClipGain: number): number =>
  Math.min(1, Math.max(0, (Number.isFinite(monitorVolume) ? monitorVolume : 0) * (Number.isFinite(trackAndClipGain) ? trackAndClipGain : 0)));

const frameTimeToSeconds = (time: { value: number; timebase_num: number; timebase_den: number }): number =>
  time.timebase_den > 0 && Number.isFinite(time.value) && Number.isFinite(time.timebase_num)
    ? time.value * time.timebase_num / time.timebase_den
    : Number.NaN;

const clipEndSeconds = (clip: TimelineClip): number => {
  const { start, duration } = clip;
  // Generated cuts share a project timebase. Evaluate adjacent edges in the same order.
  return start.timebase_num === duration.timebase_num && start.timebase_den === duration.timebase_den
    ? frameTimeToSeconds({ ...start, value: start.value + duration.value })
    : frameTimeToSeconds(start) + frameTimeToSeconds(duration);
};

export interface ActiveTimelineMedia {
  clip: TimelineClip;
  track: TimelineTrack;
  trackIndex: number;
  media: MediaReference | null;
  timelineStart: number;
  duration: number;
  sourceSeconds: number;
  audioAudible: boolean;
  audioGain: number;
}

export interface TimelinePlaybackSnapshot {
  duration: number;
  visualLayers: ActiveTimelineMedia[];
  audioSources: ActiveTimelineMedia[];
  upcomingVisuals: ActiveTimelineMedia[];
}

export const clampTimelineTime = (seconds: number, duration: number): number =>
  Number.isFinite(seconds) && Number.isFinite(duration)
    ? Math.min(Math.max(0, seconds), Math.max(0, duration))
    : 0;

/** Selecting a clip seeks only while paused and only when the head is outside that clip. */
export const timelineSelectionSeekTarget = (
  playheadSeconds: number,
  clipStartSeconds: number,
  clipDurationSeconds: number,
  playing: boolean,
): number | null => {
  if (playing || ![playheadSeconds, clipStartSeconds, clipDurationSeconds].every(Number.isFinite)
    || clipStartSeconds < 0 || clipDurationSeconds <= 0) return null;
  return playheadSeconds >= clipStartSeconds && playheadSeconds < clipStartSeconds + clipDurationSeconds
    ? null
    : clipStartSeconds;
};

/** Playback always resumes from the current head; reaching the end never silently rewinds. */
export const timelinePlaybackResumeTime = (playheadSeconds: number, duration: number) =>
  clampTimelineTime(playheadSeconds, duration);

/** Playback may start only after every currently active audio/video element is ready. */
export const areTimelineSourcesReady = (requiredIds: string[], readyIds: string[]): boolean =>
  requiredIds.every((id) => readyIds.includes(id));

/** Derives a monotonic presentation position from one clock and clamps it at project end. */
export const timelineTimeAtClock = (
  baseTime: number,
  startedAtMilliseconds: number,
  nowMilliseconds: number,
  duration: number,
  playbackRate = 1,
): number => clampTimelineTime(
  baseTime + Math.max(0, nowMilliseconds - startedAtMilliseconds) * playbackRate / 1000,
  duration,
);

export function timelineMarkerTarget(project: ProjectDocument, time: number, direction: -1 | 1) {
  const end = timelineDurationSeconds(project);
  let nearest: number | undefined;
  for (const { frame } of project.timeline.markers ?? []) {
    if (!Number.isSafeInteger(frame) || frame < 0) continue;
    const position = projectFramesToSeconds(frame, project.fps);
    if (position > end + 1e-7 || direction * (position - time) <= 1e-7) continue;
    if (nearest === undefined || direction * (position - nearest) < 0) nearest = position;
  }
  return nearest;
}

/** Previous cut restarts the current interval, then steps back when already at its start. */
export const timelineCutTarget = (project: ProjectDocument, time: number, direction: -1 | 1): number => {
  let target = direction < 0 ? 0 : timelineDurationSeconds(project);
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) {
      const start = frameTimeToSeconds(clip.start);
      const end = clipEndSeconds(clip);
      for (const boundary of [start, end]) {
        if (direction < 0 && boundary < time - 1e-7) target = Math.max(target, boundary);
        if (direction > 0 && boundary > time + 1e-7) target = Math.min(target, boundary);
      }
    }
  }
  return target;
};

/** The playback range is the end of the last clip, regardless of track kind. */
export const timelineDurationSeconds = (project: ProjectDocument): number =>
  project.timeline.tracks.reduce((projectEnd, track) =>
    track.clips.reduce((trackEnd, clip) => {
      const start = frameTimeToSeconds(clip.start);
      const duration = frameTimeToSeconds(clip.duration);
      const end = clipEndSeconds(clip);
      return Number.isFinite(start) && Number.isFinite(duration) && duration > 0
        ? Math.max(trackEnd, end)
        : trackEnd;
    }, projectEnd), 0);

/** Prepare immutable clip intervals once for repeated samples from the playback clock. */
export const prepareTimelinePlayback = (project: ProjectDocument) => {
  const mediaById = new Map<string, MediaReference>();
  for (const media of project.media) {
    const id = media.id.toLowerCase();
    if (!mediaById.has(id)) mediaById.set(id, media);
  }
  const duration = timelineDurationSeconds(project);
  type PreparedMedia = ActiveTimelineMedia & { timelineEnd: number };
  const preparedTracks: { kind: 'video' | 'audio'; entries: PreparedMedia[]; nonOverlapping: boolean }[] = [];
  for (const [trackIndex, track] of project.timeline.tracks.entries()) {
    if (track.kind !== 'video' && track.kind !== 'audio') continue;
    const audible = trackAudioIsAudible(track, project.timeline.tracks);
    const gain = trackGainLinear(track);
    const entries: PreparedMedia[] = [];
    for (const clip of track.clips) {
      const media = mediaById.get(clip.media_id.toLowerCase());
      if (!media || media.missing || media.media_type !== track.kind && !(track.kind === 'video' && media.media_type === 'image')) continue;
      const timelineStart = frameTimeToSeconds(clip.start);
      const duration = frameTimeToSeconds(clip.duration);
      if (!Number.isFinite(timelineStart) || !Number.isFinite(duration) || duration <= 0) continue;
      const audioAudible = !clipAudioSettings(clip).muted && audible;
      if (track.kind === 'audio' && !audioAudible) continue;
      entries.push({
        clip, track, trackIndex, media, timelineStart, duration, timelineEnd: clipEndSeconds(clip), audioAudible,
        sourceSeconds: frameTimeToSeconds(clip.source_in),
        audioGain: gain * clipGainLinear(clip),
      });
    }
    const sorted = [...entries].sort((a, b) => a.timelineStart - b.timelineStart);
    const nonOverlapping = sorted.every((entry, index) => {
      const previous = sorted[index - 1];
      return !previous || previous.timelineEnd <= entry.timelineStart;
    });
    preparedTracks.push({ kind: track.kind, entries: nonOverlapping ? sorted : entries, nonOverlapping });
  }
  return (timelineSeconds: number, lookaheadSeconds = 0): TimelinePlaybackSnapshot => {
    const visualLayers: ActiveTimelineMedia[] = [];
    const audioSources: ActiveTimelineMedia[] = [];
    const upcomingVisuals: ActiveTimelineMedia[] = [];
    if (!Number.isFinite(timelineSeconds)) return { duration, visualLayers, audioSources, upcomingVisuals };
    for (const { kind, entries, nonOverlapping } of preparedTracks) {
      const output = kind === 'video' ? visualLayers : audioSources;
      const appendIfActive = (entry: PreparedMedia) => {
        if (timelineSeconds < entry.timelineStart || timelineSeconds >= entry.timelineEnd) return;
        output.push({ ...entry, sourceSeconds: entry.sourceSeconds + (timelineSeconds - entry.timelineStart) * (entry.clip.playback_rate ?? 1) });
      };
      if (!nonOverlapping) {
        // Keep the serialized order for legacy documents with overlaps.
        for (const entry of entries) appendIfActive(entry);
        continue;
      }
      let low = 0;
      let high = entries.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (entries[middle]!.timelineStart <= timelineSeconds) low = middle + 1;
        else high = middle;
      }
      if (low === 0) continue;
      const active = entries[low - 1]!;
      appendIfActive(active);
      if (kind !== 'video' || lookaheadSeconds <= 0 || timelineSeconds >= active.timelineEnd) continue;
      for (let index = low; index < Math.min(entries.length, low + 2); index++) {
        const next = entries[index]!;
        if (next.timelineStart - timelineSeconds > lookaheadSeconds || next.timelineStart !== entries[index - 1]!.timelineEnd) break;
        upcomingVisuals.push(next);
      }
    }
    visualLayers.reverse();
    upcomingVisuals.sort((a, b) => a.timelineStart - b.timelineStart || a.trackIndex - b.trackIndex);
    return { duration, visualLayers, audioSources, upcomingVisuals: upcomingVisuals.slice(0, 2) };
  };
};

export const resolveTimelinePlayback = (project: ProjectDocument, timelineSeconds: number) =>
  prepareTimelinePlayback(project)(timelineSeconds);
