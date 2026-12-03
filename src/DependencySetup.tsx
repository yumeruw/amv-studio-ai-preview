import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import OperationErrorContent from './OperationErrorContent';
import {
  cancelSemanticJob, errorMessage, invalidateVisualToolsStatus, librosaStatus, mediaDependenciesStatus, runSemanticJob,
  type DependencyInstall, type LibrosaStatus, type MediaDependenciesStatus,
} from './projectApi';
import { createRefreshableQuery } from './refreshableQuery';
import { settingsMessages } from './settingsMessages';
import {
  finishSettingsInstallTask, getSettingsInstallResult, getSettingsInstallTask, markSettingsInstallCancelling,
  startSettingsInstallTask, subscribeSettingsInstallTask, updateSettingsInstallProgress,
  type SettingsInstallResult,
} from './settingsInstallTask';

const mediaQuery = createRefreshableQuery(mediaDependenciesStatus, 60_000);
const musicQuery = createRefreshableQuery(librosaStatus, 60_000);

function useInstallTask() {
  return useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask, getSettingsInstallTask);
}

function useDependencyStatus<T>(kind: DependencyInstall, query: ReturnType<typeof createRefreshableQuery<T>>, enabled: boolean) {
  const task = useInstallTask();
  const installing = task?.kind === kind;
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled || installing) return;
    let active = true;
    void query.read().then((next) => {
      if (active) { setValue(next); setError(undefined); }
    }, (cause) => {
      if (active) setError(errorMessage(cause, ''));
    });
    return () => { active = false; };
  }, [enabled, installing, query, revision]);
  return { value, error, refresh: () => { query.invalidate(); setRevision((current) => current + 1); } };
}

export const useMediaDependencies = () => useDependencyStatus('install_media', mediaQuery, true);
export const useLibrosa = (enabled: boolean) => useDependencyStatus('install_librosa', musicQuery, enabled);
export type MediaDependencyState = ReturnType<typeof useDependencyStatus<MediaDependenciesStatus>>;
type LibrosaState = ReturnType<typeof useDependencyStatus<LibrosaStatus>>;

async function install(kind: DependencyInstall) {
  const id = crypto.randomUUID();
  if (!startSettingsInstallTask(id, kind)) return;
  let outcome: SettingsInstallResult;
  try {
    await runSemanticJob(id, { kind }, undefined, (progress) => updateSettingsInstallProgress(id, progress));
    outcome = { kind, state: 'completed' };
  } catch (cause) {
    outcome = getSettingsInstallTask()?.cancelling
      ? { kind, state: 'cancelled' } : { kind, state: 'failed', details: errorMessage(cause, '') };
  }
  if (kind === 'install_media') {
    mediaQuery.invalidate();
    invalidateVisualToolsStatus();
  } else musicQuery.invalidate();
  finishSettingsInstallTask(id, outcome);
}

function DependencyAction({ kind, label, embedded }: { kind: DependencyInstall; label?: string; embedded?: boolean }) {
  const { locale } = useLocale();
  const { t, bytes } = createLocalizer(locale, settingsMessages);
  const task = useInstallTask();
  const result = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallResult, getSettingsInstallResult);
  const active = task?.kind === kind ? task : null;
  const stage = active?.progress?.stage;
  const progress = t(active?.cancelling ? 'cancelling' : stage === 'download' ? 'packDownloading'
    : stage === 'verify' ? 'checking' : 'packBusy');
  return <>
    {label && !active && <button type="button" disabled={Boolean(task)} onClick={() => void install(kind)}>{label}</button>}
    {!embedded && active && <div className="analysis-controls" role="status">
      {progress} {stage === 'download' && active.progress?.completed ? bytes(active.progress.completed) : null}
      <progress aria-label={progress} value={active.progress?.total
        ? Math.min(1, active.progress.completed / active.progress.total) : undefined} />
      <button type="button" disabled={active.cancelling} onClick={() => {
        void cancelSemanticJob(active.id).then((cancelled) => {
          if (cancelled) markSettingsInstallCancelling(active.id);
        }).catch(() => { /* Keep reporting the active installation. */ });
      }}>{t('cancel')}</button>
    </div>}
    {!embedded && result?.kind === kind && result.state === 'failed' && <div role="alert">
      <OperationErrorContent error={result.details} fallback={t('packError')} />
    </div>}
    {!embedded && result?.kind === kind && result.state === 'cancelled' && <p role="status">{t('packCancelled')}</p>}
  </>;
}

export function MediaDependencyControls({ status, onlyIfNeeded, embedded }: {
  status: MediaDependencyState; onlyIfNeeded?: boolean; embedded?: boolean;
}) {
  const { locale } = useLocale();
  const { t } = createLocalizer(locale, settingsMessages);
  const { value, error, refresh } = status;
  if (onlyIfNeeded && (value?.version || (!value && error === undefined))) return null;
  return <section className={embedded ? 'settings-card' : 'dependency-notice'}>
    {embedded && <h2>{t('mediaTools')}</h2>}
    <div role="status">
      {error !== undefined ? <OperationErrorContent error={error} fallback={t('mediaCheckFailed')} />
        : value?.version ? t('mediaReady', { version: value.version })
          : value ? t('mediaMissing') : t('checking')}
    </div>
    {value && !value.version && <p>{t(value.can_install
      ? value.platform === 'windows' ? 'mediaWindowsInstall' : 'mediaLinuxInstall'
      : 'mediaManualInstall')}</p>}
    {value?.details && <details className="operation-error-details"><summary>{t('details')}</summary><pre>{value.details}</pre></details>}
    <div className="analysis-controls">
      <DependencyAction kind="install_media" embedded={embedded}
        label={value?.can_install && !value.version ? t('installMedia') : undefined} />
      {(value || error !== undefined) && <button type="button" onClick={refresh}>{t('recheckDependencies')}</button>}
    </div>
  </section>;
}

export function LibrosaControls({ status, embedded }: { status: LibrosaState; embedded?: boolean }) {
  const { locale } = useLocale();
  const { t } = createLocalizer(locale, settingsMessages);
  const { value, error, refresh } = status;
  return <div>
    <div role="status">
      {error !== undefined ? <OperationErrorContent error={error} fallback={t('musicCheckFailed')} />
        : !value ? t('checking')
          : value.ready ? t('librosaReady')
            : t(!value.supported ? 'librosaUnsupported' : value.present ? 'librosaBroken' : 'librosaMissing')}
    </div>
    {value?.details && <details className="operation-error-details"><summary>{t('details')}</summary><pre>{value.details}</pre></details>}
    <div className="analysis-controls">
      <DependencyAction kind="install_librosa" embedded={embedded}
        label={value?.supported && !value.ready ? t(value.present ? 'repairLibrosa' : 'installLibrosa') : undefined} />
      {(embedded || error !== undefined) && <button type="button" onClick={refresh}>{t('recheckDependencies')}</button>}
    </div>
  </div>;
}
