/** Readiness is keyed to the current mounted element/source pair. */
export const markMontageSourceReady = (ready: string[], key: string): string[] =>
  ready.includes(key) ? ready : [...ready, key];

export const markMontageSourceNotReady = (ready: string[], key: string): string[] =>
  ready.filter((item) => item !== key);

export interface PlaybackGateRequest {
  playing: boolean;
  seekRevision: number;
  activePlaybackKey: string;
}

/** Re-arm readiness only for a new play request or an explicit seek, never at clip boundaries. */
export const shouldRearmPlaybackGate = (
  previous: PlaybackGateRequest | null,
  current: PlaybackGateRequest,
): boolean => !current.playing
  || previous === null
  || !previous.playing
  || previous.seekRevision !== current.seekRevision;
