import { cancelSemanticJob, errorMessage, invalidateVisualToolsStatus, publishVisualToolsStatus, runSemanticJob,
  type SemanticOperation, type WdStatus } from './projectApi';
import { installAgentPack, removeAgentPack, stopAgent } from './localAgentApi';
import { finishSettingsInstallTask, getSettingsInstallTask, markSettingsInstallCancelling,
  startSettingsInstallTask, updateSettingsInstallProgress, type SettingsInstallKind, type SettingsInstallResult } from './settingsInstallTask';

export async function runSettingsInstall(kind: SettingsInstallKind, operation?: SemanticOperation, options?: {
  verifyAgent?: boolean;
  afterInstall?: () => void;
  onWdStatus?: (status: WdStatus) => void;
}): Promise<SettingsInstallResult | undefined> {
  const id = crypto.randomUUID();
  if (!startSettingsInstallTask(id, kind)) return;
  let outcome: SettingsInstallResult;
  invalidateVisualToolsStatus();
  try {
    const progress = (data: Parameters<typeof updateSettingsInstallProgress>[1]) => updateSettingsInstallProgress(id, data);
    if (kind === 'install_agent_cpu' || kind === 'install_agent_cuda') {
      await installAgentPack(id, kind === 'install_agent_cuda' ? 'cuda' : 'cpu', progress, options?.verifyAgent);
    } else if (kind === 'remove_agent') {
      await removeAgentPack();
    } else if (operation) {
      const output = await runSemanticJob(id, operation, undefined, progress);
      if (output.kind === 'cuts') publishVisualToolsStatus(output.status);
      if (output.kind === 'wd') options?.onWdStatus?.(output.status);
    }
    outcome = { kind, state: 'completed' };
  } catch (cause) {
    const details = errorMessage(cause, '');
    outcome = getSettingsInstallTask()?.cancelling || details === 'cancelled'
      ? { kind, state: 'cancelled' } : { kind, state: 'failed', details };
  }
  options?.afterInstall?.();
  finishSettingsInstallTask(id, outcome);
  return outcome;
}

export async function cancelSettingsInstall() {
  const task = getSettingsInstallTask();
  if (!task || task.cancelling) return;
  try {
    if (task.kind === 'install_agent_cpu' || task.kind === 'install_agent_cuda') {
      markSettingsInstallCancelling(task.id);
      await stopAgent(task.id);
    } else if (await cancelSemanticJob(task.id)) {
      markSettingsInstallCancelling(task.id);
    }
  } catch {
    // The active installer still reports its terminal result.
  }
}
