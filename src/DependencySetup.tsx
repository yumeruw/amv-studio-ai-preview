import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import OperationErrorContent from './OperationErrorContent';
import {
  errorMessage, librosaStatus, mediaDependenciesStatus,
  type DependencyInstall, type LibrosaStatus, type MediaDependenciesStatus,
} from './projectApi';
import { createRefreshableQuery } from './refreshableQuery';
import { settingsMessages } from './settingsMessages';
import { getSettingsInstallResult, getSettingsInstallTask, subscribeSettingsInstallTask } from './settingsInstallTask';
import { cancelSettingsInstall, runSettingsInstall } from './runSettingsInstall';
import InstallProgress, { installPhase } from './InstallProgress';

const mediaQuery = createRefreshableQuery(mediaDependenciesStatus, 60_000);
const musicQuery = createRefreshableQuery(() => librosaStatus(true), 60_000);
const musicInventory = createRefreshableQuery(() => librosaStatus(false), 1000);
let musicInstallation = 0;
export const readMediaStatus = mediaQuery.read;
export async function readMusicStatus(verify = false): Promise<LibrosaStatus> {
  const installation = musicInstallation;
  const diagnostic = verify ? musicQuery.read(true) : musicQuery.pending();
  const cached = diagnostic ? undefined : musicQuery.peek();
  if (cached) return cached;
  // Prefer a completed check over a late directory listing. If the install
  // changed, rejoin the new readers without requesting a second Python run.
  try {
    const value = await (diagnostic ?? musicInventory.read());
    if (installation !== musicInstallation) return readMusicStatus();
    return musicQuery.peek() ?? value;
  } catch (error) {
    if (installation !== musicInstallation) return readMusicStatus();
    const checked = musicQuery.peek();
    if (checked) return checked;
    throw error;
  }
}

function invalidateMusicStatus() {
  musicInstallation++;
  musicQuery.invalidate();
  musicInventory.invalidate();
}

function useInstallTask() {
  return useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask, getSettingsInstallTask);
}

function useDependencyStatus<T>(kind: DependencyInstall, read: (force?: boolean) => Promise<T>, enabled: boolean) {
  const task = useInstallTask();
  const installing = task?.kind === kind;
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [checking, setChecking] = useState(false);
  const requested = useRef(false);
  useEffect(() => {
    if (!enabled || installing) {
      requested.current = false;
      setChecking(false);
      return;
    }
    let active = true;
    const force = requested.current;
    requested.current = false;
    setChecking(force || Boolean(kind === 'install_librosa' ? musicQuery.pending() : mediaQuery.pending()));
    void read(force).then((next) => {
      if (active) { setValue(next); setError(undefined); setChecking(false); }
    }, (cause) => {
      if (active) { setValue(undefined); setError(errorMessage(cause, '')); setChecking(false); }
    });
    return () => { active = false; };
  }, [enabled, installing, kind, read, revision]);
  return { value, error, checking, reload: () => setRevision((current) => current + 1), refresh: () => {
    requested.current = true;
    setChecking(true);
    setRevision((current) => current + 1);
  } };
}

export const useMediaDependencies = (enabled = true) => useDependencyStatus('install_media', readMediaStatus, enabled);
export function useLibrosa(enabled: boolean) {
  const status = useDependencyStatus('install_librosa', readMusicStatus, enabled);
  const latest = useRef(status.value);
  latest.current = status.value;
  const unavailable = () => {
    const installing = () => getSettingsInstallTask()?.kind === 'install_librosa';
    if (installing()) return;
    // Keep an explicit diagnostic attached to its readers. The analysis
    // reports its own failure separately; a retry must not start Python twice.
    if (musicQuery.pending()) return status.reload();
    const detected = musicQuery.peek() ?? musicInventory.peek() ?? (musicInventory.pending() ? undefined : latest.current);
    musicQuery.invalidate();
    const publishFailure = (value: LibrosaStatus) => {
      musicQuery.publish({ ...value, ready: false, verified: value.present, details: null });
      status.reload();
    };
    if (detected) return publishFailure(detected);
    // At startup the worker may fail before the presence check completes.
    // Join it and keep any newer installation or manual diagnosis authoritative.
    void musicInventory.read().then((value) => {
      if (musicInventory.peek() === value && !musicQuery.pending() && !musicQuery.peek() && !installing()) {
        publishFailure(value);
      }
    }, () => { /* The active inventory reader already reports its own error. */ });
  };
  return { ...status, unavailable };
}
export type MediaDependencyState = Omit<ReturnType<typeof useDependencyStatus<MediaDependenciesStatus>>, 'reload'>;
type LibrosaState = ReturnType<typeof useDependencyStatus<LibrosaStatus>>;

export function invalidateDependencyStatus(kind: string) {
  if (kind === 'install_media') mediaQuery.invalidate();
  if (kind === 'install_librosa') invalidateMusicStatus();
}

function DependencyAction({ kind, label, embedded }: { kind: DependencyInstall; label?: string; embedded?: boolean }) {
  const { locale } = useLocale();
  const { t } = createLocalizer(locale, settingsMessages);
  const task = useInstallTask();
  const result = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallResult, getSettingsInstallResult);
  const active = task?.kind === kind ? task : null;
  const progress = t(active ? installPhase(active) : 'packBusy');
  return <>
    {label && !active && <button type="button" disabled={Boolean(task)} onClick={() => void runSettingsInstall(kind, { kind }, { afterInstall: () => invalidateDependencyStatus(kind) })}>{label}</button>}
    {!embedded && active && <div className="analysis-controls" role="status">
      {progress}
      <InstallProgress task={active} label={progress} />
      <button type="button" disabled={active.cancelling} onClick={() => void cancelSettingsInstall()}>{t('cancel')}</button>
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
      {(value || error !== undefined) && <button type="button" disabled={status.checking} onClick={refresh}>{t(status.checking ? 'checking' : 'recheckDependencies')}</button>}
    </div>
  </section>;
}

export function LibrosaControls({ status, embedded }: { status: LibrosaState; embedded?: boolean }) {
  const { locale } = useLocale();
  const { t } = createLocalizer(locale, settingsMessages);
  const { value, error, refresh } = status;
  const detected = value?.present && value.verified === false;
  return <div>
    <div role="status">
      {status.checking ? t('checking') : error !== undefined ? <OperationErrorContent error={error} fallback={t('musicCheckFailed')} />
        : !value ? t('checking')
          : detected ? t('librosaDetected')
          : value.ready ? t('librosaReady')
            : t(!value.supported ? 'librosaUnsupported' : value.present ? 'librosaBroken' : 'librosaMissing')}
    </div>
    {value?.details && <details className="operation-error-details"><summary>{t('details')}</summary><pre>{value.details}</pre></details>}
    <div className="analysis-controls">
      <DependencyAction kind="install_librosa" embedded={embedded}
        label={value?.supported && !value.ready && !detected && !status.checking ? t(value.present ? 'repairLibrosa' : 'installLibrosa') : undefined} />
      {(embedded || error !== undefined || detected) && <button type="button" disabled={status.checking} onClick={refresh}>{t(detected ? 'check' : 'recheckDependencies')}</button>}
    </div>
  </div>;
}
