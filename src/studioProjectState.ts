import type { MontagePlan } from './automaticMontage';
import type { MediaReference, ShotEngine } from './projectApi';
import { changedMediaPaths, remapDirection, remapPath, remapPlan, type PathChanges } from './mediaRelink.js';
import { normalizeMediaPath } from './mediaImport.js';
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
  // Restore a local selection only while the saved project's source list still matches.
  selectionBase?: string[];
  song: string;
  sources: string[];
  density: number;
  engine: StudioMusicEngine | 'beat_this';
  engineAutomatic?: boolean;
  intent?: string;
  plan?: MontagePlan;
  planInputs?: { song: string; sources: string[]; density: number; engine: string; fps: number; intent?: string };
  mediaBindings?: Pick<MediaReference, 'id' | 'path'>[];
};

type StudioSnapshot = { plan?: MontagePlan; direction?: StudioDirection };
export type StudioHistory = { undo: StudioSnapshot[]; redo: StudioSnapshot[] };

export function remapStudioHistory(history: StudioHistory, links: PathChanges): StudioHistory {
  const update = ({ plan, direction }: StudioSnapshot) => ({
    plan: remapPlan(plan, links),
    direction: direction && remapDirection(direction, links),
  });
  return { undo: history.undo.map(update), redo: history.redo.map(update) };
}

export function remapStudioSources(sources: string[], links: PathChanges) {
  const next = sources.map(path => remapPath(links, path));
  return next.every((path, index) => path === sources[index]) ? sources : [...new Set(next)];
}

// The draft can outlive an unsaved relink. Match by project media ID when
// reopening, even if the user discarded changes or restored an older file.
function bindStudioMedia(value: StudioProjectState, media: MediaReference[]) {
  const paths = new Set([value.song, ...value.sources]);
  if (value.plan) {
    paths.add(value.plan.music);
    for (const cut of value.plan.cuts) paths.add(cut.source);
  }
  const keys = new Set([...paths].map(normalizeMediaPath));
  const mediaBindings = media.filter(item => keys.has(normalizeMediaPath(item.path))).map(({ id, path }) => ({ id, path }));
  return { ...value, mediaBindings };
}

function draftPathChanges(value: StudioProjectState, media: MediaReference[], links: PathChanges = new Map()) {
  const bindings = value.mediaBindings;
  if (!Array.isArray(bindings) || !bindings.every(item => typeof item?.id === 'string' && typeof item.path === 'string')) return links;
  // A second relink can happen before the Studio is opened again. The IDs
  // also cover edits discarded in the previous session.
  return new Map([...links, ...changedMediaPaths(bindings, media)]);
}

export function remapStudioDraft(value: StudioProjectState, links: PathChanges, media: MediaReference[]): StudioProjectState {
  const song = remapPath(links, value.song);
  const sources = remapStudioSources(value.sources, links);
  const plan = remapPlan(value.plan, links);
  if (song === value.song && sources === value.sources && plan === value.plan) return value;
  return bindStudioMedia({
    ...value, song, sources, plan,
    planInputs: plan && value.planInputs ? { ...value.planInputs, song, sources } : undefined,
  }, media);
}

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
    && plan.cuts.length > 0 && plan.cuts.every((cut) => typeof cut?.source === 'string'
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

export function readStudioProjectState(projectPath: string, fps: number, media?: MediaReference[]): StudioProjectState | undefined {
  const value = read<StudioProjectState>(key('amv.studio-project.v1', projectPath));
  if (!value || typeof value.song !== 'string' || !Array.isArray(value.sources)
    || !value.sources.every((item) => typeof item === 'string')
    || !Number.isFinite(value.density) || value.density < 0 || value.density > 100
    || (value.engine !== 'rust' && value.engine !== 'librosa' && value.engine !== 'beat_this' && value.engine !== 'hybrid')) return undefined;
  const inputs = value.planInputs;
  const intent = typeof value.intent === 'string' ? value.intent.slice(0, 400) : '';
  const validPlan = isPlan(value.plan) && value.plan.fps === fps && inputs?.song === value.song
    && inputs.density === value.density && inputs.engine === value.engine && inputs.fps === fps
    && (inputs.intent ?? '') === intent
    && Array.isArray(inputs.sources) && inputs.sources.length === value.sources.length
    && inputs.sources.every((path, index) => path === value.sources[index]);
  const draft = { ...value, ...(value.intent === undefined ? {} : { intent }), sources: [...new Set(value.sources)], plan: validPlan ? value.plan : undefined };
  if (!media) return draft;
  const links = draftPathChanges(draft, media);
  return links.size ? remapStudioDraft(draft, links, media) : draft;
}

// Called by the editor even when the Studio chunk has never been loaded.
export function remapStoredStudioProject(projectPath: string, fps: number, links: PathChanges, media: MediaReference[]) {
  if (!links.size) return;
  const saved = readStudioProjectState(projectPath, fps);
  if (!saved) return;
  const next = remapStudioDraft(saved, draftPathChanges(saved, media, links), media);
  if (next !== saved) writeStudioProjectState(projectPath, next);
}

export function writeStudioProjectState(projectPath: string, value: StudioProjectState, media?: MediaReference[]) {
  const storageKey = key('amv.studio-project.v1', projectPath);
  try { localStorage.setItem(storageKey, JSON.stringify(media ? bindStudioMedia(value, media) : value)); }
  catch {
    try {
      localStorage.setItem(storageKey, JSON.stringify({
        song: value.song, sources: value.sources, selectionBase: value.selectionBase, density: value.density, engine: value.engine, engineAutomatic: value.engineAutomatic, intent: value.intent,
      } satisfies StudioProjectState));
    } catch { /* The current project is still usable when browser storage is full or disabled. */ }
  }
}
