import HelpTip from './HelpTip';
import { useId, useMemo, useRef, useState } from 'react';
import SourceExcerpt from './SourceExcerpt';
import type { MontagePlan } from './automaticMontage';
import { projectFramesToSeconds } from './frameRate';
import { readablePath } from './mediaImport';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { MAX_STUDIO_EXCLUSIONS, sourceWindowUs, studioRangeOverlaps,
  type CutContent, type NamedStudioSection, type SectionIntent, type StudioCriteria, type StudioDirection,
  type StudioExcludedRange, type StudioPlanEdit, type StudioStory, type StudioTarget } from './studioDirection';
import { sectionKind, studioMessages, studioSectionColor, studioTimestamp } from './studioMessages';

type Props = {
  sessionId: string;
  direction: StudioDirection;
  selection?: StudioTarget;
  sections: NamedStudioSection[];
  panel: 'direction' | 'shot';
  plan?: MontagePlan;
  fps: number;
  disabled: boolean;
  canGenerate: boolean;
  enabled: boolean;
  onDirection: (direction: StudioDirection, group?: symbol) => void;
  onSelect: (selection?: StudioTarget) => void;
  onEdit: (edit: StudioPlanEdit) => void;
  swapping: boolean;
  onSwap: (start?: number) => void;
  onRegenerate: (target: StudioTarget) => void;
  alternatives: CutContent[];
  onFind: (target: StudioTarget, exclusion?: StudioExcludedRange) => void;
  audition?: CutContent;
  onAudition: (content?: CutContent) => void;
};

