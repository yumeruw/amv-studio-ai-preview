import { useEffect, useMemo, useRef, useState } from 'react';
import { useInterfaceLocalizer, useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { derushMessages } from './derushMessages';
import { analysisMessages } from './analysisMessages';
import { errorMessage, streamVideoThumbnails, type IndexedVideoSource, type ProjectDocument } from './projectApi';
import { queueTimelineThumbnailTask } from './timelineThumbnailQueue';
import { usePlayableMediaUrl } from './playableMedia';
import { normalizeMediaPath, readablePath } from './mediaImport';
import { shotFingerprints } from './studioVisualContext';
import { boardShots, duplicateGroups, features, unopenedSources, visualDistance,
  type BoardShot, type Features, type SceneLibrary, type ShotIndex } from './derushScenes';
import type { InsertShots, ShotRange } from './derushInsertion';
import './DerushBoard.css';

const PAGE_SIZE = 8;
const MAX_STILLS = PAGE_SIZE * 6;
const nameOf = (path: string) => path.split(/[\\/]/).pop() || path;
type Props = {
  enabled: boolean;
  busy: boolean;
  sessionId: string;
  source: string;
  selected: number | null;
  searchSelection: number;
  project?: ProjectDocument;
  indexes: ShotIndex[];
  library: IndexedVideoSource[];
  saved: SceneLibrary;
  onSave: (value: SceneLibrary) => void;
  onSelect: (source: string, index: number) => void;
  onOpen: (source: IndexedVideoSource) => void;
  onInsert?: InsertShots;
  onNotice: (text: string) => void;
};

function bySource(items: BoardShot[]) {
  const sources = new Map<string, BoardShot[]>();
  for (const item of items) {
    const group = sources.get(item.source) ?? [];
    group.push(item);
    sources.set(item.source, group);
  }
  return sources;
}

function useShotImages(shots: BoardShot[], sessionId: string, enabled: boolean) {
  // Keep a few recent pages locally. Reindexing the same path creates new
  // scene objects, so the previous file's stills cannot survive a replacement.
  const { session, cache } = useMemo(() => ({
    session: sessionId, cache: new Map<string, { scene: ShotRange; url: string }>(),
  }), [sessionId]);
  const [missing, setMissing] = useState(new Set<ShotRange>());
  const [, refresh] = useState(0);
  useEffect(() => {
    setMissing(previous => previous.size ? new Set() : previous);
    const pending = shots.filter(({ key, scene }) => {
      const hit = cache.get(key);
      if (hit?.scene !== scene) return true;
      cache.delete(key);
      cache.set(key, hit);
      return false;
    });
    if (!enabled || !pending.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      for (const [source, group] of bySource(pending)) {
        const update = (index: number, url: string | null) => {
          const item = group[index];
          if (signal.aborted || !item || cache.get(item.key)?.scene === item.scene) return;
          if (url) {
            cache.set(item.key, { scene: item.scene, url });
            if (cache.size > MAX_STILLS) cache.delete(cache.keys().next().value!);
            refresh(value => value + 1);
          } else {
            setMissing(current => current.has(item.scene) ? current : new Set(current).add(item.scene));
          }
        };
        const times = group.map(({ scene }) => (scene.start_us + scene.end_us) / 2e6);
        void queueTimelineThumbnailTask(() => streamVideoThumbnails(source, times, session, update, signal), () => 1, signal)
          .then(urls => urls.forEach((url, index) => update(index, url)))
          .catch(() => group.forEach((_, index) => update(index, null)));
      }
    }, 120);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [shots, session, enabled, cache]);
  const imageFor = ({ key, scene }: BoardShot) => {
    const hit = cache.get(key);
    return hit?.scene === scene ? hit.url : missing.has(scene) ? null : undefined;
  };
  const discard = ({ key, scene }: BoardShot) => {
    if (cache.get(key)?.scene !== scene) return;
    cache.delete(key);
    setMissing(current => new Set(current).add(scene));
  };
  return { imageFor, discard };
}

// Just one muted player, and only after the pointer has settled. The original
// thumbnail stays in place if WebView cannot decode this source.
function HoverShot({ shot, sessionId }: { shot: BoardShot; sessionId: string }) {
  const playback = usePlayableMediaUrl(shot.source, sessionId, true);
  const player = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  const [frame, setFrame] = useState<string>();
  const start = shot.scene.start_us / 1e6;
  const end = Math.min(shot.scene.end_us / 1e6, start + 4);
  useEffect(() => {
    if (unreadable) {
      // FFmpeg can still preview sources unsupported by the WebView, e.g.
      // some MKV files. Use the same cancellable queue as the still frames.
      const controller = new AbortController();
      const { signal } = controller;
      const times = Array.from({ length: 8 }, (_, index) => start + (end - start) * (index + 0.5) / 8);
      let timer: number | undefined;
      void queueTimelineThumbnailTask(() => streamVideoThumbnails(shot.source, times, sessionId, () => {}, signal), () => 1, signal)
        .then(images => {
          const usable = images.filter((value): value is string => Boolean(value));
          if (signal.aborted || !usable.length) return;
          let cursor = 0;
          setFrame(usable[0]);
          timer = window.setInterval(() => setFrame(usable[++cursor % usable.length]), 150);
        }).catch(() => undefined);
      return () => { controller.abort(); window.clearInterval(timer); };
    }
    const video = player.current;
    if (!video) return;
    const tick = window.setInterval(() => {
      if (video.currentTime >= end || video.ended) {
        video.currentTime = start;
        if (video.paused) void video.play().catch(() => setPlaying(false));
      }
    }, 40);
    return () => {
      window.clearInterval(tick);
      video.pause();
      if (!video.isConnected) {
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [start, end, playback?.url, unreadable, shot.source, sessionId]);
  if (unreadable) return frame ? <img className="derush-hover-frame" src={frame} alt="" /> : null;
  if (!playback?.url) return null;
  return <video aria-hidden="true" muted playsInline src={playback.url} ref={player}
    style={{ opacity: playing ? 1 : 0 }} onError={() => setUnreadable(true)}
    onLoadedMetadata={({ currentTarget: video }) => {
      video.currentTime = start;
      void video.play().catch(() => setPlaying(false));
    }}
    onPlaying={() => setPlaying(true)} />;
}

function ShotCard({ item, image, selected, order, favorite, group, sessionId, enabled, previewEnabled, showName, onSelect, onCheck, onFavorite, onImageError }: {
  item: BoardShot; image?: string | null; selected: boolean; order: number; favorite: boolean;
  group?: number; sessionId: string; enabled: boolean; previewEnabled: boolean; showName: boolean;
  onSelect: () => void; onCheck: (range: boolean) => void; onFavorite: () => void; onImageError: () => void;
}) {
  const { t: ui, seconds, number } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const { t } = useMemo(() => createLocalizer(locale, derushMessages), [locale]);
  const [over, setOver] = useState(false);
  const [preview, setPreview] = useState(false);
  useEffect(() => {
    if (!previewEnabled || !over || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setTimeout(() => setPreview(true), 280);
    return () => { window.clearTimeout(timer); setPreview(false); };
  }, [previewEnabled, over]);
  const { scene, index } = item;
  const values = { number: index + 1 };
  const favoriteText = t(favorite ? 'unfavorite' : 'favorite', values);
  return <article className="derush-card" data-checked={order > 0} title={readablePath(item.source)}
    onPointerEnter={event => { if (event.pointerType !== 'touch') setOver(true); }} onPointerLeave={() => setOver(false)}>
    <button type="button" disabled={!enabled} aria-pressed={selected} onClick={event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) onCheck(event.shiftKey);
      else onSelect();
    }}>
      <span className="derush-picture">
        {image ? <img src={image} alt="" onError={onImageError} />
          : <span className="analysis-thumbnail-placeholder">{image === null && ui('previewUnavailable')}</span>}
        {preview && previewEnabled && <HoverShot shot={item} sessionId={sessionId} />}
      </span>
      <strong>{ui('shot')} {number(index + 1)} · {seconds((scene.end_us - scene.start_us) / 1e6)}</strong>
      {showName && <span className="derush-card-source">{nameOf(item.source)}</span>}
      <span>{seconds(scene.start_us / 1e6)} – {seconds(scene.end_us / 1e6)}</span>
      {group && <span className="derush-family">{t('group', { n: group })}</span>}
      {item.used && <span className="derush-used">{t('usedBadge')}</span>}
    </button>
    <label className="derush-pick" title={t('select', values)}>
      <input type="checkbox" disabled={!enabled} checked={order > 0} aria-label={t('select', values)}
        onChange={event => onCheck((event.nativeEvent as MouseEvent).shiftKey)} />
      <span aria-hidden="true">{order || ''}</span>
    </label>
    <label className="derush-star" title={favoriteText}>
      <input type="checkbox" disabled={!enabled} checked={favorite} aria-label={favoriteText} onChange={onFavorite} />
      <span aria-hidden="true">{favorite ? '★' : '☆'}</span>
    </label>
  </article>;
}

function useComparison(shots: BoardShot[], sessionId: string, enabled: boolean) {
  // Publish one new snapshot per pass, including partial results on cancel.
  // Progress ticks should never re-sort the entire collection.
  const [snapshot, publish] = useState(() => ({ cache: new WeakMap<ShotRange, Features>() }));
  const [progress, setProgress] = useState<number>();
  const [skipped, setSkipped] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    setSkipped(false);
    return () => { controller.current?.abort(); };
  }, [enabled, sessionId, shots]);
  const remaining = useMemo(() => enabled ? shots.filter(item => !features(item.scene, snapshot.cache).length) : [],
    [shots, snapshot, enabled]);
  const compare = async () => {
    if (controller.current || !enabled) return;
    const task = new AbortController();
    controller.current = task;
    const signal = task.signal;
    const { cache } = snapshot;
    let done = shots.length - remaining.length;
    setProgress(done);
    setSkipped(false);
    const finish = () => {
      if (controller.current !== task) return;
      controller.current = null;
      setProgress(undefined);
      publish({ cache });
    };
    // A native decoder may still be unwinding. Release the controls now and
    // ignore any response belonging to the cancelled pass.
    signal.addEventListener('abort', finish, { once: true });
    try {
      for (const [source, pending] of bySource(remaining)) {
        for (let cursor = 0; cursor < pending.length && !signal.aborted; cursor += 4) {
          const items = pending.slice(cursor, cursor + 4);
          const times = items.flatMap(({ scene }) => [0.25, 0.75].map(at =>
            (scene.start_us + at * (scene.end_us - scene.start_us)) / 1e6));
          const hashes = await queueTimelineThumbnailTask(() =>
            streamVideoThumbnails(source, times, sessionId, () => {}, signal, true), () => -1, signal)
            .catch(() => null);
          if (signal.aborted) return;
          if (!hashes) {
            setSkipped(true);
            break; // an unreadable source must not starve the next video
          }
          items.forEach((item, index) => {
            const values = hashes.slice(index * 2, index * 2 + 2).filter((v): v is string => !!v && /^[a-f0-9]{16}$/i.test(v));
            if (values.length) cache.set(item.scene, shotFingerprints({ samples: values.length, artifact: null, tags: [], fingerprints: values }));
            else setSkipped(true);
          });
          done += items.filter(item => cache.has(item.scene)).length;
          setProgress(done);
        }
      }
    } catch { if (!signal.aborted) setSkipped(true); }
    finally {
      signal.removeEventListener('abort', finish);
      finish();
    }
  };
  return { snapshot, remaining, skipped, compare, progress, stop: () => controller.current?.abort() };
}

export default function DerushBoard({ enabled, busy, sessionId, source, selected, searchSelection, project, indexes, library,
  saved, onSave, onSelect, onOpen, onInsert, onNotice }: Props) {
  const { t: ui } = useInterfaceLocalizer();
  const { locale } = useLocale();
  const { t, count, number, seconds } = useMemo(() => createLocalizer(locale, derushMessages), [locale]);
  const { count: shotCount } = useMemo(() => createLocalizer(locale, analysisMessages), [locale]);
  const [view, setView] = useState('current');
  const [usage, setUsage] = useState('all');
  const [page, setPage] = useState(0);
  const revealed = useRef<{ key: string; view: string; usage: string; search: number }>(undefined);
  const [checked, setChecked] = useState(new Map<string, string>());
  const [reference, setReference] = useState('');
  const [collection, setCollection] = useState('');
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  // A new batch entry must not materialize every shot in previously opened
  // videos. Include any other videos the user has checked for a group edit.
  const current = enabled && view === 'current' ? indexes.find(item => item.source === source) : undefined;
  const checkedElsewhere = enabled && view === 'current' && [...checked.values()].some(path => path !== source);
  const all = enabled && (view !== 'current' || checkedElsewhere) ? indexes : undefined;
  const subset = checkedElsewhere ? checked : undefined;
  const shots = useMemo(() => {
    if (!all) return current ? boardShots([current], project) : [];
    if (!subset) return boardShots(all, project);
    const needed = new Set(subset.values());
    return boardShots(all.filter(entry => entry === current || needed.has(entry.source)), project);
  }, [current, all, subset, project]);
  const lookup = useMemo(() => new Map(shots.map(item => [item.key, item])), [shots]);
  const active = useMemo(() => shots.find(item => item.source === source && item.index === selected), [shots, source, selected]);
  const picked = useMemo(() => [...checked.keys()].flatMap(key => lookup.get(key) ?? []), [checked, lookup]);
  const pickedLength = useMemo(() => picked.reduce((sum, { scene }) =>
    sum + scene.end_us - scene.start_us, 0) / 1e6, [picked]);
  const orders = useMemo(() => new Map(picked.map((item, index) => [item.key, index + 1])), [picked]);
  const favorites = useMemo(() => new Set(saved.favorites), [saved]);
  const currentCollection = saved.collections.find(item => 'collection:' + item.name === view);
  const destination = saved.collections.find(item => item.name === (collection || newName.trim()));
  const canAdd = useMemo(() => {
    if (!destination) return Boolean(newName.trim() && !collection);
    const present = new Set(destination.keys);
    return picked.some(item => !present.has(item.key));
  }, [collection, destination, newName, picked]);
  const savedKeys = view === 'favorites' ? saved.favorites : currentCollection?.keys;
  const unopened = useMemo(() => {
    if (!savedKeys) return [];
    const need = unopenedSources(savedKeys, shots);
    return library.filter(item => item.authorized && item.status === 'ready' && !item.retired && need.has(normalizeMediaPath(item.source)));
  }, [savedKeys, shots, library]);
  const ref = lookup.get(reference);
  const comparing = view === 'duplicates' || view === 'similar';
  const { snapshot, remaining, skipped, compare, progress, stop } = useComparison(shots, sessionId, enabled && comparing && !busy);
  const [groups, setGroups] = useState<BoardShot[][]>([]);
  const [grouping, setGrouping] = useState(false);
  useEffect(() => {
    setGroups(current => current.length ? [] : current);
    if (!enabled || view !== 'duplicates' || busy) { setGrouping(false); return; }
    const controller = new AbortController();
    setGrouping(true);
    void duplicateGroups(shots, snapshot.cache, controller.signal).then(result => {
      if (!controller.signal.aborted) { setGroups(result); setGrouping(false); }
    });
    return () => controller.abort();
  }, [view, shots, snapshot, enabled, busy]);
  const families = useMemo(() => new Map(groups.flatMap((group, i) => group.map(item => [item.key, i + 1] as const))), [groups]);
  const selectedRows = view === 'selection' ? picked : undefined;
  const rows = useMemo(() => {
    let rows = shots;
    if (view === 'current') rows = shots.filter(item => item.source === source);
    if (savedKeys) rows = savedKeys.flatMap(key => lookup.get(key) ?? []);
    if (selectedRows) rows = selectedRows;
    if (view === 'duplicates') rows = groups.flat();
    if (view === 'similar') {
      const { cache } = snapshot;
      const match = ref ? features(ref.scene, cache) : [];
      rows = !match.length ? [] : shots.filter(item => item !== ref)
        .map(item => ({ item, distance: visualDistance(match, features(item.scene, cache)) }))
        .filter(item => Number.isFinite(item.distance)).sort((a, b) => a.distance - b.distance).map(pair => pair.item);
    }
    return rows;
  }, [view, savedKeys, lookup, selectedRows, source, ref, snapshot, shots, groups]);
  const filtered = useMemo(() => usage === 'all' || !project ? rows : rows.filter(item => item.used === (usage === 'used')),
    [rows, usage, project]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const shown = Math.min(page, pages - 1);
  const visible = useMemo(() => filtered.slice(shown * PAGE_SIZE, (shown + 1) * PAGE_SIZE), [shown, filtered]);
  const { imageFor, discard } = useShotImages(visible, sessionId, enabled && !busy);
  const changeView = (value: string) => {
    setView(value);
    setPage(0);
    if (value === 'similar') setReference(active?.key ?? '');
  };
  // Reveal even a second click on the same search match. Preserve the current
  // filter whenever it contains that shot, otherwise open its source page.
  useEffect(() => {
    if (!active) return;
    // Rebuilding cards after switching tabs or refreshing the catalogue
    // does not mean the user asked to jump back to the playing shot.
    const previous = revealed.current;
    const requested = searchSelection !== (previous?.search ?? 0);
    if (!requested && previous?.key === active.key && previous.view === view && previous.usage === usage) return;
    revealed.current = { key: active.key, view, usage, search: searchSelection };
    const position = filtered.indexOf(active);
    if (requested && position < 0) {
      setView('current');
      setUsage('all');
      setPage(Math.floor(active.index / PAGE_SIZE));
    } else if (position >= 0 && (requested || view === 'current')) {
      setPage(Math.floor(position / PAGE_SIZE));
    }
  }, [active, filtered, view, usage, searchSelection]);
  useEffect(() => {
    if (enabled && view === 'similar' && !ref) {
      setView('current');
      setPage(0);
    }
    if (!project) setUsage('all');
  }, [enabled, view, ref, project]);
  const assign = (remove: boolean) => {
    const name = remove ? currentCollection?.name : collection || newName.trim();
    if (!name || !picked.length || (!remove && !canAdd)) return;
    const existing = saved.collections.find(item => item.name === name);
    const next = existing ? saved.collections.map(item => item !== existing ? item : {
      name, keys: remove ? item.keys.filter(key => !orders.has(key)) : [...new Set([...item.keys, ...orders.keys()])],
    }) : [...saved.collections, { name, keys: [...orders.keys()] }];
    onSave({ ...saved, collections: next });
    setNewName('');
    setCollection('');
    setChecked(new Map());
    changeView('collection:' + name);
  };
  const insert = async () => {
    if (!onInsert || !picked.length || busy || adding) return;
    setAdding(true);
    onNotice('');
    try {
      const [first, ...following] = picked.map(item => ({ source: item.path, scene: item.scene }));
      await onInsert(first!.source, first!.scene, following);
      onNotice(count('insertedOne', 'insertedMany', picked.length));
      setChecked(new Map());
      if (view === 'selection') changeView('current');
    } catch (cause) { onNotice(errorMessage(cause, ui('insertFailed'))); }
    finally { setAdding(false); }
  };
  const locked = !enabled || busy || adding;
  const checkShot = (shot: BoardShot, range: boolean) => {
    if (!enabled || adding) return;
    setChecked(current => {
      const next = new Map(current);
      if (range && current.size) {
        const last = [...current.keys()][current.size - 1];
        const anchor = filtered.findIndex(item => item.key === last);
        const target = filtered.indexOf(shot);
        if (anchor >= 0 && target >= 0 && anchor !== target) {
          const selection = filtered.slice(Math.min(anchor, target), Math.max(anchor, target) + 1);
          if (target < anchor) selection.reverse();
          for (const item of selection) next.set(item.key, item.source);
          return next;
        }
      }
      if (!next.delete(shot.key)) next.set(shot.key, shot.source);
      return next;
    });
  };
  if (!enabled || (!indexes.length && !saved.favorites.length && !saved.collections.length)) return null;
  const fromReference = view === 'similar' && ref === active;
  return <section className="derush-board" aria-label={t('board')}>
    <div className="analysis-controls derush-board-bar">
      <label>{t('view')} <select value={view} className="derush-board-view" onChange={event => changeView(event.target.value)}>
        <option value="current">{t('current')}</option>
        <option value="opened">{t('opened')}</option>
        <option value="favorites">{t('favorites')} · {number(saved.favorites.length)}</option>
        <option value="selection">{t('selection')} · {number(picked.length)}</option>
        <option value="duplicates">{t('duplicates')}</option>
        <option value="similar" disabled={!active}>{t('similar')}</option>
        {!!saved.collections.length && <optgroup label={t('collections')}>
          {saved.collections.map(({ name, keys }) => <option value={'collection:' + name} key={name}>{name} · {number(keys.length)}</option>)}
        </optgroup>}
      </select></label>
      {project && <label>{t('usage')} <select className="derush-board-usage" value={usage}
        onChange={event => { setUsage(event.target.value); setPage(0); }}>
        {(['all', 'used', 'unused'] as const).map(item => <option value={item} key={item}>{t(item)}</option>)}
      </select></label>}
      {active && <button type="button" className="derush-similar" aria-pressed={fromReference}
        onClick={() => changeView(fromReference ? 'current' : 'similar')}>{t(fromReference ? 'back' : 'similar')}</button>}
      {currentCollection && !currentCollection.keys.length && <button type="button" onClick={() => {
        onSave({ ...saved, collections: saved.collections.filter(item => item !== currentCollection) });
        changeView('current');
      }}>{t('deleteEmpty')}</button>}
    </div>
    {!!unopened.length && <div className="analysis-controls">
      {unopened.slice(0, 8).map(item => <button key={item.source} type="button" title={readablePath(item.source)} disabled={locked}
        onClick={() => onOpen(item)}>{t('open', { source: nameOf(item.source) })}</button>)}
    </div>}
    {savedKeys && savedKeys.some(key => !lookup.has(key)) && !unopened.length && <p>{t('offline')}</p>}
    {comparing && <div className="analysis-controls derush-compare">
      <span>{view === 'similar' && ref ? t('similarTo', { number: ref.index + 1, source: nameOf(ref.source) })
        : count('groupOne', 'groupMany', groups.length) + ' · ' + t('how')}</span>
      <span role="status">{busy ? t('paused') : t('compared', { done: progress ?? shots.length - remaining.length, total: shots.length })}</span>
      {progress !== undefined ? <button type="button" onClick={stop}>{ui('cancel')}</button>
        : !!remaining.length && <button className="derush-compare-start" type="button" disabled={locked}
          onClick={() => void compare()}>{count('compareOne', 'compareMany', remaining.length)}</button>}
      {grouping && <progress aria-label={t('duplicates')} />}
      {skipped && !!remaining.length && <span>{t('skipped')}</span>}
    </div>}
    <div className="analysis-controls derush-board-pages">
      <button type="button" disabled={!visible.length || adding || visible.every(item => checked.has(item.key))}
        onClick={() => {
          const next = new Map(checked);
          for (const item of visible) next.set(item.key, item.source);
          setChecked(next);
        }}>{t('page')}</button>
      {pages > 1 && <div className="derush-pagination">
        <button type="button" aria-label={ui('previousPage')} title={ui('previousPage')} disabled={!shown}
          onClick={() => setPage(shown - 1)} />
        <label>{t('pageLabel')}
          <input type="number" key={shown} min={1} max={pages} defaultValue={shown + 1}
            aria-label={t('jumpToPage')} onFocus={event => event.currentTarget.select()}
            onBlur={event => {
              const input = event.currentTarget;
              if (!input.value || !input.validity.valid) input.value = String(shown + 1);
              else setPage(input.valueAsNumber - 1);
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') event.currentTarget.value = String(shown + 1);
              if (event.key === 'Enter' || event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.blur();
              }
            }} />
          / {number(pages)}
        </label>
        <button type="button" aria-label={ui('nextPage')} title={ui('nextPage')} disabled={shown + 1 >= pages}
          onClick={() => setPage(shown + 1)} />
      </div>}
      {!!filtered.length && <span className="derush-results-count">{shotCount('shotOne', 'shotOther', filtered.length)}</span>}
    </div>
    {!!picked.length && <div className="derush-selected">
      <div className="analysis-controls">
        <button className="derush-check-clear" type="button" disabled={adding} onClick={() => {
          setChecked(new Map());
          if (view === 'selection') changeView('current');
        }}>{t('clear')} · {number(picked.length)}</button>
        <span title={t('selectedLength')}>{seconds(pickedLength)}</span>
        {onInsert && <button className="studio-primary derush-insert-many" type="button" title={t('insertHint')} disabled={locked}
          onClick={() => void insert()}>{count('insertOne', 'insertMany', picked.length)}</button>}
      </div>
      <details className="derush-collections" open={!onInsert || !!currentCollection}>
        <summary>{t('collections')}</summary>
        <div className="analysis-controls derush-assign">
          <select aria-label={t('collections')} value={collection} onChange={event => setCollection(event.target.value)}>
            <option value="">{t('newCollection')}</option>
            {saved.collections.map(({ name }) => <option value={name} key={name}>{name}</option>)}
          </select>
          {!collection && <input value={newName} maxLength={70} aria-label={t('collectionName')} placeholder={t('collectionName')}
            onKeyDown={event => { if (event.key === 'Enter' && !locked) { event.preventDefault(); assign(false); } }}
            onChange={event => setNewName(event.target.value)} />}
          <button type="button" className="derush-add-collection" disabled={locked || !canAdd}
            onClick={() => assign(false)}>{t(destination && !canAdd ? 'alreadySaved' : 'add')}</button>
          {currentCollection && <button type="button" disabled={locked || !currentCollection.keys.some(key => orders.has(key))}
            onClick={() => assign(true)}>{t('remove')}</button>}
        </div>
      </details>
    </div>}
    {busy && visible.some(item => !imageFor(item)) && <p>{t('waitingStills')}</p>}
    {!visible.length && !unopened.length && !busy && !grouping && !savedKeys?.length &&
      !rows.length && !remaining.length && <div className="analysis-controls derush-empty">
        <span>{t(view === 'selection' ? 'emptySelection' : view === 'favorites' ? 'emptyFavorites' : 'empty')}</span>
        {view !== 'current' && indexes.some(item => item.source === source) &&
          !fromReference && <button type="button" onClick={() => changeView('current')}>{t('back')}</button>}
      </div>}
    {!visible.length && !!rows.length && <div className="analysis-controls derush-empty">
      <span>{t('noMatches')}</span>
      <button type="button" onClick={() => { setUsage('all'); setPage(0); }}>{t('resetUsage')}</button>
    </div>}
    <div className="analysis-shot-grid">
      {visible.map(item => <ShotCard key={item.key} item={item} image={imageFor(item)} onImageError={() => discard(item)}
        selected={item.key === active?.key} order={orders.get(item.key) ?? 0} favorite={favorites.has(item.key)}
        group={families.get(item.key)} showName={view !== 'current'} sessionId={sessionId} enabled={!adding} previewEnabled={!locked}
        onSelect={() => onSelect(item.source, item.index)}
        onCheck={range => checkShot(item, range)}
        onFavorite={() => onSave({ ...saved, favorites: favorites.has(item.key)
          ? saved.favorites.filter(key => key !== item.key) : [...saved.favorites, item.key] })} />)}
    </div>
  </section>;
}
