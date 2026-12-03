export type StudioMusicEngine = 'librosa' | 'rust';
const MUSIC_ENGINE_KEY = 'amv.studio.music-engine';

export function readStudioMusicEngine(): StudioMusicEngine {
  try {
    return localStorage.getItem(MUSIC_ENGINE_KEY) === 'rust' ? 'rust' : 'librosa';
  } catch {
    return 'librosa';
  }
}

export function saveStudioMusicEngine(engine: StudioMusicEngine) {
  localStorage.setItem(MUSIC_ENGINE_KEY, engine);
}
