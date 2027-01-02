import { recordNotice } from './analysisTaskStatus';
import { createLocalizer, type Locale } from './localization';
import { settingsMessages } from './settingsMessages';
import { cancelSemanticJob, errorMessage, invalidateVisualToolsStatus, publishVisualToolsStatus, runSemanticJob,
  type SemanticOperation, type WdStatus } from './projectApi';
import { installAgentPack, removeAgentPack, stopAgent } from './localAgentApi';
import { finishSettingsInstallTask, getSettingsInstallTask, markSettingsInstallCancelling, markSettingsCancelFailed,
  startSettingsInstallTask, updateSettingsInstallProgress, type SettingsInstallKind, type SettingsInstallResult } from './settingsInstallTask';

export function settingsTaskName(kind: SettingsInstallKind, locale: Locale) {
  const { t } = createLocalizer(locale, settingsMessages);
  const names: Record<SettingsInstallKind, string> = {
    install: 'SigLIP 2', uninstall: 'SigLIP 2', install_cuda: 'CUDA', uninstall_cuda: 'CUDA',
    install_wd: 'WD Tagger', uninstall_wd: 'WD Tagger',
    install_agent_cpu: t('packAgentName') + ' · CPU', install_agent_cuda: t('packAgentName') + ' · CUDA',
    remove_agent: t('packAgentName'), install_visual: t('packVisualName'),
    install_cuts_cpu: 'PyTorch · CPU', install_cuts_cuda: 'PyTorch · CUDA',
    install_transnet: 'TransNetV2', import_transnet: 'TransNetV2', uninstall_transnet: 'TransNetV2',
    install_librosa: 'Librosa', install_media: 'FFmpeg',
    install_beat_this: 'Beat This!', uninstall_beat_this: 'Beat This!',
  };
  return t('packChange', { name: names[kind] });
}

export async function runSettingsInstall(kind: SettingsInstallKind, operation?: SemanticOperation, options?: {
  verifyAgent?: boolean;
  afterInstall?: () => void;
  onWdStatus?: (status: WdStatus) => void;
}): Promise<SettingsInstallResult | undefined> {
  const id = crypto.randomUUID();
  if (!startSettingsInstallTask(id, kind)) return;
  let outcome: SettingsInstallResult;
  const changesVisualTools = operation && ['install_media', 'install_librosa', 'install_visual', 'install_cuts_cpu',
    'install_cuts_cuda', 'install_transnet', 'import_transnet', 'uninstall_transnet',
    'install_cuda', 'uninstall_cuda', 'install', 'uninstall'].includes(operation.kind);
  if (changesVisualTools) invalidateVisualToolsStatus();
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
    outcome = details === 'cancelled' || details === 'Tâche d’analyse ou d’installation annulée.'
      || (getSettingsInstallTask()?.cancelling && /annul|cancel/i.test(details))
      ? { kind, state: 'cancelled' } : { kind, state: 'failed', details };
  }
  try {
    options?.afterInstall?.();
  } finally {
    finishSettingsInstallTask(id, outcome);
    const locale = typeof document !== 'undefined' && document.documentElement.lang === 'en' ? 'en' : 'fr';
    const { t } = createLocalizer(locale, settingsMessages);
    const status = t(outcome.state === 'failed' ? 'packError' : outcome.state === 'cancelled' ? 'packCancelled' : 'packDone');
    recordNotice({ state: outcome.state === 'failed' ? 'error' : outcome.state,
      message: settingsTaskName(kind, locale) + ' · ' + status,
      details: outcome.state === 'failed' ? outcome.details : undefined });
  }
  return outcome;
}

export async function cancelSettingsInstall() {
  const task = getSettingsInstallTask();
  if (!task || task.cancelling) return;
  markSettingsInstallCancelling(task.id);
  try {
    if (task.kind === 'install_agent_cpu' || task.kind === 'install_agent_cuda') {
      await stopAgent(task.id);
    } else if (!await cancelSemanticJob(task.id)) {
      // The first click may arrive before the native command registered its job.
      await new Promise(resolve => setTimeout(resolve, 150));
      if (getSettingsInstallTask()?.id === task.id && !await cancelSemanticJob(task.id)) {
        markSettingsCancelFailed(task.id);
      }
    }
  } catch {
    markSettingsCancelFailed(task.id);
  }
}
