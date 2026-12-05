import type { MontagePlan } from './automaticMontage';
import type { ShotEngine } from './projectApi';
import type { StudioMusicEngine } from './studioPreferences';
import type { StudioDirection } from './studioDirection';
import { withoutShotSources, type ShotHardware } from './shotIndexProgress.js';

export type DerushState = {
  sources: string[];
  threshold: number;
  engine?: ShotEngine;
  hardware?: ShotHardware;
  selectedSource: string;
  selectedScene: number;
};

export type StudioProjectState = {
  song: string;
  sources: string[];
  density: number;
  engine: StudioMusicEngine | 'beat_this';
  engineAutomatic?: boolean;
  intent?: string;
  plan?: MontagePlan;
  planInputs?: { song: string; sources: string[]; density: number; engine: string; fps: number; intent?: string };
};

type StudioSnapshot = { plan?: MontagePlan; direction?: StudioDirection };
type StudioHistory = { undo: StudioSnapshot[]; redo: StudioSnapshot[] };

export function recordStudioHistory(history: StudioHistory, current: StudioSnapshot): StudioHistory {
  return { undo: [...history.undo.slice(-29), current], redo: [] };
}

export function stepStudioHistory(history: StudioHistory, step: 'undo' | 'redo', current: StudioSnapshot) {
  const stack = history[step];
  const snapshot = stack[stack.length - 1];
  if (!snapshot) return undefined;
  const other = step === 'undo' ? 'redo' : 'undo';
  return { snapshot, history: { ...history, [step]: stack.slice(0, -1), [other]: [...history[other], current] } };
}

function key(prefix: string, projectPath: string) {
  return `${prefix}:${encodeURIComponent(projectPath.replace(/\\/g, '/'))}`;
}

function read<T>(storageKey: string): T | undefined {
  try {
    const value = localStorage.getItem(storageKey);
    return value ? JSON.parse(value) as T : undefined;
  } catch { return undefined; }
}

function write<T>(storageKey: string, value: T) {
  try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch { /* Preferences are best-effort; the project remains authoritative. */ }
}

function isPlan(value: unknown): value is MontagePlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as MontagePlan;
  return Number.isFinite(plan.fps) && plan.fps > 0 && plan.fps <= 240
    && typeof plan.music === 'string' && Number.isSafeInteger(plan.frames) && plan.frames > 0
    && Number.isSafeInteger(plan.reused) && plan.reused >= 0 && Array.isArray(plan.cuts)
    && plan.cuts.length > 0 && plan.cuts.every((cut) => typeof cut.source === 'string'
      && Number.isSafeInteger(cut.sourceInUs) && cut.sourceInUs >= 0
      && Number.isSafeInteger(cut.startFrame) && cut.startFrame >= 0
      && Number.isSafeInteger(cut.frames) && cut.frames > 0
      && (cut.playbackRate === undefined || cut.playbackRate >= 0.9 && cut.playbackRate <= 1.1)
      && cut.startFrame + cut.frames <= plan.frames);
}

const GLOBAL_DERUSH = 'amv.derush.global.v1';

function parseDerushState(value?: DerushState): DerushState | undefined {
  if (!value || !Array.isArray(value.sources) || !Number.isInteger(value.threshold)
    || value.threshold < 1 || value.threshold > 100 || !Number.isInteger(value.selectedScene)
    || value.selectedScene < 0 || typeof value.selectedSource !== 'string') return undefined;
  if (value.engine !== undefined && !['ffmpeg_scdet', 'amv_tools', 'amv_tools_nvdec', 'amv_tools_hybrid', 'amv_tools_hybrid_nvdec'].includes(value.engine)) {
    delete value.engine;
  }
  return { ...value, sources: [...new Set(value.sources.filter((item) => typeof item === 'string'))] };
}

export function readDerushState(projectPath: string): DerushState | undefined {
  return parseDerushState(read<DerushState>(key('amv.derush.v1', projectPath)));
}

