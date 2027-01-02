import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { applyReplacements, compatibility, fileName, findMatches, sourceEnds, studioPaths } from './mediaRelink';
import { readStudioProjectState } from './studioProjectState';
import { normalizeMediaPath } from './mediaImport';
import {
  clearRelinkCandidates, confirmRelinkMedia, pickRelinkFolder, pickSessionMedia, verifyRelinkMedia,
  type MediaReference, type ProjectDocument, type RelinkScan,
} from './projectApi';
import './RelinkMediaDialog.css';

type Props = {
  project: ProjectDocument;
  sessionId: string;
  projectPath: string;
  studioPathsRef: React.RefObject<(() => Set<string>) | null>;
  extensions: string[];
  onApply: (next: ProjectDocument) => boolean;
  onClose: () => void;
};
type Check = {
  candidate?: MediaReference;
  version?: string;
  issue?: ReturnType<typeof compatibility> | 'relinkUnknown' | 'relinkChanged' | 'relinkDuplicate' | 'relinkStudioConflict';
};
const PAGE = 24;
const readable = (path: string) => path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');

export default function RelinkMediaDialog({ project, projectPath, sessionId, studioPathsRef, extensions, onApply, onClose }: Props) {
  const ui = useInterfaceText();
  const { locale } = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const alive = useRef(false);
  const stop = useRef(false);
  const missing = useMemo(() => project.media.filter(m => m.missing), [project]);
  function reservedPaths() {
    const paths = studioPaths(project, readStudioProjectState(projectPath, project.fps, project.media));
    studioPathsRef.current?.().forEach(path => paths.add(path));
    return paths;
  }
  const [scan, setScan] = useState<RelinkScan | null>(null);
  const matches = useMemo(() => findMatches(missing, scan ?? { id: '', paths: [], incomplete: false }), [missing, scan]);
  const [recursive, setRecursive] = useState(false);
  const [page, setPage] = useState(0);
  const [choices, setChoices] = useState(new Map<string, string>());
  const [checks, setChecks] = useState(new Map<string, Check>());
  const [accepted, setAccepted] = useState(new Set<string>());
  const [busy, setBusy] = useState<'picker' | 'checking' | 'stopping' | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const node = dialog.current!;
    alive.current = true;
    node.showModal();
    return () => { alive.current = false; stop.current = true; node.close(); };
  }, []);
  useEffect(() => () => {
    if (scan) void clearRelinkCandidates(sessionId, scan.id).catch(() => undefined);
  }, [sessionId, scan]);
  useLayoutEffect(() => { list.current?.scrollTo(0, 0); }, [page, scan]);

  function choose(id: string, path: string) {
    setError('');
    const next = new Map(choices);
    if (path) next.set(id, path);
    else next.delete(id);
    setChoices(next);
    const results = new Map(checks);
    results.delete(id);
    setChecks(results);
    const selected = new Set(accepted);
    selected.delete(id);
    setAccepted(selected);
  }

  async function pick(item?: MediaReference) {
    if (busy) return;
    setBusy('picker');
    setError('');
    try {
      if (item) {
        const [path] = await pickSessionMedia(sessionId, ui('relinkNamedFile', { name: item.name }), ui('allMedia'), extensions, false);
        if (alive.current && path) choose(item.id, path);
        return;
      }
      const result = await pickRelinkFolder(sessionId, [...new Set(missing.map(m => fileName(m.path)))], recursive, locale);
      if (!result) return;
      if (!alive.current) {
        await clearRelinkCandidates(sessionId, result.id);
        return;
      }
      const suggestions = new Map<string, string>();
      for (const { media, suggested } of findMatches(missing, result)) {
        if (suggested) suggestions.set(media.id, suggested);
      }
      setScan(result);
      setChoices(suggestions);
      setChecks(new Map());
      setAccepted(new Set());
      setPage(0);
    } catch {
      if (alive.current) setError(ui(item ? 'relinkUnknown' : 'relinkFailed'));
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  async function check() {
    if (busy || !choices.size) return;
    stop.current = false;
    setBusy('checking');
    setProgress(0);
    setError('');
    setChecks(new Map());
    setAccepted(new Set());
    const results = new Map<string, Check>();
    const selected = new Set<string>();
    const ends = sourceEnds(project);
    const reserved = reservedPaths();
    const jobs = missing.filter(m => choices.has(m.id));
    const paths = new Set(scan?.paths);
    const used = new Map(project.media.map(m => [normalizeMediaPath(m.path), m.id]));
    const duplicates = new Set<string>();
    for (const [id, path] of choices) {
      const key = normalizeMediaPath(path);
      if (used.has(key) && used.get(key) !== id) duplicates.add(key);
      used.set(key, id);
    }
    let cursor = 0;
    async function worker() {
      while (!stop.current && cursor < jobs.length) {
        const media = jobs[cursor++]!;
        const path = choices.get(media.id)!;
        const key = normalizeMediaPath(path);
        if (duplicates.has(key)) {
          results.set(media.id, { issue: 'relinkDuplicate' });
        } else if (reserved.has(key) && key !== normalizeMediaPath(media.path)) {
          results.set(media.id, { issue: 'relinkStudioConflict' });
        } else {
          try {
            const { reference: candidate, version } = await verifyRelinkMedia(sessionId, scan && paths.has(path) ? scan.id : null, path);
            const issue = compatibility(media, candidate, ends.get(media.id.toLowerCase()));
            results.set(media.id, { candidate: !issue || issue === 'relinkDifferent' ? candidate : undefined, issue, version });
            if (!issue && (!checks.get(media.id)?.candidate || accepted.has(media.id))) selected.add(media.id);
          } catch (cause) {
            results.set(media.id, { issue: String(cause) === 'storagePlanChanged' ? 'relinkChanged' : 'relinkUnknown' });
          }
        }
        if (alive.current) setProgress(results.size);
      }
    }
    await Promise.all([worker(), worker()]);
    if (!alive.current) return;
    setChecks(results);
    setAccepted(selected);
    setBusy(null);
    const issue = matches.findIndex(({ media }) => results.get(media.id)?.issue);
    if (issue >= 0) setPage(Math.floor(issue / PAGE));
  }

  async function apply() {
    if (busy) return;
    setBusy('picker');
    try {
      const confirmed = new Map<string, MediaReference>();
      const versions: [string, string][] = [];
      for (const id of accepted) {
        const result = checks.get(id);
        if (!result?.candidate || !result.version) throw new Error('relinkChanged');
        confirmed.set(id, result.candidate);
        versions.push([result.candidate.path, result.version]);
      }
      await confirmRelinkMedia(sessionId, versions);
      if (!alive.current) return;
      if (!confirmed.size || !onApply(applyReplacements(project, confirmed, reservedPaths()))) setError(ui('relinkChanged'));
    } catch (cause) {
      const key = cause instanceof Error ? cause.message : '';
      setError(ui(key === 'relinkDuplicate' || key === 'relinkStudioConflict' ? key : 'relinkChanged'));
    } finally {
      if (alive.current) setBusy(null);
    }
  }

  function cancel() {
    if (busy === 'checking') {
      stop.current = true;
      setBusy('stopping');
    } else if (!busy) onClose();
  }

  const checking = busy === 'checking' || busy === 'stopping';
  return <dialog ref={dialog} className="relink-dialog" aria-labelledby="relink-title"
    onCancel={e => { e.preventDefault(); cancel(); }} onKeyDown={e => e.stopPropagation()}>
    <header>
      <h2 id="relink-title">{ui('relinkTitle')}</h2>
      <p>{ui('relinkHint')}</p>
      <div className="relink-tools">
        <button disabled={!!busy} onClick={() => void pick()}>{ui('relinkFolder')}</button>
        <label><input type="checkbox" disabled={!!busy} checked={recursive} onChange={e => setRecursive(e.target.checked)} />{ui('relinkSubfolders')}</label>
      </div>
      {scan?.incomplete && <p className="relink-warning" role="status">{ui('relinkPartial')}</p>}
    </header>
    <div className="relink-list" ref={list}>
      {matches.slice(page * PAGE, (page + 1) * PAGE).map(({ media, paths, suggested }) => {
        const path = choices.get(media.id);
        const result = checks.get(media.id);
        const label = ui('relinkNamedFile', { name: media.name });
        return <div key={media.id} className="relink-row">
          <div className="relink-details">
            <strong>{media.name}</strong>
            <span title={readable(media.path)}>{readable(media.path)}</span>
            {paths.length > 0 && (!path || path !== suggested)
              ? <select aria-label={label} disabled={!!busy} value={path ?? ''} onChange={e => choose(media.id, e.target.value)}>
                <option value="">{ui('relinkPick')}</option>
                {path && !paths.includes(path) && <option value={path}>{readable(path)}</option>}
                {paths.map(p => <option key={p} value={p}>{readable(p)}</option>)}
              </select> : !path && scan && <span className="relink-warning">{ui('relinkAbsent')}</span>}
            {path && <div className="relink-new-path">
              <span>→ {readable(path)}</span>
              <button type="button" disabled={!!busy} aria-label={ui('relinkClear', { name: media.name })}
                title={ui('relinkClear', { name: media.name })} onClick={() => choose(media.id, '')}>×</button>
            </div>}
            {result && <label className={result.issue ? 'relink-warning' : 'relink-ok'}>
              {result.candidate && <input type="checkbox" disabled={!!busy} aria-label={media.name} checked={accepted.has(media.id)}
                onChange={e => {
                  const selected = new Set(accepted);
                  if (e.target.checked) selected.add(media.id);
                  else selected.delete(media.id);
                  setAccepted(selected);
                  setError('');
                }} />}
              {ui(result.issue ?? 'relinkChecked')}
            </label>}
          </div>
          <button aria-label={label} disabled={!!busy} onClick={() => void pick(media)}>{ui('relinkFile')}</button>
        </div>;
      })}
    </div>
    {missing.length > PAGE && <nav>
      <button disabled={!page} onClick={() => setPage(page - 1)}>{ui('relinkPrevious')}</button>
      {page + 1} / {Math.ceil(missing.length / PAGE)}
      <button disabled={(page + 1) * PAGE >= missing.length} onClick={() => setPage(page + 1)}>{ui('relinkNext')}</button>
    </nav>}
    <footer>
      {error && <p role="alert" className="relink-warning">{error}</p>}
      <p role="status">{checking ? ui('relinkPending', { done: progress, count: choices.size }) : ui('relinkReview')}</p>
      <div className="relink-tools">
        <button disabled={busy === 'picker' || busy === 'stopping'} onClick={cancel}>{ui(checking ? 'relinkStop' : 'cancel')}</button>
        <button className={!checks.size ? 'relink-primary' : ''} disabled={!!busy || !choices.size} onClick={() => void check()}>{ui('relinkStart', { count: choices.size })}</button>
        <button className="relink-primary" disabled={!!busy || !accepted.size} onClick={apply}>{ui('relinkConfirm', { count: accepted.size })}</button>
      </div>
    </footer>
  </dialog>;
}
