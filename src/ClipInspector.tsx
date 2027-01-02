import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { clipInspectorMessages } from './clipInspectorMessages';
import {
  clipContains, clipStart, createTransformPreview, editClip, fillZoom, inspectClip, neutralTransform, transformBounds,
  type TransformPreview,
} from './clipTransform';
import type { ClipTransform, ProjectDocument } from './projectApi';
import type { TimelineMonitorClock } from './timelineMonitorClock';
import './ClipInspector.css';

type Selection = NonNullable<ReturnType<typeof inspectClip>>;
type Options = {
  project: ProjectDocument | null;
  selectedId?: string;
  sessionId?: string;
  frame: RefObject<HTMLDivElement | null>;
  clock: TimelineMonitorClock;
  canvasRatio: number;
  montage: boolean;
  playing: boolean;
  editable: boolean;
  show: (time: number) => void;
  commit: (next: ProjectDocument) => boolean;
};

function useText() {
  const { locale } = useLocale();
  return useMemo(() => createLocalizer(locale, clipInspectorMessages).t, [locale]);
}

export function useClipInspector(options: Options) {
  const t = useText();
  const { project, selectedId, sessionId, montage, clock, show } = options;
  const [open, setOpen] = useState(false);
  const [preview] = useState(createTransformPreview);
  const selection = useMemo(() => project && selectedId ? inspectClip(project, selectedId) : undefined, [project, selectedId]);
  const canInspect = Boolean(selection && sessionId);
  const inspectorOpen = canInspect && montage && open;
  useEffect(() => { setOpen(false); }, [sessionId]);
  const toggleInspector = () => {
    if (!selection || !canInspect) return;
    if (!inspectorOpen) {
      const time = clock.getSnapshot();
      show(clipContains(selection.clip, time) ? time : clipStart(selection.clip));
    }
    setOpen(!inspectorOpen);
  };
  const inspectorLabel = t('inspector');
  const inspectorHint = t(canInspect ? 'inspector' : 'choose');
  const inspectorPanel = inspectorOpen && selection && project
    ? <ClipInspector {...options} key={selection.clip.id} project={project} selection={selection} preview={preview}
      close={() => setOpen(false)} /> : null;
  return { canInspect, inspectorOpen, toggleInspector, inspectorLabel, inspectorHint, inspectorPanel, transformPreview: preview };
}

function NumberField({ title, value, min, max, unit, commit }: {
  title: string; value: number; min: number; max: number; unit: string; commit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const cancel = useRef(false);
  return <label className="clip-value">
    <input type="number" aria-label={title} min={min} max={max} step="any"
      value={draft ?? Number(value.toFixed(2))}
      onChange={event => setDraft(event.currentTarget.value)}
      onBlur={() => {
        if (!cancel.current && draft && Number.isFinite(Number(draft))) {
          commit(Math.max(min, Math.min(max, Number(draft))));
        }
        cancel.current = false;
        setDraft(undefined);
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          cancel.current = event.key === 'Escape';
          event.currentTarget.blur();
        }
      }} />
    <span>{unit}</span>
  </label>;
}

type Props = Options & {
  project: ProjectDocument;
  selection: Selection;
  preview: TransformPreview;
  close: () => void;
};