export function readGlobalDerushState(projectPath?: string): DerushState | undefined {
  const global = parseDerushState(read<DerushState>(GLOBAL_DERUSH));
  if (global) return global;
  let state = projectPath ? readDerushState(projectPath) : undefined;
  const sources = new Set(state?.sources);
  try {
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const previousKey = localStorage.key(index);
      if (!previousKey?.startsWith('amv.derush.v1:')) continue;
      const previous = parseDerushState(read<DerushState>(previousKey));
      if (!previous) continue;
      state ??= previous;
      for (const source of previous.sources) {
        if (sources.size >= 4096) break;
        sources.add(source);
      }
    }
  } catch { /* The starting project still provides its own preferences. */ }
  return state && { ...state, sources: [...sources] };
}

export function writeGlobalDerushState(value: DerushState) {
  write(GLOBAL_DERUSH, value);
}

export function removeProjectPathPreferences(projectPath: string) {
  try {
    localStorage.removeItem(key('amv.derush.v1', projectPath));
    localStorage.removeItem(key('amv.studio-project.v1', projectPath));
    localStorage.removeItem(`amv-derush-open-folders:${encodeURIComponent(projectPath)}`);
  } catch { /* Project data is kept separately from these browser preferences. */ }
}

export function writeDerushState(projectPath: string, value: DerushState) {
  write(key('amv.derush.v1', projectPath), value);
}

export function forgetRemovedAnalysisSources(removed: string[]) {
  // Preferences for other projects share the global library. Leave unrelated storage intact.
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const storageKey = localStorage.key(index);
      if (storageKey?.startsWith('amv.derush.v1:')) {
        const state = read<DerushState>(storageKey);
        if (!state || !Array.isArray(state.sources)) continue;
        const sources = withoutShotSources(state.sources.filter((entry) => typeof entry === 'string'), removed);
        const forgetPreview = typeof state.selectedSource === 'string'
          && withoutShotSources([state.selectedSource], removed).length === 0;
        if (sources.length !== state.sources.length || forgetPreview) {
          write(storageKey, { ...state, sources, ...(forgetPreview ? { selectedSource: '', selectedScene: 0 } : {}) });
        }
      } else if (storageKey?.startsWith('amv.studio-project.v1:')) {
        const state = read<StudioProjectState>(storageKey);
        if (!state || !Array.isArray(state.sources)) continue;
        const sources = withoutShotSources(state.sources.filter((entry) => typeof entry === 'string'), removed);
        if (sources.length !== state.sources.length) write(storageKey, { ...state, sources, plan: undefined, planInputs: undefined });
      }
    }
  } catch { /* Storage is a best-effort project preference. */ }
}

export function readStudioProjectState(projectPath: string, fps: number): StudioProjectState | undefined {
  const value = read<StudioProjectState>(key('amv.studio-project.v1', projectPath));
  if (!value || typeof value.song !== 'string' || !Array.isArray(value.sources)
    || !value.sources.every((item) => typeof item === 'string')
    || !Number.isFinite(value.density) || value.density < 0 || value.density > 100
    || (value.engine !== 'rust' && value.engine !== 'librosa' && value.engine !== 'beat_this')) return undefined;
  const inputs = value.planInputs;
  const intent = typeof value.intent === 'string' ? value.intent.slice(0, 400) : '';
  const validPlan = isPlan(value.plan) && value.plan.fps === fps && inputs?.song === value.song
    && inputs.density === value.density && inputs.engine === value.engine && inputs.fps === fps
    && (inputs.intent ?? '') === intent
    && Array.isArray(inputs.sources) && inputs.sources.length === value.sources.length
    && inputs.sources.every((path, index) => path === value.sources[index]);
  return { ...value, ...(value.intent === undefined ? {} : { intent }), sources: [...new Set(value.sources)], plan: validPlan ? value.plan : undefined };
}

export function writeStudioProjectState(projectPath: string, value: StudioProjectState) {
  const storageKey = key('amv.studio-project.v1', projectPath);
  try { localStorage.setItem(storageKey, JSON.stringify(value)); }
  catch {
    try {
      localStorage.setItem(storageKey, JSON.stringify({
        song: value.song, sources: value.sources, density: value.density, engine: value.engine, engineAutomatic: value.engineAutomatic, intent: value.intent,
      } satisfies StudioProjectState));
    } catch { /* The current project is still usable when browser storage is full or disabled. */ }
  }
}
