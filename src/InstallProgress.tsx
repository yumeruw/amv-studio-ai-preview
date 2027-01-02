import { useEffect, useMemo, useState } from 'react';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { settingsMessages } from './settingsMessages';
import { getInstallTiming, type SettingsInstallTask } from './settingsInstallTask';

export function installPhase(task: SettingsInstallTask) {
  if (task.cancelling) return 'cancelling';
  if (task.kind === 'import_transnet') return 'packImporting';
  if (task.kind.startsWith('uninstall') || task.kind === 'remove_agent') return 'packRemoving';
  switch (task.progress?.stage) {
    case 'download': return 'packDownloading';
    case 'extract': return 'packExtracting';
    case 'verify': return 'checking';
    case 'runtime': return 'packPreparing';
    case 'python': return 'packPython';
    case 'dependencies': return 'packDependencies';
    case 'test_model': return 'packTest';
    default: return 'packBusy';
  }
}

export default function InstallProgress({ task, label }: { task?: SettingsInstallTask | null; label: string }) {
  const { locale } = useLocale();
  const { t, bytes, duration } = useMemo(() => createLocalizer(locale, settingsMessages), [locale]);
  const progress = task?.progress;
  const total = progress?.total;
  const fraction = progress && total != null && total > 0
    ? Math.max(0, Math.min(1, progress.completed / total)) : undefined;
  const [tick, setTick] = useState(() => performance.now());
  useEffect(() => {
    if (!task?.id) return;
    const timer = window.setInterval(() => setTick(performance.now()), 1000);
    return () => window.clearInterval(timer);
  }, [task?.id]);
  const timing = task && getInstallTiming(task.id);
  const idle = timing ? Math.max(0, tick - (timing.lastSignal ?? timing.started)) / 1000 : 0;
  const unchanged = timing?.lastChange !== undefined ? (tick - timing.lastChange) / 1000 : 0;
  const rate = task?.rateSampledAt !== undefined && tick - task.rateSampledAt < 5000 ? task.bytesPerSecond : undefined;
  const remaining = rate && total != null && progress && total > progress.completed
    ? Math.ceil((total - progress.completed) / rate) : undefined;
  return <>
    <progress aria-label={label} max={1} value={fraction} />
    {task && <small className="install-transfer" aria-live="off">
      {timing && <span className="install-elapsed">{t('packElapsed', { time: duration((tick - timing.started) / 1000) })}</span>}
      {task.cancelFailed && <strong role="alert">{t('packCancelFailed')}</strong>}
      {!task.cancelling && (progress?.stage === 'download' || (progress?.stage === 'verify' && !!total)) && <>
        <span>{total != null && total > 0 ? t('transferSize', { current: bytes(progress.completed), total: bytes(total) }) : bytes(progress.completed)}</span>
        {rate !== undefined && <span>{t('transferSpeed', { speed: bytes(rate) })}</span>}
      </>}
      {!task.cancelling && <span>{progress?.stage === 'download' && unchanged >= 10
        ? t('packTransferPaused', { time: duration(unchanged) })
        : remaining !== undefined ? t(progress?.stage === 'verify' ? 'verifyRemaining' : 'transferRemaining', { time: duration(remaining) })
          : t('packUnknown')}</span>}
      {timing && <span className="install-signal" data-silent={idle >= 10}>
        {idle >= 10 ? t('packSilent', { time: duration(idle) }) : t(timing.lastSignal === undefined ? 'packWaiting' : 'packAlive')}
      </span>}
    </small>}
  </>;
}
