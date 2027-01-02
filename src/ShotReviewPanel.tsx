import { useState } from 'react';
import { useInterfaceLocalizer, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { derushMessages } from './derushMessages';
import type { ShotAnalysis, ShotReview } from './projectApi';
import { reviewChoices, reviewWindow, storeReviewChoices, type ReviewChoice } from './shotIndexProgress';
import SourceExcerpt from './SourceExcerpt';
import ShotReviewAdvice from './ShotReviewAdvice';
import './ShotReviewPanel.css';

type Props = {
  source: string;
  sessionId: string;
  analysis: ShotAnalysis;
  adviceAllowed: boolean;
  disabled: boolean;
  onScan: () => void;
  expanded: boolean;
  onExpand: (value: boolean) => void;
  onInclude: () => void;
};

function readChoices(review: ShotReview) {
  try { return reviewChoices(review, localStorage.getItem('amv.shot-review.v1.' + review.id)); }
  catch { return reviewChoices(review, null); }
}

export default function ShotReviewPanel({ source, sessionId, analysis, adviceAllowed, disabled, onScan, expanded, onExpand, onInclude }: Props) {
  const { t, number, seconds } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const { t: board } = createLocalizer(locale, derushMessages);
  const { review, scenes } = analysis;
  const [choices, setChoices] = useState(() => review ? readChoices(review) : []);
  const [filter, setFilter] = useState<ReviewChoice | 'all'>('all');
  const [position, setCursor] = useState(() => Math.max(0, choices.indexOf('pending')));
  const visible = choices.flatMap((choice, index) => filter === 'all' || filter === choice ? [index] : []);
  const cursor = visible.find(index => index >= position) ?? visible[0] ?? -1;
  const offset = visible.indexOf(cursor);
  const [failed, setFailed] = useState(false);
  const candidate = review?.candidates[cursor];
  const first = scenes[0];
  const last = scenes[scenes.length - 1];
  const preview = candidate && first && last ? reviewWindow(first.start_us, last.end_us, candidate) : undefined;
  const hasContext = candidate && first && last && candidate.start_us > first.start_us && candidate.end_us < last.end_us;
  const pending = choices.filter((choice) => choice === 'pending').length;
  const choose = (choice: ReviewChoice) => {
    if (!review) return;
    const updated = choices.map((value, i) => i === cursor ? choice : value);
    try {
      localStorage.setItem('amv.shot-review.v1.' + review.id, storeReviewChoices(updated));
      setChoices(updated);
      setFailed(false);
    } catch { setFailed(true); }
  };
  return <details className="shot-review" open={expanded} onToggle={(event) => onExpand(event.currentTarget.open)}>
    <summary>{t('reviewTitle')}{review && <span>{number(pending)} / {number(choices.length)}</span>}</summary>
    {!review ? <>
      <p>{t('reviewLegacy')}</p>
      <button type="button" disabled={disabled} onClick={onScan}>{t('reviewScan')}</button>
    </> : !choices.length ? <p>{t('reviewEmpty')}</p> : expanded && <>
      <p>{t('reviewHelp')}</p>
      {review.truncated && <p>{t('reviewLimit', { count: choices.length })}</p>}
      <div className="analysis-controls" role="group" aria-label={board('reviewFilter')}>
        {(['all', 'pending', 'kept', 'ignored'] as const).map(value => <button key={value} type="button"
          className={'review-filter-' + value} aria-pressed={filter === value} onClick={() => { setFilter(value); setCursor(0); }}>
          {value === 'all' ? board('reviewAll') : value === 'pending' ? board('pending') : t(value === 'kept' ? 'reviewKept' : 'reviewIgnored')}
          {' · '}{number(value === 'all' ? choices.length : choices.filter(choice => choice === value).length)}
        </button>)}
      </div>
      {!candidate || !preview ? <p>{board('nonePending')}</p> : <>
      <div className="analysis-controls">
        <button type="button" disabled={offset < 1} aria-label={board('previous')} onClick={() => setCursor(visible[offset - 1]!)}>‹</button>
        <label>{t('reviewCandidate')}{' '}
          <select value={cursor} onChange={(event) => setCursor(Number(event.currentTarget.value))}>
            {visible.map(index => {
              const item = review.candidates[index]!;
              return <option value={index} key={index}>
                {number(index + 1)} · {seconds(item.start_us / 1e6)} · {t(item.kind === 'return' ? 'reviewReturn' : 'reviewTransition')}
                {' · '}{t(choices[index] === 'kept' ? 'reviewKept' : choices[index] === 'ignored' ? 'reviewIgnored' : 'reviewTitle')}
              </option>;
            })}
          </select>
        </label>
        <button type="button" disabled={offset + 1 >= visible.length} aria-label={board('next')} onClick={() => setCursor(visible[offset + 1]!)}>›</button>
        <span>{t('range', { start: seconds(candidate.start_us / 1e6), end: seconds(candidate.end_us / 1e6) })}</span>
      </div>
      <div className="derush-player">
        <SourceExcerpt source={source} sessionId={sessionId} start={preview.start} end={preview.end}
          muted playbackRate={0.25} label={t('reviewPreview')} error={t('originalFormatUnsupported')} />
        <div className="analysis-controls">
          {choices[cursor] !== 'kept' && <button type="button" onClick={() => choose('kept')}>{t('reviewKeep')}</button>}
          {choices[cursor] !== 'ignored' && <button type="button" onClick={() => choose('ignored')}>{t('reviewIgnore')}</button>}
          {choices[cursor] !== 'pending' && <button type="button" onClick={() => choose('pending')}>{t('reviewUndo')}</button>}
        </div>
        {failed && <p role="alert">{t('reviewStorageError')}</p>}
        {hasContext && choices[cursor] !== 'ignored' && (adviceAllowed
          ? <ShotReviewAdvice key={candidate.start_us} source={source} sessionId={sessionId} candidate={candidate} reviewId={review.id} />
          : !disabled && <div className="analysis-controls">
            <p>{t('reviewAdviceSelection')}</p>
            <button type="button" onClick={onInclude}>{t('reviewInclude')}</button>
          </div>)}
      </div>
      </>}
    </>}
  </details>;
}
