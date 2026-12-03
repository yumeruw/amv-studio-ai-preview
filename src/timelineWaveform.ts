export interface WaveformSourceCrop {
  sourceX: number;
  sourceWidth: number;
}

/** Maps a timeline clip's source-time interval to the cached full-source waveform. */
export const waveformSourceCrop = (
  sourceInSeconds: number,
  clipDurationSeconds: number,
  mediaDurationSeconds: number,
  waveformWidth: number,
): WaveformSourceCrop | null => {
  if (![sourceInSeconds, clipDurationSeconds, mediaDurationSeconds, waveformWidth].every(Number.isFinite)
    || sourceInSeconds < 0 || clipDurationSeconds <= 0 || mediaDurationSeconds <= 0 || waveformWidth <= 0) {
    return null;
  }
  const sourceStart = Math.min(sourceInSeconds, mediaDurationSeconds);
  const sourceEnd = Math.min(sourceStart + clipDurationSeconds, mediaDurationSeconds);
  if (sourceEnd <= sourceStart) return null;
  const pixelsPerSecond = waveformWidth / mediaDurationSeconds;
  return {
    sourceX: sourceStart * pixelsPerSecond,
    sourceWidth: (sourceEnd - sourceStart) * pixelsPerSecond,
  };
};