export default function StudioDirectionPanel({ direction, selection, sections, panel, plan, fps, disabled, canGenerate, enabled, sessionId,
  onDirection, onSelect, onEdit, swapping, onSwap, onRegenerate, alternatives, onFind, audition, onAudition }: Props) {
  const modeName = useId();
  // Live updates within one text entry or slider drag share an undo step.
  // Presets, toggles and changes of field always start a separate edit.
  const input = useRef<{ field: HTMLElement; group: symbol }>(undefined);
  const groupFor = (field: HTMLElement) => {
    if (input.current?.field !== field) input.current = { field, group: Symbol() };
    return input.current.group;
  };
  const endInput = () => { input.current = undefined; };
  const [eventDescription, setEventDescription] = useState('');
  const { locale } = useLocale();
  const { t, percent, seconds } = useMemo(() => createLocalizer(locale, studioMessages), [locale]);
  const section = panel === 'direction' && selection?.kind === 'section' ? sections.find(({ id }) => id === selection.id) : undefined;
  const canRegenerateSection = section && plan?.cuts.some(item => !item.locked
    && item.startFrame >= section.start && item.startFrame + item.frames <= section.end);
  const cut = panel === 'shot' && selection?.kind === 'cut' ? plan?.cuts.find(({ startFrame }) => startFrame === selection.start) : undefined;
  const cutIndex = cut && plan ? plan.cuts.indexOf(cut) : -1;
  const canSwap = cut && plan?.cuts.some(item => item !== cut && !item.locked);
  const selectCut = (index: number) => {
    const next = plan?.cuts[index];
    if (next) onSelect({ kind: 'cut', start: next.startFrame });
  };
  const time = (frame: number) => seconds(projectFramesToSeconds(frame, fps));
  const stamp = (frame: number) => studioTimestamp(projectFramesToSeconds(frame, fps), true);
  const name = ({ kind, occurrence }: NamedStudioSection) => occurrence
    ? t('sectionOccurrence', { name: t(sectionKind(kind)), number: occurrence }) : t(sectionKind(kind));
  const timing = ({ start, end }: NamedStudioSection) => t('sectionTime', {
    start: stamp(start), end: stamp(end), duration: time(end - start),
  });
  const local: SectionIntent = section ? direction.sections[section.id] ?? { mode: 'inherit' } : { mode: 'inherit' };
  const changeLocal = (change: Partial<SectionIntent>, group?: symbol) => {
    if (section) onDirection({ ...direction, sections: { ...direction.sections, [section.id]: { ...local, ...change } } }, group);
  };
  const renderPace = (value: number, onChange: (value: number, group?: symbol) => void) => <div className="studio-pace">
    <label className="studio-metric-field">{t('pace')}
      <output>{percent(value / 100)}</output>
      <input type="range" aria-label={t('pace')} aria-valuetext={percent(value / 100)} min={0} max={100} value={value}
        onChange={(event) => onChange(event.currentTarget.valueAsNumber, groupFor(event.currentTarget))} />
    </label>
    <div className="studio-presets">
      {([['slowPace', 20], ['balancedPace', 50], ['fastPace', 85]] as const).map(([label, pace]) =>
        <button type="button" key={label} aria-pressed={value === pace} onClick={() => onChange(pace)}>{t(label)}</button>)}
    </div>
    <small>{t('paceHelp')}</small>
  </div>;
  const renderCriteria = (criteria: StudioCriteria, change: (change: Partial<StudioCriteria>, group?: symbol) => void) => <details className="studio-criteria">
    <summary>{t('criteria')}</summary>
    <div>{(['prefer', 'action', 'mood'] as const).map((field) => <label key={field}>{t(field)}
      <input maxLength={400} value={criteria[field] ?? ''} placeholder={t(`${field}Example`)}
        onChange={(event) => change({ [field]: event.currentTarget.value }, groupFor(event.currentTarget))} />
    </label>)}</div>
  </details>;
  const renderProgression = (value: StudioCriteria['progression'], change: (value: StudioCriteria['progression']) => void) => <label>
    {t('progression')}
    <select value={value ?? ''} title={t('progressionHelp')} onChange={(event) => {
      const next = event.currentTarget.value;
      change(next === 'rise' || next === 'fall' ? next : undefined);
    }}>
      <option value="">{t('intensityAuto')}</option><option value="rise">{t('rise')}</option><option value="fall">{t('fall')}</option>
    </select>
  </label>;
  const excluded = direction.excluded ?? [];
  const story = direction.story ?? {};
  const changeStory = (patch: Partial<StudioStory>, group?: symbol) => onDirection({ ...direction, story: { ...story, ...patch } }, group);
  const events = story.events ?? [];
  const renderExclude = ({ source, sourceInUs, playbackRate }: CutContent, frames: number, target?: StudioTarget) => {
    const range: StudioExcludedRange = { source, start_us: sourceInUs, end_us: sourceInUs + sourceWindowUs(frames, fps, playbackRate) };
    if (excluded.some((entry) => studioRangeOverlaps(entry, range))) return <small>{t('excluded')}</small>;
    return <button type="button" disabled={excluded.length >= MAX_STUDIO_EXCLUSIONS}
      title={t(excluded.length >= MAX_STUDIO_EXCLUSIONS ? 'exclusionLimit' : 'exclusionsHelp')}
      onClick={() => target ? onFind(target, range) : onDirection({ ...direction, excluded: [...excluded, range] })}>
      {t(target ? 'excludeAndFind' : 'exclude')}</button>;
  };
  const target = cut ? { kind: 'cut', start: cut.startFrame } as const : undefined;
  return <fieldset className="studio-direction-panel" disabled={disabled} aria-label={t(panel === 'shot' ? 'shotTab' : 'direction')}
    onPointerDownCapture={endInput} onPointerUpCapture={endInput} onPointerCancelCapture={endInput} onBlurCapture={endInput}>
    {panel === 'direction' && sections.length > 0 && <label>{t('editScope')}
      <select value={section?.id ?? ''} onChange={(event) => {
        const id = event.currentTarget.value;
        onSelect(id ? { kind: 'section', id } : undefined);
      }}>
        <option value="">{t('global')}</option>
        {sections.map((entry) => <option key={entry.id} value={entry.id}>
          {stamp(entry.start)} · {name(entry)}{direction.sections[entry.id]?.mode === 'custom' ? ' ✓' : ''}
        </option>)}
      </select>
    </label>}
    {panel === 'shot' && !cut && <>
      <p className="studio-inspector-empty">{t(plan ? 'noShotSelected' : 'createFirst')}</p>
      {plan && plan.cuts.length > 0 && <button type="button" onClick={() => selectCut(0)}>{t('firstShot')}</button>}
    </>}
    {cut && plan && !swapping && <div className="studio-shot-nav">
      <button type="button" disabled={cutIndex === 0} onClick={() => selectCut(cutIndex - 1)}>{t('previousShot')}</button>
      <span>{cutIndex + 1} / {plan.cuts.length}</span>
      <button type="button" disabled={cutIndex === plan.cuts.length - 1} onClick={() => selectCut(cutIndex + 1)}>{t('nextShot')}</button>
    </div>}
    {(section || cut) && <header className="studio-direction-heading">
      {section ? <div className="studio-section-identity" style={{ borderInlineStartColor: studioSectionColor(section.kind) }}>
        <strong>{name(section)}</strong><small>{timing(section)}</small>
      </div> : cut && <div className="studio-section-identity">
        <strong>{t('cutRange', { start: stamp(cut.startFrame), end: stamp(cut.startFrame + cut.frames), duration: time(cut.frames) })}</strong>
        <small>{t('cutSource', { name: cut.source.split(/[\\/]/).pop() ?? cut.source, time: studioTimestamp(cut.sourceInUs / 1e6, true) })}</small>
      </div>}
      <button type="button" onClick={() => onSelect()}>{t('global')}</button>
    </header>}
    {section ? <>
      <div className="studio-direction-modes" role="radiogroup" aria-label={t('mode')}>
        {(['auto', 'inherit', 'custom'] as const).map((mode) => <label key={mode}>
          <input type="radio" name={modeName} checked={local.mode === mode} onChange={() => changeLocal({ mode })} />
          {t(mode)}
        </label>)}
      </div>
      <small>{t(local.mode === 'auto' ? 'autoHelp' : local.mode === 'inherit' ? 'inheritHelp' : 'customHelp')}</small>
      {local.mode === 'custom' && <>
        <div className="studio-presets" role="group" aria-label={t('sectionStyle')}>
          {([['calmStyle', 20, 15], ['riseStyle', 65, undefined], ['impactStyle', 85, 90]] as const).map(([label, pace, intensity]) =>
            <button type="button" key={label} aria-pressed={local.pace === pace && local.intensity === intensity
              && local.progression === (intensity === undefined ? 'rise' : undefined)}
              onClick={() => changeLocal({ pace, intensity, progression: intensity === undefined ? 'rise' : undefined })}>
              {t(label)}
            </button>)}
        </div>
        <label>{t('description')}<textarea rows={2} maxLength={400} value={local.description ?? ''}
          placeholder={t('example')} onChange={(event) => changeLocal({ description: event.currentTarget.value }, groupFor(event.currentTarget))} /></label>
        {renderCriteria(local, changeLocal)}
        <label>{t('avoid')}<input maxLength={400} value={local.avoid ?? ''} placeholder={t('avoidExample')}
          onChange={(event) => changeLocal({ avoid: event.currentTarget.value }, groupFor(event.currentTarget))} /></label>
        <small>{t('avoidHelp')}</small>
        {renderPace(local.pace ?? 50, (pace, group) => changeLocal({ pace }, group))}
        <label className="studio-intensity-follow"><input type="checkbox" checked={local.intensity === undefined}
          onChange={(event) => changeLocal({ intensity: event.currentTarget.checked ? undefined : 50, progression: undefined })} />{t('intensityFlexible')}</label>
        {local.intensity !== undefined && <label className="studio-metric-field">{t('intensity')}
          <output>{percent(local.intensity / 100)}</output>
          <input type="range" aria-label={t('intensity')} aria-valuetext={percent(local.intensity / 100)} min={0} max={100} value={local.intensity}
            onChange={(event) => changeLocal({ intensity: event.currentTarget.valueAsNumber }, groupFor(event.currentTarget))} />
        </label>}
        {local.intensity === undefined && renderProgression(local.progression, (progression) => changeLocal({ progression }))}
      </>}
      {plan ? <>
        <button type="button" disabled={!canRegenerateSection}
          onClick={() => onRegenerate({ kind: 'section', id: section.id })}>{t('regenerateSection')}</button>
        {!canRegenerateSection && <small>{t('noEditableCuts')}</small>}
      </> : <small>{t('sectionFirst')}</small>}
    </> : cut && target ? <>
      <button type="button" aria-pressed={Boolean(cut.locked)} onClick={() => onEdit({ kind: 'lock', start: cut.startFrame, value: !cut.locked })}>
        {t(cut.locked ? 'unlock' : 'lock')}
      </button>
      {cut.locked ? <small>{t('locked')}</small> : <>
        <label>{t('shotRate')}
          <select value={cut.playbackRate ?? 1} onChange={(event) =>
            onEdit({ kind: 'rate', start: cut.startFrame, value: Number(event.currentTarget.value) })}>
            {[...new Set([0.9, 0.95, 1, 1.05, 1.1, cut.playbackRate ?? 1])].sort((a, b) => a - b).map((rate) =>
              <option key={rate} value={rate}>{percent(rate)}</option>)}
          </select>
        </label>
        {canGenerate && <label>{t('alternativeQuery')}<textarea rows={2} maxLength={400} value={direction.cuts?.[cut.startFrame] ?? ''}
          placeholder={t('example')} onChange={(event) => onDirection({ ...direction,
            cuts: { ...direction.cuts, [cut.startFrame]: event.currentTarget.value },
          }, groupFor(event.currentTarget))} /></label>}
        <div className="analysis-controls">
          {canGenerate && <>
            <button type="button" onClick={() => onFind(target)}>{t('alternatives')}</button>
            <button type="button" onClick={() => onRegenerate(target)}>{t('regenerateCut')}</button>
          </>}
          <button type="button" aria-pressed={swapping} disabled={!canSwap && !swapping} title={!canSwap ? t('noSwap') : undefined}
            onClick={() => onSwap(swapping ? undefined : cut.startFrame)}>{t(swapping ? 'cancelSwap' : 'swap')}</button>
        </div>
        {swapping && plan && <label className="studio-shot-swap">{t('pickSwap')}
          <select value="" onChange={event => selectCut(Number(event.currentTarget.value))}>
            <option value="" disabled>{t('chooseSwap')}</option>
            {plan.cuts.map((item, index) => item !== cut && !item.locked && <option key={item.startFrame} value={index}>
              {index + 1} · {stamp(item.startFrame)} · {item.source.split(/[\\/]/).pop()}
            </option>)}
          </select>
        </label>}
        {alternatives.length > 0 && <ul className="studio-alternatives" aria-label={t('alternativesList')}>
          {alternatives.map((content) => <li key={`${content.source}:${content.sourceInUs}`}>
            <span title={readablePath(content.source)}>{content.source.split(/[\\/]/).pop()} · {seconds(content.sourceInUs / 1e6)}
              {content.playbackRate && content.playbackRate !== 1 ? ` · ${percent(content.playbackRate)}` : ''}</span>
            <div className="analysis-controls">
              <button type="button" aria-pressed={audition === content} onClick={() => onAudition(audition === content ? undefined : content)}>
                {t('audition')}
              </button>
              <button type="button" onClick={() => onEdit({ kind: 'replace', start: cut.startFrame, content })}>{t('replace')}</button>
              {renderExclude(content, cut.frames)}
            </div>
          </li>)}
        </ul>}
        {enabled && audition && <SourceExcerpt className="studio-alternative-preview" key={`${audition.source}:${audition.sourceInUs}`}
          muted source={audition.source} sessionId={sessionId} label={t('audition')} error={t('previewError')}
          playbackRate={audition.playbackRate}
          start={audition.sourceInUs / 1e6} end={audition.sourceInUs / 1e6 + projectFramesToSeconds(cut.frames, fps) * (audition.playbackRate ?? 1)} />}
        {canGenerate && renderExclude(cut, cut.frames, target)}
      </>}
    </> : panel === 'direction' && <>
      <strong>{t('global')} <HelpTip text={t('descriptionHelp')} /></strong>
      <small>{t('globalHelp')}</small>
      <label>{t('description')}<textarea rows={2} maxLength={400} value={direction.global}
        placeholder={t('example')} onChange={(event) => onDirection({ ...direction, global: event.currentTarget.value }, groupFor(event.currentTarget))} /></label>
      {renderPace(direction.density, (density, group) => onDirection({ ...direction, density }, group))}
      {renderCriteria(direction.globalCriteria ?? {}, (change, group) =>
        onDirection({ ...direction, globalCriteria: { ...direction.globalCriteria, ...change } }, group))}
      {renderProgression(direction.globalCriteria?.progression, (progression) =>
        onDirection({ ...direction, globalCriteria: { ...direction.globalCriteria, progression } }))}
      <label>{t('globalAvoid')}<input maxLength={400} value={direction.globalAvoid ?? ''} placeholder={t('avoidExample')} title={t('avoidHelp')}
        onChange={(event) => onDirection({ ...direction, globalAvoid: event.currentTarget.value }, groupFor(event.currentTarget))} /></label>
      <details className="studio-criteria">
        <summary>{t('replacementRates')}</summary>
        <div>
          <label>{t('replacementMin')}
            <select value={direction.replacementRates?.min ?? 0.9} onChange={(event) =>
              onDirection({ ...direction, replacementRates: { min: Number(event.currentTarget.value), max: direction.replacementRates?.max ?? 1.1 } })}>
              {[...new Set([0.9, 0.95, 1, direction.replacementRates?.min ?? 0.9])].sort((a, b) => a - b).map((rate) =>
                <option key={rate} value={rate}>{percent(rate)}</option>)}
            </select>
          </label>
          <label>{t('replacementMax')}
            <select value={direction.replacementRates?.max ?? 1.1} onChange={(event) =>
              onDirection({ ...direction, replacementRates: { min: direction.replacementRates?.min ?? 0.9, max: Number(event.currentTarget.value) } })}>
              {[...new Set([1, 1.05, 1.1, direction.replacementRates?.max ?? 1.1])].sort((a, b) => a - b).map((rate) =>
                <option key={rate} value={rate}>{percent(rate)}</option>)}
            </select>
          </label>
          <small>{t('replacementRatesHelp')}</small>
        </div>
      </details>
      <details className="studio-criteria">
        <summary>{t('story')}</summary>
        <div>
          {(['lead', 'supporting', 'arc', 'preferences', 'decisions'] as const).map((field) => <label key={field}>{t(field)}
            <textarea rows={2} maxLength={400} value={story[field] ?? ''}
              onChange={(event) => changeStory({ [field]: event.currentTarget.value || undefined }, groupFor(event.currentTarget))} />
          </label>)}
          <label>{t('chronology')}
            <select value={story.chronology ?? ''} onChange={(event) => {
              const next = event.currentTarget.value;
              changeStory({ chronology: next === 'source' || next === 'free' ? next : undefined });
            }}>
              <option value="">{t('chronologyAuto')}</option>
              <option value="source">{t('sourceChronology')}</option>
              <option value="free">{t('freeChronology')}</option>
            </select>
          </label>
          {events.map((entry, index) => <div key={index}>
            <p>{entry.description}</p>
            <label>{t('eventPassage')}
              <select value={entry.section ?? ''} onChange={(event) => {
                const section = event.currentTarget.value || undefined;
                changeStory({ events: events.map((item, position) => position === index ? { ...item, section } : item) });
              }}>
                <option value="">{t('eventAnyPassage')}</option>
                {entry.section && !sections.some(({ id }) => id === entry.section) && <option value={entry.section}>{t('sectionUnavailable')}</option>}
                {sections.map((entry) => <option key={entry.id} value={entry.id}>{name(entry)}</option>)}
              </select>
            </label>
            <button type="button" onClick={() => changeStory({ events: events.filter((_, position) => position !== index) })}>{t('removeEvent')}</button>
          </div>)}
          {events.length < 12 && <div>
            <label>{t('event', { number: events.length + 1 })}<input maxLength={400} value={eventDescription}
              onChange={(event) => setEventDescription(event.currentTarget.value)} />
            </label>
            <button type="button" disabled={!eventDescription.trim()} onClick={() => {
              changeStory({ events: [...events, { description: eventDescription.trim() }] });
              setEventDescription('');
            }}>{t('addEvent')}</button>
          </div>}
        </div>
      </details>
      <details className="studio-criteria">
        <summary>{t('exclusions')}{excluded.length > 0 && ` · ${excluded.length}`}</summary>
        <div><small>{t('exclusionsHelp')}</small></div>
        {excluded.length > 0 && <ul className="studio-alternatives">{excluded.map((range, index) => <li key={`${range.source}:${range.start_us}`}>
          <span title={readablePath(range.source)}>{range.source.split(/[\\/]/).pop()} · {studioTimestamp(range.start_us / 1e6, true)}</span>
          <button type="button" onClick={() => onDirection({ ...direction, excluded: excluded.filter((_, position) => position !== index) })}>
            {t('restoreScene')}
          </button>
        </li>)}</ul>}
      </details>
    </>}
    {panel === 'direction' && sections.some(({ id }) => direction.sections[id]?.mode === 'custom') &&
      <div className="studio-direction-summary" role="group" aria-label={t('customSections')}>
        <strong>{t('customSections')}</strong>
        {sections.map((entry) => {
          const settings = direction.sections[entry.id];
          if (settings?.mode !== 'custom') return null;
          const summary = [settings.description, settings.prefer, settings.action, settings.mood,
            settings.avoid?.trim() && t('summaryAvoid', { value: settings.avoid.trim() }),
            settings.pace !== undefined && t('summaryPace', { value: percent(settings.pace / 100) }),
            settings.intensity !== undefined && t('summaryIntensity', { value: percent(settings.intensity / 100) }),
            settings.progression && t(settings.progression),
          ].map((text) => text && text.trim()).filter(Boolean).join(' · ');
          return <button type="button" key={entry.id} aria-pressed={section?.id === entry.id} title={summary || undefined}
            style={{ borderInlineStartColor: studioSectionColor(entry.kind) }}
            onClick={() => onSelect({ kind: 'section', id: entry.id })}>
            <span><b>{name(entry)}</b><small>{timing(entry)}</small></span>
            {summary && <span className="studio-summary-text">{summary}</span>}
          </button>;
        })}
      </div>}
  </fieldset>;
}
