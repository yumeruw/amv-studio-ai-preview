import { useEffect, useMemo, useRef, useState } from 'react';
import { cancelSemanticJob, errorMessage, runSemanticJob } from './projectApi';
import type { IndexedVideoSource, SemanticFilters, SemanticMatch, SemanticMotion, SemanticOperation } from './projectApi';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { searchMessages } from './searchMessages';
import { needsContentAnalysis } from './shotIndexProgress';
import OperationErrorContent from './OperationErrorContent';

const PAGE_SIZE = 12;
const motions: readonly SemanticMotion[] = ['static', 'pan_left', 'pan_right', 'tilt_up', 'tilt_down', 'zoom_in', 'zoom_out', 'shake'];
type SearchOperation = Extract<SemanticOperation, { kind: 'text' | 'similar' }>;
const EMPTY_LIBRARY: IndexedVideoSource[] = [];

export default function SemanticSearch({ sessionId, source, startUs, disabled, indexing = false, library = EMPTY_LIBRARY, onIndexSources, onSelect }: {
  sessionId: string;
  source?: string;
  startUs?: number;
  disabled: boolean;
  indexing?: boolean;
  library?: IndexedVideoSource[];
  onIndexSources: (sources: string[]) => void;
  onSelect: (source: string, startUs: number) => void;
}) {
  const { locale } = useLocale();
  const { t, count, seconds } = useMemo(() => createLocalizer(locale, searchMessages), [locale]);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<SemanticFilters>({});
  const [results, setResults] = useState<SemanticMatch[]>([]);
  const [page, setPage] = useState(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string>();
  const [active, setActive] = useState(false);
  const request = useRef<string | undefined>(undefined);
  useEffect(() => () => {
    const id = request.current;
    request.current = undefined;
    if (id) void cancelSemanticJob(id).catch(() => {});
  }, []);

  const run = async (operation: SearchOperation) => {
    if (request.current) return;
    const id = crypto.randomUUID();
    request.current = id;
    setActive(true);
    setMessage('');
    setError(undefined);
    try {
      const output = await runSemanticJob(id, operation, sessionId);
      if (request.current !== id) return;
      if (output.kind !== 'matches') throw new Error(t('unexpected'));
      setResults(output.scenes);
      setPage(0);
      setMessage(output.indexed_sources ? [
        count('resultOne', 'resultOther', output.scenes.length),
        count('sourceOne', 'sourceOther', output.indexed_sources),
        ...(output.scenes.length === 2000 ? [t('truncated')] : []),
      ].join(' · ') : t('noIndexed'));
    } catch (cause) {
      if (request.current === id) setError(errorMessage(cause, ''));
    } finally {
      if (request.current === id) {
        request.current = undefined;
        setActive(false);
      }
    }
  };
  const locked = disabled || Boolean(active) || indexing;
  const pages = Math.ceil(results.length / PAGE_SIZE);
  const { ready, missing, embedded, cutCount } = useMemo(() => {
    const ready = library.filter((entry) => entry.status === 'ready');
    return {
      ready,
      missing: ready.filter(needsContentAnalysis).map((entry) => entry.source),
      embedded: ready.reduce((sum, entry) => sum + entry.semantic_count, 0),
      cutCount: ready.reduce((sum, entry) => sum + entry.count, 0),
    };
  }, [library]);
  return <details className="semantic-search">
    <summary>{t('summary', { done: embedded, total: cutCount })}</summary>
    <p className="semantic-prerequisite">{t('prerequisite')}</p>
    <div className="analysis-controls">
      <button type="button" disabled={locked || !missing.length} title={!ready.length ? t('noReadySource') : !missing.length ? t('current') : undefined}
        onClick={() => onIndexSources(missing)}>{t('analyzeMissing')}</button>
    </div>
    <form className="analysis-controls" onSubmit={(event) => {
      event.preventDefault();
      if (!locked && query.trim()) void run({ kind: 'text', query, filters });
    }}>
      <input aria-label={t('shotDescription')} placeholder={t('shotExample')} maxLength={400}
        className="semantic-query" value={query} disabled={locked} onChange={(event) => setQuery(event.currentTarget.value)} />
      <button disabled={locked || !query.trim()}>{t('search')}</button>
      <button type="button" disabled={locked || !source} onClick={() => {
        if (source) onIndexSources([source]);
      }}>{t('analyzeSource')}</button>
      <button type="button" disabled={locked || !source || startUs === undefined} onClick={() => {
        if (source && startUs !== undefined) void run({ kind: 'similar', source, start_us: startUs, filters });
      }}>{t('similarShots')}</button>
    </form>
    <div className="analysis-controls">
      <input aria-label={t('folderFilter')} placeholder={t('folder')} className="semantic-source-filter"
        disabled={locked} onChange={(event) => setFilters({ ...filters, source_query: event.currentTarget.value })} />
      <label>{t('duration')} <input type="number" min={0} step="0.5" disabled={locked}
        onChange={(event) => setFilters({ ...filters, min_seconds: event.currentTarget.valueAsNumber || undefined })} /></label>
      <label>{t('intensity')} <input type="number" min={0} max={100} step={5} disabled={locked}
        onChange={(event) => setFilters({ ...filters, min_intensity: (event.currentTarget.valueAsNumber || 0) / 100 || undefined })} /></label>
      <label>{t('motion')} <select disabled={locked} onChange={(event) => {
        setFilters({ ...filters, motion: motions.find((key) => key === event.currentTarget.value) });
      }}><option value="">{t('anyMotion')}</option>{motions.map((key) => <option key={key} value={key}>{t(key)}</option>)}</select></label>
    </div>
    {active && <div className="analysis-controls" role="status">
      {t('searching')}
      <progress aria-label={t('searching')} />
      <button type="button" onClick={() => {
        if (request.current) void cancelSemanticJob(request.current).catch(() => {});
      }}>{t('cancel')}</button>
    </div>}
    {message && <p role="status">{message}</p>}
    {error !== undefined && <div role="alert"><OperationErrorContent error={error} fallback={t('error')} /></div>}
    {!!pages && <div className="semantic-results">
      <ul>{results.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((match) => <li key={`${match.source}:${match.start_us}`}>
        <button type="button" disabled={locked} title={match.source} onClick={() => onSelect(match.source, match.start_us)}>
          {match.source.split(/[\\/]/).pop()} · {seconds(match.start_us / 1e6)}
        </button>
      </li>)}</ul>
      {pages > 1 && <div className="analysis-controls">
        <button type="button" onClick={() => setPage(page - 1)} disabled={page === 0}>{t('previous')}</button>
        <span>{t('page', { current: page + 1, total: pages })}</span>
        <button type="button" onClick={() => setPage(page + 1)} disabled={page + 1 === pages}>{t('next')}</button>
      </div>}
    </div>}
  </details>;
}