function ClipInspector({ project, selection, frame, clock, canvasRatio, editable, playing, show, commit, preview, close }: Props) {
  const { clip, track, media } = selection;
  const t = useText();
  const draft = useSyncExternalStore(preview.subscribe, preview.read);
  const saved = clip.transform ?? neutralTransform;
  const value = draft?.clip === clip ? draft.transform : saved;
  const [error, setError] = useState('');
  const [ratio, setRatio] = useState(0);
  const drag = useRef<{ x: number; y: number; origin: ClipTransform } | null>(null);
  const visible = useSyncExternalStore(clock.subscribe, () => clipContains(clip, clock.getSnapshot()));
  const available = editable && !track.locked;
  useLayoutEffect(() => {
    setError('');
    drag.current = null;
    return () => preview.write();
  }, [clip, preview]);
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const readSize = () => {
      const layer = node.querySelector<HTMLVideoElement | HTMLImageElement>(`[data-montage-clip="${CSS.escape(clip.id)}"]`);
      const width = layer instanceof HTMLVideoElement ? layer.videoWidth : layer?.naturalWidth;
      const height = layer instanceof HTMLVideoElement ? layer.videoHeight : layer?.naturalHeight;
      setRatio(width && height ? width / height : 0);
    };
    readSize();
    node.addEventListener('load', readSize, true);
    node.addEventListener('loadedmetadata', readSize, true);
    return () => {
      node.removeEventListener('load', readSize, true);
      node.removeEventListener('loadedmetadata', readSize, true);
    };
  }, [frame, clip.id, media.path, visible]);
  const write = (change: Parameters<typeof editClip>[2]) => {
    preview.write();
    if (!available) return;
    const result = editClip(project, clip.id, change);
    if ('error' in result) return setError(t(result.error));
    setError('');
    if (result.project === project) return;
    if (!commit(result.project)) return setError(t('invalid'));
    if ('speed' in change) {
      const next = inspectClip(result.project, clip.id)!;
      const time = clock.getSnapshot();
      show(clipContains(next.clip, time) ? time : clipStart(clip));
    }
  };
  const change = (patch: Partial<ClipTransform>) => write({ transform: { ...saved, ...patch } });
  const live = (patch: Partial<ClipTransform>) => preview.write({ clip, transform: { ...saved, ...patch } });
  const finish = () => {
    const pending = preview.read();
    if (pending?.clip === clip) write({ transform: pending.transform });
    drag.current = null;
  };
  const cancel = () => { preview.write(); drag.current = null; };
  const adjust = (key: keyof ClipTransform) => <NumberField title={t(key)} value={value[key]}
    min={transformBounds[key][0]} max={transformBounds[key][1]} unit={key === 'rotation' ? '°' : '%'}
    commit={n => change({ [key]: n })} />;
  const sourceRatio = ratio || (media.metadata?.width && media.metadata?.height
    ? media.metadata.width / media.metadata.height : 0);
  const reset = (zoom: number) => change({ x: 0, y: 0, zoom, rotation: 0 });
  const setSpeed = (percent: number) => write({ speed: percent / 100 });
  return <aside className="clip-inspector" aria-label={t('inspector')} onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      if (preview.read()) cancel(); else close();
    }
    event.stopPropagation();
  }}>
    <header>
      <strong title={media.name}>{media.name}</strong>
      <button type="button" onClick={close} title={t('close')} aria-label={t('close')}>×</button>
    </header>
    {error && <p className="clip-inspector-error" role="alert">{error}</p>}
    {!visible && <button type="button" onClick={() => show(clipStart(clip))}>{t('returnToClip')}</button>}
    <fieldset disabled={!available}>
      <div className="clip-framing">
        <button type="button" title={t('fitHint')} onClick={() => reset(100)}>{t('fit')}</button>
        <button type="button" title={t('fillHint')} disabled={!sourceRatio}
          onClick={() => reset(fillZoom(sourceRatio, canvasRatio))}>{t('fill')}</button>
        <button type="button" aria-label={t('reset')} title={t('resetHint')} onClick={() => change(neutralTransform)}>↺</button>
      </div>
      <div className="clip-positions">
        <span title={t('x')}>{t('axisX')}</span>{adjust('x')}
        <span title={t('y')}>{t('axisY')}</span>{adjust('y')}
      </div>
      {(['zoom', 'rotation', 'opacity'] as const).map(key => (
        <div className="clip-adjust" key={key}>
          <span>{t(key)}</span>
          <input type="range" min={transformBounds[key][0]} max={transformBounds[key][1]} step={1}
            aria-label={t(key)} value={value[key]}
            onChange={event => live({ [key]: event.currentTarget.valueAsNumber })}
            onPointerUp={finish} onPointerCancel={cancel} onKeyUp={finish} onBlur={finish} />
          {adjust(key)}
        </div>
      ))}
      {media.media_type === 'video' && <div className="clip-speed" title={t('speedHint')}>
        <span>{t('speed')}</span>
        <button type="button" title={t('normal')} onClick={() => setSpeed(100)}>1×</button>
        <NumberField title={t('speed')} min={25} max={400} unit="%" value={(clip.playback_rate ?? 1) * 100} commit={setSpeed} />
      </div>}
    </fieldset>
    <p>{t(track.locked ? 'locked' : 'drag')}</p>
    {visible && available && !playing && frame.current && createPortal(
      <div className="clip-reframe" title={t('drag')}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY, origin: saved };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const { clientWidth, clientHeight } = event.currentTarget;
          const bounded = (n: number) => Math.max(-100, Math.min(100, Math.round(n * 10) / 10));
          live({ x: bounded(start.origin.x + (event.clientX - start.x) * 100 / Math.max(1, clientWidth)),
            y: bounded(start.origin.y + (event.clientY - start.y) * 100 / Math.max(1, clientHeight)) });
        }}
        onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel} />,
      frame.current)}
  </aside>;
}
