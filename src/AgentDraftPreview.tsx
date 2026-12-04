import { useEffect, useMemo, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { agentMessages } from './agentMessages';
import type { DraftChange, DraftExcerpt } from './agentDraft';
import type { AgentResult } from './localEditingAgent';
import { projectFramesToSeconds } from './frameRate';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { allowVideoPreview, getAvailableVideoThumbnails } from './projectApi';
import { queueTimelineThumbnailTask } from './timelineThumbnailQueue';
import SourceExcerpt from './SourceExcerpt';
import { studioTimestamp } from './studioMessages';

function Excerpt({ excerpt, label, projectPath }: { excerpt: DraftExcerpt; label: string; projectPath: string }) {
  const { locale } = useLocale();
  const { t } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const [authorized, setAuthorized] = useState<string>();
  const [thumbnail, setThumbnail] = useState<string>();
  const [playing, setPlaying] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const sourceDuration = excerpt.duration * (excerpt.playbackRate ?? 1);
  useEffect(() => {
    let active = true;
    void allowVideoPreview(excerpt.source, projectPath).then(async (path) => {
      if (!active) return;
      setAuthorized(path);
      const [image] = await queueTimelineThumbnailTask(() => active
        ? getAvailableVideoThumbnails(path, [excerpt.sourceIn + sourceDuration / 2]) : Promise.resolve([]));
      if (active) { if (image) setThumbnail(image); else setUnavailable(true); }
    }).catch(() => { if (active) setUnavailable(true); });
    return () => { active = false; };
  }, [excerpt.source, excerpt.sourceIn, sourceDuration, projectPath]);
  return <section className="amv-agent-excerpt">
    <strong>{label}</strong>
    <small title={excerpt.source}>{t('draftSource', { name: excerpt.source.split(/[\\/]/).pop() ?? excerpt.source,
      time: studioTimestamp(excerpt.sourceIn, true) })}</small>
    {playing && authorized ? <SourceExcerpt source={authorized} start={excerpt.sourceIn} end={excerpt.sourceIn + sourceDuration} playbackRate={excerpt.playbackRate}
      error={t('draftPreviewUnavailable')} label={label} muted />
      : thumbnail ? <img src={convertFileSrc(thumbnail)} alt={label} /> : <small>{t(unavailable ? 'draftPreviewUnavailable' : 'draftThumbnailPending')}</small>}
    {authorized && <button type="button" onClick={() => setPlaying(!playing)}>{t(playing ? 'draftCloseExcerpt' : 'draftOpenExcerpt')}</button>}
  </section>;
}

const findings = { artifact: 'draftArtifact', excluded: 'draftExcluded', repetition: 'draftRepetition',
  subjectChange: 'draftSubjectChange', intensityJump: 'draftIntensityJump', visualJump: 'draftVisualJump',
  chronology: 'draftChronology', musicSync: 'draftMusicSync' } as const;

export default function AgentDraftPreview({ changes, directionChanged, draftReview, projectPath, locate }: {
  changes: DraftChange[]; directionChanged: boolean; draftReview?: AgentResult['draftReview']; projectPath: string;
  locate: (change: DraftChange) => void;
}) {
  const { locale } = useLocale();
  const { t, count, seconds } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const [selected, setSelected] = useState(0);
  const change = changes[selected];
  return <section className="amv-agent-draft" aria-label={t('draftReady')}>
    {!!changes.length && <>
      <label>{count('draftCountOne', 'draftCountOther', changes.length)}
        <select value={selected} onChange={(event) => setSelected(Number(event.currentTarget.value))}>
          {changes.map(({ kind, before, after }, index) => {
            const shot = (after ?? before)!;
            const previous = before && after && before.start !== after.start ? `${seconds(before.start)} → ` : '';
            return <option key={index} value={index}>{t(kind)} · {previous}{seconds(shot.start)} – {seconds(shot.start + shot.duration)}</option>;
          })}
        </select>
      </label>
      {change?.before?.excerpt && <button type="button" onClick={() => locate(change)}>{t('locateShot')}</button>}
      <div className="amv-agent-draft-media" key={selected}>
        {change?.before?.excerpt && <Excerpt projectPath={projectPath} excerpt={change.before.excerpt} label={t('draftBefore')} />}
        {change?.after?.excerpt && <Excerpt projectPath={projectPath} excerpt={change.after.excerpt} label={t('draftAfter')} />}
      </div>
    </>}
    {directionChanged && <p>{t('draftDirection')}</p>}
    {draftReview && <details>
      <summary>{t('draftReview')} · {draftReview.after.findings.length}</summary>
      <small>{t('draftReviewCoverage', { indexed: draftReview.after.indexed, total: draftReview.after.total })}</small>
      {draftReview.before && <p>{t('draftReviewComparison', {
        before: draftReview.before.findings.length, after: draftReview.after.findings.length,
      })}</p>}
      {!!draftReview.after.findings.length && <ul>
        {draftReview.after.findings.slice(0, 12).map(({ frame, kind }) =>
          <li key={`${frame}:${kind}`}>{seconds(projectFramesToSeconds(frame, draftReview.fps))} · {t(findings[kind])}</li>)}
      </ul>}
    </details>}
  </section>;
}
