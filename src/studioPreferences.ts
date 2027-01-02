import type { MusicAnalysis } from './projectApi';

export type StudioMusicEngine = 'librosa' | 'rust' | 'beat_this' | 'hybrid';

// Keep the two native caches independent. The energy scale, waveform and
// section boundaries belong to Librosa, the pulse belongs to Beat This!.
export function combineMusicAnalysis(structure: MusicAnalysis, rhythm: MusicAnalysis): MusicAnalysis {
  if (structure.rhythm_engine !== 'librosa' || rhythm.rhythm_engine !== 'beat_this'
    || Math.abs(structure.duration_seconds - rhythm.duration_seconds) > 0.1
    || rhythm.beats_seconds.length < 2) throw new Error('incompatibleRhythm');
  return { ...structure, bpm: rhythm.bpm, beats_seconds: rhythm.beats_seconds,
    downbeats_seconds: rhythm.downbeats_seconds, rhythm_engine: 'beat_this', energy_engine: 'librosa',
    structure_bpm: structure.bpm };
}
const MUSIC_ENGINE_KEY = 'amv.studio.music-engine';

export function readStudioMusicEngine(): StudioMusicEngine {
  try {
    const stored = localStorage.getItem(MUSIC_ENGINE_KEY);
    return stored === 'rust' || stored === 'beat_this' || stored === 'hybrid' ? stored : 'librosa';
  } catch {
    return 'librosa';
  }
}

export function saveStudioMusicEngine(engine: StudioMusicEngine) {
  localStorage.setItem(MUSIC_ENGINE_KEY, engine);
}

export function defaultMusicEngine(preferred: StudioMusicEngine, librosaReady: boolean | undefined): StudioMusicEngine {
  return preferred === 'librosa' && librosaReady === false ? 'rust' : preferred;
}
