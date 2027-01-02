import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { agentMessages, agentRuntimeLabels } from './agentMessages';
import { agentStatus, useAgentRuntime, type AgentDevice, type AgentPack, type AgentUsage } from './localAgentApi';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { localAgentCommand, type AgentResult, type AgentTurn } from './localEditingAgent';
import AgentDraftPreview from './AgentDraftPreview';
import type { DraftChange } from './agentDraft';
import type { AgentFinding } from './agentShotReference';
import AgentReply from './AgentReply';
import { studioTimestamp } from './studioMessages';
import { getInstallIdentity, subscribeSettingsInstallTask } from './settingsInstallTask';

const outcomes = { applied: 'applied', draft: 'draftReady', discarded: 'discarded',
  paused: 'paused', cancelled: 'cancelled', failed: 'failed', readOnly: 'readOnly' } as const;

export default function AgentPanel({ host, sessionId, studio, busy, blocked, phase, elapsed, cancelling, configure, turns, usage, compacted, canCompact, canReset,
  error, review, canLocate, locate, locateChange, brief, changeBrief, close, stop, start, resume, apply, discard, clearVisible, compact, reset }: {
  host: HTMLElement;
  sessionId: string;
  studio: boolean;
  busy: boolean;
  blocked: boolean;
  phase?: 'indexing' | 'loading' | 'reasoning';
  elapsed: ReactNode;
  cancelling: boolean;
  configure: () => void;
  turns: AgentTurn[];
  usage?: AgentUsage & { limit: number };
  compacted: boolean;
  canCompact: boolean;
  canReset: boolean;
  error?: string;
  review?: { turn: number; changes: DraftChange[]; directionChanged: boolean; draftReview?: AgentResult['draftReview'] };
  canLocate: (finding: AgentFinding) => boolean;
  locate: (finding: AgentFinding) => void;
  locateChange: (change: DraftChange) => void;
  brief: string;
  changeBrief: (brief: string) => void;
  close: () => void;
  stop: () => void;
  start: (brief: string, device: AgentDevice, allowApply: boolean, visualAvailable: boolean, sharedCuda: boolean) => void;
  resume?: ((device: AgentDevice, sharedCuda: boolean) => void) | undefined;
  apply: () => void;
  discard: () => void;
  clearVisible: () => void;
  compact: () => void;
  reset: (keepHistory: boolean) => void;
}) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const { t } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const [packs, setPacks] = useState<AgentPack[]>();
  const [failure, setFailure] = useState(false);
  const [inventoryAttempt, setInventoryAttempt] = useState(0);
  const install = useSyncExternalStore(subscribeSettingsInstallTask, getInstallIdentity);
  const updating = install?.kind === 'install_agent_cpu' || install?.kind === 'install_agent_cuda' || install?.kind === 'remove_agent';
  const [device, setDevice] = useState<AgentDevice>();
  const [allowApply, setAllowApply] = useState(false);
  const [keepHistory, setKeepHistory] = useState(false);
  const runtime = useAgentRuntime(true);
  const used = usage && usage.promptTokens + usage.completionTokens;
  const transcript = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const available = packs?.filter(({ installed }) => installed) ?? [];
  const selected = available.find((pack) => pack.device === device)?.device
    ?? available.find((pack) => pack.recommended)?.device ?? available[0]?.device;
  const sharedCuda = selected === 'cuda' && !available.some((pack) => pack.device === 'cuda' && pack.recommended);
  const localCommand = localAgentCommand(brief, studio ? 'studio' : 'montage');
  const canSend = Boolean(brief.trim() && (selected || localCommand));
  useEffect(() => {
    setFailure(false);
    setPacks(undefined);
    if (updating) return;
    let current = true;
    const timer = window.setTimeout(() => { current = false; setFailure(true); }, 15000);
    void agentStatus().then(
      items => { if (current) setPacks(items); },
      () => { if (current) setFailure(true); },
    ).finally(() => window.clearTimeout(timer));
    return () => { current = false; window.clearTimeout(timer); };
  }, [inventoryAttempt, updating]);
  useEffect(() => {
    if (transcript.current && follow.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [host, turns, phase, error]);
  const known = (key: string): key is keyof typeof agentMessages => Object.prototype.hasOwnProperty.call(agentMessages, key);
  const send = () => {
    if (!canSend || blocked || busy) return;
    follow.current = true;
    start(brief.trim(), selected ?? 'cpu', allowApply, Boolean(selected), sharedCuda);
    setAllowApply(false);
  };
  return createPortal(<aside className="amv-agent-panel" aria-label={t('title')} onKeyDown={(event) => {
    event.stopPropagation();
    if (event.key === 'Escape') close();
  }}>
    <header>
      <strong>{t('title')}</strong>
      <div>
        <button type="button" disabled={busy || !canReset} onClick={() => reset(keepHistory)}>{t('newChat')}</button>
        <button type="button" onClick={close}>{t('close')}</button>
      </div>
    </header>
    <div className="amv-agent-content" ref={transcript} role="log" aria-label={t('conversation')} onScroll={(event) => {
      const area = event.currentTarget;
      follow.current = area.scrollHeight - area.clientHeight - area.scrollTop < 28;
    }}>
      {!turns.length && <p>{t(studio ? 'studioHint' : 'montageHint')}</p>}
      {review?.turn === -1 && <AgentDraftPreview sessionId={sessionId} changes={review.changes}
        directionChanged={review.directionChanged} draftReview={review.draftReview} locate={locateChange} />}
      {turns.map((turn, index) => <article key={index} className="amv-agent-turn">
        <p className="amv-agent-request">{turn.request}</p>
        {turn.events.length > 0 && <details>
          <summary>{t('log')} · {turn.events.length}</summary>
          <ul>{turn.events.map((event, eventIndex) => <li key={eventIndex}>{known(event.tool)
            ? t(event.tool) : t('invalidTool')} · {t(event.ok ? 'ok' : 'rejected')}
            {event.reason && known(event.reason) ? ` · ${t(event.reason)}` : ''}</li>)}</ul>
        </details>}
        {turn.reply && <AgentReply text={turn.reply} />}
        {!!turn.findings?.length && <ul className="amv-agent-findings">{turn.findings.map((finding) => {
          const time = studioTimestamp(finding.start, true) + ' – ' + studioTimestamp(finding.end, true);
          const available = canLocate(finding);
          return <li key={finding.slot}>
            <button type="button" disabled={!available} title={available ? t('locateShot') : t('findingTargetMissing')}
              aria-label={t('locateShotAt', { time })} onClick={() => locate(finding)}>{time}</button>
            <span>{finding.reason}</span>
          </li>;
        })}</ul>}
        {turn.status && (turn.status !== 'readOnly' || turn.events.length > 0) && <p className="amv-agent-outcome">{t(outcomes[turn.status])}</p>}
        {turn.diagnostic && <small>{t('inferenceDiagnostic', { code: turn.diagnostic })}</small>}
        {review?.turn === index && <AgentDraftPreview sessionId={sessionId} changes={review.changes}
          directionChanged={review.directionChanged} draftReview={review.draftReview} locate={locateChange} />}
      </article>)}
      {!selected && !localCommand && !busy && <div role="status">
        <p>{t(updating ? 'updating' : failure ? 'inventoryError' : packs ? 'notInstalled' : 'checking')}</p>
        {failure && <button type="button" onClick={() => setInventoryAttempt(n => n + 1)}>{ui('retry')}</button>}
        {(failure || packs || updating) && <button type="button" onClick={configure}>{t('configure')}</button>}
      </div>}
      {error && <p role="alert" style={{ userSelect: 'text', overflowWrap: 'anywhere' }}>{known(error) ? t(error) : t('failed')} {error.startsWith('llama.cpp HTTP ') ? error : ''}</p>}
    </div>
    <form className="amv-agent-composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
      {busy && phase && <div role="status" className="amv-agent-progress">
        <span>{cancelling ? ui('cancelling') : t(phase)}</span>
        <span aria-live="off">{elapsed}</span>
        <progress aria-label={cancelling ? ui('cancelling') : t(phase)} />
      </div>}
      {usage && used !== undefined && <meter className="amv-agent-meter" min={0} max={usage.limit} value={used}
        aria-label={t('contextUsed', { used, limit: usage.limit })} />}
      <details className="amv-agent-context">
        <summary>{usage && used !== undefined ? t('contextUsed', { used, limit: usage.limit })
          : runtime?.contextTokens ? t('contextMeasured', { limit: runtime.contextTokens })
          : runtime ? t(agentRuntimeLabels[runtime.state]) : t('contextSize')}</summary>
        {usage && used !== undefined && <>
          <small>{t('contextBreakdown', { prompt: usage.promptTokens, reply: usage.completionTokens })}</small>
        </>}
        {runtime?.memoryRisk && <small>{t('contextMemoryRisk')}</small>}
        {compacted && <small role="status">{t('contextCompacted')}</small>}
        <div className="amv-agent-controls">
          <button type="button" disabled={busy || !canCompact} onClick={compact}>{t('contextCompact')}</button>
          <button type="button" disabled={busy || !turns.length} onClick={clearVisible}>{t('clearVisibleHistory')}</button>
          <label><input type="checkbox" checked={keepHistory} onChange={(event) => setKeepHistory(event.currentTarget.checked)} /> {t('keepHistory')}</label>
        </div>
      </details>
      {review && !busy && <div className="amv-agent-controls">
        <button type="button" disabled={blocked} onClick={apply}>{t('apply')}</button>
        <button type="button" onClick={discard}>{t('discard')}</button>
      </div>}
      {resume && selected && !busy && <button type="button" disabled={blocked} onClick={() => resume(selected, sharedCuda)}>{t('resumeTask')}</button>}
      <textarea aria-label={t('request')} value={brief} disabled={busy} maxLength={2000}
        placeholder={t(studio ? 'studioExample' : 'montageExample')} onChange={(event) => changeBrief(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
        }} />
      <div className="amv-agent-controls">
        {!busy && <label title={t('directEditHelp')}><input type="checkbox" checked={allowApply}
          disabled={blocked} onChange={(event) => setAllowApply(event.currentTarget.checked)} /> {t('directEdit')}</label>}
        {selected && available.length > 1 && <select aria-label={t('device')} value={selected} disabled={busy} onChange={(event) =>
          setDevice(event.currentTarget.value === 'cuda' ? 'cuda' : 'cpu')}>
          {available.map((pack) => <option key={pack.device} value={pack.device}>{t(pack.device)}</option>)}
        </select>}
        {busy ? <button type="button" disabled={cancelling} onClick={stop}>{t('stop')}</button>
          : <button type="submit" disabled={blocked || !canSend}>{t('start')}</button>}
      </div>
    </form>
  </aside>, host);
}
