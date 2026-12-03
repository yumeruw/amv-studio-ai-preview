import type { DependencyInstall, SemanticProgress, VisualPackAction } from './projectApi';

export type SettingsInstallKind = 'install' | 'uninstall' | 'install_cuda' | 'uninstall_cuda'
  | 'install_wd' | 'uninstall_wd'
  | 'install_agent_cpu' | 'install_agent_cuda' | 'remove_agent' | VisualPackAction | DependencyInstall;
export interface SettingsInstallTask {
  id: string;
  kind: SettingsInstallKind;
  progress?: SemanticProgress;
  cancelling?: boolean;
}
export type SettingsInstallResult = { kind: SettingsInstallKind } & (
  { state: 'completed' | 'cancelled' } | { state: 'failed'; details: string }
);

let activeTask: SettingsInstallTask | null = null;
let lastResult: SettingsInstallResult | null = null;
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
  lastResult = null;
  notify();
  return true;
};

export const updateSettingsInstallProgress = (id: string, progress: SemanticProgress) => {
  if (activeTask?.id !== id) return;
  activeTask = { ...activeTask, progress };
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
  lastResult = result ?? null;
  notify();
};
