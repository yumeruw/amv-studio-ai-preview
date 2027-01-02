import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { agentMessages } from './agentMessages';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { agentStatus, readAgentResources, stopAgent } from './localAgentApi';
import { errorMessage, type ShotReviewCandidate } from './projectApi';

type Props = { sessionId: string; source: string; reviewId: string; candidate: ShotReviewCandidate };
type Verdict = 'insert' | 'effect' | 'uncertain';

export default function ShotReviewAdvice(props: Props) {
  const { sessionId, source, reviewId, candidate } = props;
  return <Advice key={JSON.stringify([sessionId, source, reviewId, candidate.start_us, candidate.end_us])} {...props} />;
}

function Advice({ sessionId, source, reviewId, candidate }: Props) {
  const { locale } = useLocale();
  const { t } = createLocalizer(locale, agentMessages);
  const active = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<keyof typeof agentMessages>();
  const stop = () => {
    const id = active.current;
    active.current = undefined;
    if (id) void stopAgent(id).catch(() => undefined);
  };
  useEffect(() => stop, []);
  const review = async () => {
    if (active.current) return;
    const id = crypto.randomUUID();
    active.current = id;
    setMessage(undefined);
    setBusy(true);
    try {
      const installed = (await agentStatus()).filter((pack) => pack.installed);
      if (active.current !== id) return;
      const pack = installed.find((item) => item.recommended) ?? installed[0];
      if (!pack) { setMessage('notInstalled'); return; }
      const result = await invoke<Verdict>('review_shot', {
        id, device: pack.device, resources: readAgentResources(),
        request: { session_id: sessionId, source, review_id: reviewId,
          start_us: candidate.start_us, end_us: candidate.end_us },
      });
      if (active.current === id) setMessage(result === 'insert' ? 'reviewInsert'
        : result === 'effect' ? 'reviewEffect' : 'reviewUncertain');
    } catch (cause) {
      const error = errorMessage(cause, '');
      if (active.current === id) setMessage(Object.prototype.hasOwnProperty.call(agentMessages, error)
        ? error as keyof typeof agentMessages : 'reviewFailed');
    } finally {
      if (active.current === id) { active.current = undefined; setBusy(false); }
    }
  };
  return <div className="analysis-controls">
    {busy ? <button type="button" onClick={() => { stop(); setBusy(false); setMessage('cancelled'); }}>{t('cancel')}</button>
      : <button type="button" onClick={() => void review()}>{t('reviewShot')}</button>}
    <span role="status">{busy ? t('reviewPending') : message ? t(message) : ''}</span>
  </div>;
}
