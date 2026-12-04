import type { DependencyInstall, SemanticProgress, VisualPackAction } from './projectApi';

export type SettingsInstallKind = 'install' | 'uninstall' | 'install_cuda' | 'uninstall_cuda'
  | 'install_wd' | 'uninstall_wd'
  | 'install_agent_cpu' | 'install_agent_cuda' | 'remove_agent' | VisualPackAction | DependencyInstall;
export interface SettingsInstallTask {
  id: string;
  kind: SettingsInstallKind;
  progress?: SemanticProgress;
  bytesPerSecond?: number;
  rateSampledAt?: number;
  cancelling?: boolean;
}
export type SettingsInstallResult = { kind: SettingsInstallKind } & (
  { state: 'completed' | 'cancelled' } | { state: 'failed'; details: string }
);

let activeTask: SettingsInstallTask | null = null;
let lastResult: SettingsInstallResult | null = null;
let downloadSample: { completed: number; time: number } | undefined;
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
  downloadSample = undefined;
  lastResult = null;
  notify();
  return true;
};

export const updateSettingsInstallProgress = (id: string, progress: SemanticProgress, time = performance.now()) => {
  if (activeTask?.id !== id) return;
  let bytesPerSecond = activeTask.bytesPerSecond;
  let rateSampledAt = activeTask.rateSampledAt;
  if (progress.stage !== 'download') {
    downloadSample = undefined;
    bytesPerSecond = undefined;
    rateSampledAt = undefined;
  } else if (!downloadSample || activeTask.progress?.total !== progress.total || progress.completed < downloadSample.completed) {
    downloadSample = { completed: progress.completed, time };
    bytesPerSecond = undefined;
    rateSampledAt = undefined;
  } else if (time - downloadSample.time >= 1000 && progress.completed > downloadSample.completed) {
    const observed = 1000 * (progress.completed - downloadSample.completed) / (time - downloadSample.time);
    bytesPerSecond = bytesPerSecond === undefined ? observed : 0.65 * bytesPerSecond + 0.35 * observed;
    rateSampledAt = time;
    downloadSample = { completed: progress.completed, time };
  }
  const { bytesPerSecond: _previousRate, rateSampledAt: _previousTime, ...task } = activeTask;
  activeTask = bytesPerSecond === undefined ? { ...task, progress } : { ...task, progress, bytesPerSecond, rateSampledAt };
  notify();
};

export const markSettingsInstallCancelling = (id: string) => {
  if (activeTask?.id !== id || activeTask.cancelling) return;
  activeTask = { ...activeTask, cancelling: true };
  notify();
};

export const finishSettingsInstallTask = (id: string, result?: SettingsInstallResult) => {
  if (activeTask?.id !== id) return;
  activeTask = null;
  downloadSample = undefined;
  lastResult = result ?? null;
  notify();
};
