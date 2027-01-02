import { useSyncExternalStore } from 'react';
import type { AnalysisMode } from './AnalysisWorkspace';
import { useInterfaceText } from './LocaleProvider';
import { dismissAnalysisNotice, getAnalysisNotice, getAllAnalysisTasks, subscribeAnalysisNotice, subscribeAnalysisTask } from './analysisTaskStatus';
import './AnalysisWorkspace.css';

export function AnalysisTaskIndicator({ onNavigate, studioOpen, shotsOpen }: {
  onNavigate?: (mode: AnalysisMode | null) => void; studioOpen?: boolean; shotsOpen?: boolean;
}) {
  const ui = useInterfaceText();
  const tasks = useSyncExternalStore(subscribeAnalysisTask, getAllAnalysisTasks, getAllAnalysisTasks);
  // The library has its own pinned controls. Independent semantic jobs still need this bar.
  const task = tasks.find(([key, entry]) => !(shotsOpen && key === 'shots') && !(studioOpen && entry.shownInStudio))?.[1];
  const latest = useSyncExternalStore(subscribeAnalysisNotice, getAnalysisNotice, getAnalysisNotice);
  const notice = (studioOpen && latest?.shownInStudio) || (shotsOpen && latest?.shownInShots)
    || (tasks.length && latest?.state === 'completed') ? null : latest;
  if (!task && !notice) return null;
  return <div className="analysis-global-status" aria-live="polite">
    {task && <div className="analysis-task-indicator" role="status">
      {task.kind === 'proxy' || !onNavigate ? <div className="analysis-task-label"><span className="analysis-task-dot" aria-hidden="true" />
        {task.label}{task.total ? ui('analysisVideoCount', { completed: task.completed ?? 0, total: task.total }) : ''}</div>
        : <button type="button" title={ui('openActiveAnalysis')}
          onClick={() => onNavigate(task.kind === 'montage' ? null : task.kind === 'shots' ? 'shots' : 'automatic')}>
          <span className="analysis-task-dot" aria-hidden="true" />{task.label}{task.total ? ui('analysisVideoCount', { completed: task.completed ?? 0, total: task.total }) : ''}
        </button>}
      <progress value={task.ratio} max={1} aria-label={ui('taskProgress')} />
      {task.cancel && <button type="button" className="analysis-task-cancel" onClick={task.cancel}>{ui('cancel')}</button>}
    </div>}
    {notice && <div className={`analysis-task-notice is-${notice.state}`} role={notice.state === 'error' ? 'alert' : 'status'}>
      <span className="analysis-notice-dot" aria-hidden="true" />
      <span className="analysis-notice-message">{notice.message}</span>
      {notice.details && <details><summary>{ui('viewDetails')}</summary><pre>{notice.details}</pre></details>}
      <button type="button" className="analysis-notice-close" aria-label={ui('dismissNotice')}
        title={ui('close')} onClick={() => dismissAnalysisNotice(notice.id)}>×</button>
    </div>}
  </div>;
}

export default AnalysisTaskIndicator;
