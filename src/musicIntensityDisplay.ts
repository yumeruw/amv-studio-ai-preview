export type MusicIntensityEngine = 'rust' | 'beat_this' | 'librosa';

/** Converts engine output to a display level without changing analysis data. */
export function musicIntensityDisplayLevel(value: number, engine: MusicIntensityEngine): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (engine === 'librosa') return Math.min(1, value);

  // Rust and Beat This! retain linear RMS amplitude. Display it on a -60..0 dBFS scale.
  const dbfs = 20 * Math.log10(Math.min(1, value));
  return Math.max(0, Math.min(1, (dbfs + 60) / 60));
}
