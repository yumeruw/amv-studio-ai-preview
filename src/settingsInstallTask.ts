import type { BeatThisAction, DependencyInstall, SemanticProgress, VisualPackAction } from './projectApi';

export type SettingsInstallKind = 'install' | 'uninstall' | 'install_cuda' | 'uninstall_cuda'
  | 'install_wd' | 'uninstall_wd' | BeatThisAction
  | 'install_agent_cpu' | 'install_agent_cuda' | 'remove_agent' | VisualPackAction | DependencyInstall;
export interface SettingsInstallTask {
  id: string;
  kind: SettingsInstallKind;
  progress?: SemanticProgress;
  bytesPerSecond?: number;
  rateSampledAt?: number;
  cancelling?: boolean;
  cancelFailed?: boolean;
}
export type SettingsInstallResult = { kind: SettingsInstallKind } & (
  { state: 'completed' | 'cancelled' } | { state: 'failed'; details: string }
);

let activeTask: SettingsInstallTask | null = null;
let identity: Pick<SettingsInstallTask, 'id' | 'kind'> | null = null;
export const getInstallIdentity = () => identity;
let timing: { started: number; lastSignal?: number; lastChange?: number } | undefined;
export const getInstallTiming = (id: string) => activeTask?.id === id ? timing : undefined;
let lastResult: SettingsInstallResult | null = null;
let byteSample: { completed: number; time: number } | undefined;
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

export const getSettingsInstallTask = () => activeTask;
export const getSettingsInstallResult = () => lastResult;
export const subscribeSettingsInstallTask = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const startSettingsInstallTask = (id: string, kind: SettingsInstallKind) => {
  if (activeTask) return false;
  activeTask = { id, kind };
  identity = activeTask;
  timing = { started: performance.now() };
  byteSample = undefined;
  lastResult = null;
  notify();
  return true;
};

export const updateSettingsInstallProgress = (id: string, progress: SemanticProgress, time = performance.now()) => {
  if (activeTask?.id !== id) return;
  if (timing) timing.lastSignal = time;
  // Keep the last actual stage, byte count and speed sample. InstallProgress
  // reads liveness on its own clock without redrawing the entire settings page.
  if (progress.stage === 'heartbeat') return;
  if (progress.stage === activeTask.progress?.stage && progress.completed === activeTask.progress.completed
    && progress.total === activeTask.progress.total && progress.device === activeTask.progress.device) return;
  if (timing) timing.lastChange = time;
  let bytesPerSecond = activeTask.bytesPerSecond;
  let rateSampledAt = activeTask.rateSampledAt;
  if (progress.stage !== 'download' && !(progress.stage === 'verify' && (progress.total ?? 0) > 0)) {
    byteSample = undefined;
    bytesPerSecond = undefined;
    rateSampledAt = undefined;
  } else if (!byteSample || activeTask.progress?.stage !== progress.stage || activeTask.progress.total !== progress.total
    || progress.completed < activeTask.progress.completed || time - byteSample.time > 10000) {
    byteSample = { completed: progress.completed, time };
    bytesPerSecond = undefined;
    rateSampledAt = undefined;
  } else if (time - byteSample.time >= 1000 && progress.completed > byteSample.completed) {
    const observed = 1000 * (progress.completed - byteSample.completed) / (time - byteSample.time);
    bytesPerSecond = bytesPerSecond === undefined ? observed : 0.65 * bytesPerSecond + 0.35 * observed;
    rateSampledAt = time;
    byteSample = { completed: progress.completed, time };
  }
  const { bytesPerSecond: _previousRate, rateSampledAt: _previousTime, ...task } = activeTask;
  activeTask = bytesPerSecond === undefined ? { ...task, progress } : { ...task, progress, bytesPerSecond, rateSampledAt };
  notify();
};

export const markSettingsInstallCancelling = (id: string) => {
  if (activeTask?.id !== id || activeTask.cancelling) return;
  activeTask = { ...activeTask, cancelling: true, cancelFailed: false };
  notify();
};

export const markSettingsCancelFailed = (id: string) => {
  if (activeTask?.id !== id) return;
  activeTask = { ...activeTask, cancelling: false, cancelFailed: true };
  notify();
};

export const finishSettingsInstallTask = (id: string, result?: SettingsInstallResult) => {
  if (activeTask?.id !== id) return;
  activeTask = null;
  identity = null;
  timing = undefined;
  byteSample = undefined;
  lastResult = result ?? null;
  notify();
};
