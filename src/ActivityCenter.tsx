import { useMemo, useSyncExternalStore } from 'react';
import { clearNoticeHistory, getAllAnalysisTasks, getNoticeHistory, subscribeAnalysisNotice, subscribeAnalysisTask } from './analysisTaskStatus';
import { getSettingsInstallTask, subscribeSettingsInstallTask } from './settingsInstallTask';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { settingsTaskName, cancelSettingsInstall } from './runSettingsInstall';
import InstallProgress, { installPhase } from './InstallProgress';
import { createLocalizer } from './localization';
import { settingsMessages } from './settingsMessages';
import { ToolDialog } from './EditorTools';

export function ActivityTrigger({ onOpen }: { onOpen: () => void }) {
  const count = useSyncExternalStore(subscribeAnalysisTask, () => getAllAnalysisTasks().length) +
    Number(useSyncExternalStore(subscribeSettingsInstallTask, () => !!getSettingsInstallTask()));
  const title = useInterfaceText()('activityTitle');
  return <button type="button" className="command-search activity-button" aria-label={title} title={title} onClick={onOpen}>
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M3 12h4l3-8 4 16 3-8h4" />
    </svg>{count > 0 && <strong>{count}</strong>}
  </button>;
}

export default function ActivityCenter({ close, settings }: { close: () => void; settings: () => void }) {
  const tasks = useSyncExternalStore(subscribeAnalysisTask, getAllAnalysisTasks);
  const notices = useSyncExternalStore(subscribeAnalysisNotice, getNoticeHistory);
  const install = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask);
  const ui = useInterfaceText();
  const { locale } = useLocale();
  const date = useMemo(() => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }), [locale]);
  return <ToolDialog title={ui('activityTitle')} close={close}>
    <div className="tools-list">
      <h3>{ui('activityRunning')}</h3>
      {!tasks.length && !install && <p>{ui('activityIdle')}</p>}
      {install && <div className="activity-row activity-install">
        <span>{settingsTaskName(install.kind, locale)} · {createLocalizer(locale, settingsMessages).t(installPhase(install))}</span>
        <InstallProgress task={install} label={ui('activityInstall')} />
        {install.kind !== 'import_transnet' && install.kind !== 'remove_agent' && <button type="button"
          disabled={install.cancelling} onClick={() => void cancelSettingsInstall()}>{ui('cancel')}</button>}
        <button type="button" onClick={() => { close(); settings(); }}>{ui('appSettings')}</button>
      </div>}
      {tasks.map(([key, task]) => <div key={key} className="activity-row">
        <span>{task.total ? ui('activityProgress', {
          label: task.label, completed: task.completed ?? 0, total: task.total,
        }) : task.label}</span>
        <progress max={1} value={task.ratio} aria-label={task.label} />
        {task.cancel && <button type="button" onClick={task.cancel}>{ui('cancel')}</button>}
      </div>)}
      <h3>{ui('activityHistory')}</h3>
      {!notices.length && <p>{ui('activityEmpty')}</p>}
      {notices.map(item => <div key={item.id} className={'activity-row ' + item.state}>
        <time>{date.format(item.at)}</time>
        <span>{item.message}{item.details && <details><summary>{ui('viewDetails')}</summary><pre>{item.details}</pre></details>}</span>
      </div>)}
    </div>
    <footer><span>{ui('activityRetention')}</span>
      <button type="button" disabled={!notices.length} onClick={clearNoticeHistory}>{ui('activityClear')}</button>
    </footer>
  </ToolDialog>;
}
