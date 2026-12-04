import { useEffect, useState } from 'react';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { settingsMessages } from './settingsMessages';
import type { SettingsInstallTask } from './settingsInstallTask';

export default function InstallProgress({ task, label }: { task?: SettingsInstallTask | null; label: string }) {
  const { locale } = useLocale();
  const { t, bytes, duration } = createLocalizer(locale, settingsMessages);
  const progress = task?.progress;
  const total = progress?.total;
  const fraction = progress && total != null && total > 0
    ? Math.max(0, Math.min(1, progress.completed / total)) : undefined;
  const sampledAt = task?.rateSampledAt;
  const [expiredSample, setExpiredSample] = useState<number>();
  useEffect(() => {
    if (sampledAt === undefined) return;
    const timer = window.setTimeout(() => setExpiredSample(sampledAt), Math.max(0, sampledAt + 5000 - performance.now()));
    return () => window.clearTimeout(timer);
  }, [sampledAt]);
  const rate = sampledAt !== expiredSample ? task?.bytesPerSecond : undefined;
  const remaining = rate && total != null && progress && total > progress.completed
    ? Math.ceil((total - progress.completed) / rate) : undefined;
  return <>
    <progress aria-label={label} max={1} value={fraction} />
    {!task?.cancelling && progress?.stage === 'download' && progress.completed > 0 && <small className="install-transfer">
      <span>{total != null && total > 0 ? t('transferSize', { current: bytes(progress.completed), total: bytes(total) }) : bytes(progress.completed)}</span>
      {rate !== undefined && <span>{t('transferSpeed', { speed: bytes(rate) })}</span>}
      {remaining !== undefined && <span>{t('transferRemaining', { time: duration(remaining) })}</span>}
    </small>}
  </>;
}
