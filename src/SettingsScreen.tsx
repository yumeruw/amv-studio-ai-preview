import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import amvMascotLogo from './assets/branding/amv-studio-mascot-ui.png';
import amvToolsLicense from '../docs/AMV_TOOLS_LICENSE.txt?raw';
import {
  beatThisPresent, checkBeatThisInstallation, detectH264Hardware, errorMessage,
  readIntelligenceSettings,
  runSemanticJob, semanticModelStatus, visualToolsStatus, wdTaggerStatus,
  type AvailableH264Encoder, type IntelligenceSettings, type IntelligenceSettingsScope,
  type SemanticModelStatus, type SemanticOperation, type VisualToolsStatus, type WdStatus, type WdVariant,
} from './projectApi';
import { createLocalizer, releasedLocales, type LanguagePreference } from './localization';
import { useLocale } from './LocaleProvider';
import { settingsMessages } from './settingsMessages';
import { updateMessages } from './updateMessages';
import { agentMessages, agentRuntimeLabels } from './agentMessages';
import { agentContextSizes, agentStatus, readAgentResources, saveAgentResources,
  useAgentRuntime, validContextSize, type AgentPack, type AgentResources } from './localAgentApi';
import { cancelSettingsAgentLoad, getSettingsAgentAction, runSettingsAgentAction, subscribeSettingsAgentAction } from './settingsAgentAction';
import { readStudioMusicEngine, saveStudioMusicEngine } from './studioPreferences';
import { presentOperationError } from './operationErrorPresentation';
import { LibrosaControls, MediaDependencyControls, useLibrosa, type MediaDependencyState } from './DependencySetup';
import { getInstallIdentity, getSettingsInstallResult, getSettingsInstallTask, subscribeSettingsInstallTask, type SettingsInstallKind } from './settingsInstallTask';
import { cancelSettingsInstall, runSettingsInstall, settingsTaskName } from './runSettingsInstall';
import InitialSetup from './InitialSetup';
import InstallProgress, { installPhase } from './InstallProgress';
import AppUpdateSettings from './AppUpdateSettings';
import './SettingsScreen.css';

const groups = [
  { title: 'applicationGroup', sections: ['general', 'updates', 'setup'] },
  { title: 'enginesGroup', sections: ['agent', 'music', 'cuts', 'motion', 'images'] },
  { title: 'systemGroup', sections: ['hardware', 'storage', 'credits'] },
] as const;
const wdNames: Record<WdVariant, string> = { vit: 'ViT v3', eva02: 'EVA02 Large v3' };
type Section = typeof groups[number]['sections'][number];
type Destination = { section: Section; anchor?: string };
const shortcuts = [
  ['music', 'Librosa · Beat This!', 'taskMusic'],
  ['cuts', 'FFmpeg · TransNetV2', 'taskCuts'],
  ['motion', 'Search+ · OpenCV', 'taskMotion'],
  ['images', 'SigLIP 2 · WD Tagger', 'taskImages'],
  ['agent', 'Qwen3.5 · llama.cpp', 'taskAgent'],
  ['hardware', 'H.264 · CUDA · NVDEC', 'taskHardware'],
] as const;
const settingsViewKey = 'amv.settings.view.v1';
function readAdvancedView() {
  try { return localStorage.getItem(settingsViewKey) === 'advanced'; }
  catch { return false; }
}
const advancedAnchors = new Set(['context', 'hybrid', 'wd', 'cuda']);
type Query<T> = { value: T } | { details: string };

const icons: Record<Section, string> = {
  general: 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4h4v4H7zM13 10h4v4h-4zM7 16h4v4H7z',
  updates: 'M4 10a8 8 0 0 1 14-3l2 3m0-6v6h-6M20 14a8 8 0 0 1-14 3l-2-3m0 6v-6h6',
  setup: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  agent: 'M4 5h16v12H9l-5 4zM8 10h1m3 0h1m3 0h1',
  music: 'M9 17V6l11-2v11M9 17a3 3 0 1 1-3-3h3m11 1a3 3 0 1 1-3-3h3M9 10l11-2',
  cuts: 'M3 5h6v14H3zm12 0h6v14h-6zM12 3v18',
  motion: 'M2 12h4l3-8 5 16 3-8h5',
  images: 'M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M15 8h1',
  hardware: 'M5 5h14v14H5zM9 9h6v6H9zM8 2v3m8-3v3M8 19v3m8-3v3M2 8h3m-3 8h3m14-8h3m-3 8h3',
  storage: 'M3 14l3-9h12l3 9v5H3zM3 14h18m-5 2.5h2',
  credits: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.5',
};

function SectionIcon({ section }: { section: Section }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={icons[section]} />
  </svg>;
}

function normalizeSetting(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

type SettingHit = Destination & { label: string; terms?: string };

function SettingsNavigation({ current, onChoose, onBack, advanced, onViewChange }: {
  current: Section; onChoose: (section: Section, anchor?: string) => void; onBack: () => void;
  advanced: boolean; onViewChange: (value: boolean) => void;
}) {
  const { locale } = useLocale();
  const { t, count } = useMemo(() => createLocalizer(locale, settingsMessages), [locale]);
  const { t: agent } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const { t: update } = useMemo(() => createLocalizer(locale, updateMessages), [locale]);
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const nav = useRef<HTMLElement>(null);
  // Build from labels, never by mounting the other sections or probing engines.
  const index = useMemo<SettingHit[]>(() => [
    { section: 'general', label: t('viewMode'), anchor: 'view', terms: t('simpleMode') + ' ' + t('advancedMode') },
    { section: 'general', label: t('language'), anchor: 'language', terms: t('languageTerms') },
    { section: 'general', label: t('mediaTools'), anchor: 'media', terms: 'FFmpeg FFprobe ' + t('installMedia') },
    { section: 'updates', label: t('updates'), terms: [update('automatic'), update('notes'), update('check')].join(' ') },
    { section: 'setup', label: t('setup'), terms: t('installTerms') },
    { section: 'agent', label: agent('pack'), anchor: 'model', terms: ['llama.cpp', t('modelActions'),
      agent('install'), agent('repair'), agent('remove'), agent('loadModel'), agent('unloadModel')].join(' ') },
    { section: 'agent', label: agent('resourceMode'), anchor: 'memory', terms: [t('memoryTerms'),
      agent('resourceAuto'), agent('resourceDelay'), agent('resourceEconomy'), agent('resourceKeep')].join(' ') },
    { section: 'agent', label: agent('preloadAtStartup'), anchor: 'startup', terms: t('startupTerms') },
    { section: 'agent', label: agent('contextSize'), anchor: 'context', terms: 'tokens ' + agent('autoCompact') },
    { section: 'music', label: t('defaultMusicEngine'), anchor: 'engine', terms: t('rustMusic') + ' ' + t('musicTerms') },
    { section: 'music', label: t('librosaName'), anchor: 'librosa', terms: [t('checkTerms'), t('check'),
      t('repairLibrosa'), t('installLibrosa'), t('preferredLibrosa')].join(' ') },
    { section: 'music', label: t('beatName'), anchor: 'beat', terms: [t('checkTerms'), t('checkBeatThis'), t('beatThisPurpose'), t('beatThisInstall'), t('beatThisRepair')].join(' ') },
    { section: 'cuts', label: 'FFmpeg', terms: 'FFprobe ' + t('ffmpegPurpose') },
    { section: 'cuts', label: 'TransNetV2', anchor: 'hybrid', terms: ['PyTorch CPU CUDA Safetensors',
      t('detectionTerms'), t('checkTerms'), t('transnetChoose'), t('transnetDownload'), t('transnetRepair')].join(' ') },
    { section: 'motion', label: 'Search+', terms: ['Python OpenCV NumPy', t('checkTerms'), t('motionPurpose'), t('installVisual')].join(' ') },
    { section: 'images', label: 'SigLIP 2 NaFlex', terms: [t('imageTerms'), t('installSiglip'), t('uninstallSiglip'), t('repairModel', { model: 'SigLIP' }), t('updateModel', { model: 'SigLIP' })].join(' ') },
    { section: 'images', label: t('wdTagger'), anchor: 'wd', terms: Object.values(wdNames).join(' ') + ' ' + t('tagTerms') },
    { section: 'hardware', label: t('testEncoders'), anchor: 'encoders', terms: 'NVENC QSV AMF export H264' },
    { section: 'hardware', label: t('nvidiaAcceleration'), anchor: 'cuda', terms: 'GPU CUDA PyTorch NVDEC ' + t('gpuTerms') },
    { section: 'hardware', label: t('ram'), terms: 'CPU RAM VRAM GPU ' + t('memoryTerms') },
    { section: 'storage', label: t('storage'), terms: [t('diskTerms'), t('sceneStorage'), t('thumbnailStorage'),
      t('proxyStorage'), t('temporaryStorage'), t('musicStorage'), t('modelStorage')].join(' ') },
  ], [agent, t, update]);
  const hits = useMemo(() => {
    if (!query.trim()) return;
    const words = normalizeSetting(query).split(' ').filter(Boolean);
    if (!words.length) return [];
    const matches = (text: string) => {
      const normalized = normalizeSetting(text);
      const compact = normalized.replace(/ /g, '');
      return words.every((word) => compact.includes(word));
    };
    const result: SettingHit[] = [];
    for (const { sections } of groups) for (const section of sections) {
      const task = shortcuts.find(([target]) => target === section)?.[2];
      if (matches(t(section)) || task && matches(t(task))) result.push({ section, label: t(section) });
      else result.push(...index.filter((hit) => hit.section === section &&
        matches([t(section), hit.label, hit.terms].join(' '))));
    }
    return result.sort((a, b) => Number(matches(b.label)) - Number(matches(a.label)));
  }, [index, t, query]);
  const clear = () => { setQuery(''); input.current?.focus(); };
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      } else if (event.key === 'Escape' && !event.repeat && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        if (query) clear();
        else onBack();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onBack, query]);
  useEffect(() => { setQuery(''); }, [current]);
  useLayoutEffect(() => {
    const list = nav.current;
    if (!list) return;
    if (hits) { list.scrollTop = 0; return; }
    const reveal = () => list.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [current, hits]);

  const choice = (hit: SettingHit) => <button type="button" key={hit.section + hit.label}
    aria-current={current === hit.section && !hits ? 'page' : undefined}
    onClick={() => { setQuery(''); onChoose(hit.section, hit.anchor); }}>
    <SectionIcon section={hit.section} />
    <span>{hit.label}{hit.label !== t(hit.section) && <small>{t(hit.section)}</small>}</span>
  </button>;
  return <div className="settings-navigation" onKeyDown={(event) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const field = event.target === input.current;
    if (field && event.key === 'Enter' && hits?.length) {
      event.preventDefault();
      nav.current?.querySelector('button')?.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(nav.current?.querySelectorAll('button') ?? []);
    const position = items.indexOf(event.target as HTMLButtonElement);
    if (!field && position < 0) return;
    event.preventDefault();
    const next = position + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) input.current?.focus();
    else items[next]?.focus();
  }}>
    <div className="settings-search">
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
      <input ref={input} type="text" role="searchbox" value={query} onChange={(event) => setQuery(event.target.value)}
        aria-label={t('findSetting')} placeholder={t('findSetting')} aria-keyshortcuts="Control+f" />
      {query ? <button type="button" aria-label={t('clearSearch')} title={t('clearSearch')} onClick={clear}>×</button>
        : <kbd>{t('findShortcut')}</kbd>}
    </div>
    <div className="settings-view-mode" role="group" aria-label={t('viewMode')}>
      <button type="button" aria-pressed={!advanced} onClick={() => onViewChange(false)}
        title={t('simpleModeHint')}>{t('simpleMode')}</button>
      <button type="button" aria-pressed={advanced} onClick={() => onViewChange(true)}
        title={t('advancedModeHint')}>{t('advancedMode')}</button>
    </div>
    <nav ref={nav} className="settings-links" aria-label={t('navigation')}>
      {hits ? <>
        <p role="status">{hits.length ? count('settingsHitOne', 'settingsHitOther', hits.length) : t('noSettings')}</p>
        {hits.map(choice)}
      </> : groups.map(({ title, sections }) => <div key={title} className="settings-group">
        <h2>{t(title)}</h2>
        {sections.map((section) => choice({ section, label: t(section) }))}
      </div>)}
    </nav>
  </div>;
}

interface SettingsScreenProps {
  variant?: 'page' | 'overlay';
  initialSection?: 'cuts' | 'images' | 'updates' | 'music' | 'agent';
  mediaDependencies: MediaDependencyState;
  onBack: () => void;
}

const errorDetails = (cause: unknown) => errorMessage(cause, '');

function Details({ label, children }: { label: string; children: ReactNode }) {
  return <details><summary>{label}</summary><pre>{children}</pre></details>;
}

function TechnicalStatus({ text, details, detailsLabel }: { text: string; details?: string | null; detailsLabel: string }) {
  return <>
    {text}
    {details && <Details label={detailsLabel}>{details}</Details>}
  </>;
}

function InstallBanner() {
  const { locale } = useLocale();
  const { t, percent } = useMemo(() => createLocalizer(locale, settingsMessages), [locale]);
  const task = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask);
  const result = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallResult);
  const [dismissed, setDismissed] = useState<typeof result>(null);
  if (!task && (!result || result === dismissed)) return null;
  const progress = task?.progress;
  return <section className="settings-card settings-operation">
    {task ? <>
      <div className="install-status" role="status">
        <strong>{settingsTaskName(task.kind, locale)}</strong>
        <span>{t(installPhase(task))}</span>
        {progress?.total != null && progress.total > 0 && <span>{percent(Math.min(1, progress.completed / progress.total))}</span>}
      </div>
      <InstallProgress task={task} label={t(installPhase(task))} />
      {task.kind !== 'import_transnet' && task.kind !== 'remove_agent' && <button type="button" disabled={task.cancelling}
        onClick={() => void cancelSettingsInstall()}>{t('cancel')}</button>}
    </> : result && <>
      <div className="install-status" role={result.state === 'failed' ? 'alert' : 'status'}>
        <strong>{settingsTaskName(result.kind, locale)}</strong>
        <TechnicalStatus text={t(result.state === 'failed' ? 'packError' : result.state === 'cancelled' ? 'packCancelled' : 'packDone')}
          details={result.state === 'failed' ? result.details : null} detailsLabel={t('details')} />
      </div>
      <button type="button" aria-label={t('packDismiss')} onClick={() => setDismissed(result)}>×</button>
    </>}
  </section>;
}

function inventoryScope(section: Section): IntelligenceSettingsScope | undefined {
  return section === 'hardware' || section === 'storage' ? section : undefined;
}

export default function SettingsScreen({ variant = 'page', initialSection, mediaDependencies, onBack }: SettingsScreenProps) {
  const { locale, preference, savePreference } = useLocale();
  const language = useMemo(() => createLocalizer(locale, settingsMessages), [locale]);
  const { t, bytes, count, percent } = language;
  const { t: agentText } = useMemo(() => createLocalizer(locale, agentMessages), [locale]);
  const [agentPacks, setAgentPacks] = useState<Query<AgentPack[]>>();
  const [agentResources, setAgentResources] = useState(readAgentResources);
  const [customContext, setCustomContext] = useState<string>();
  const { action: agentModelAction, error: agentModelError } = useSyncExternalStore(
    subscribeSettingsAgentAction, getSettingsAgentAction, getSettingsAgentAction);
  const changeAgentResources = (resources: AgentResources) => {
    setAgentResources(resources);
    saveAgentResources(resources);
  };
  const [agentConfirmation, setAgentConfirmation] = useState<AgentPack | 'remove'>();
  const [destination, setDestination] = useState<Destination>({ section: initialSection ?? 'general' });
  const { section } = destination;
  const [advanced, setAdvanced] = useState(readAdvancedView);
  const [modeError, setModeError] = useState(false);
  const [showExtra, setShowExtra] = useState(initialSection === 'images');
  const [tipOpen, setTipOpen] = useState(!advanced);
  const showAdvanced = advanced || showExtra;
  const changeView = (value: boolean) => {
    setAdvanced(value);
    setShowExtra(false);
    setTipOpen(!value);
    if (body.current) body.current.scrollTop = 0;
    try {
      localStorage.setItem(settingsViewKey, value ? 'advanced' : 'simple');
      setModeError(false);
    } catch { setModeError(true); }
  };
  const extraButton = (title: string) => !advanced && (
    <button className="settings-extra-button" type="button" aria-expanded={showExtra}
      onClick={() => setShowExtra((open) => !open)}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5 3 5 5-5 5" /></svg>
      {title}
    </button>
  );
  const agentRuntime = useAgentRuntime(section === 'agent');
  const installedPacks = agentPacks && 'value' in agentPacks ? agentPacks.value.filter(({ installed }) => installed) : [];
  const preferredPack = installedPacks.find(({ recommended }) => recommended) ?? installedPacks[0];
  const contextTokens = agentResources.contextTokens;
  const contextChoice = customContext !== undefined ? 'custom'
    : contextTokens === null ? 'auto' : agentContextSizes.includes(contextTokens) ? String(contextTokens) : 'custom';
  const customValue = customContext ?? String(contextTokens ?? 8192);
  const estimatedMemoryRisk = preferredPack?.estimated_context_budget != null
    && (contextTokens ?? preferredPack.automatic_context) > preferredPack.estimated_context_budget;
  const body = useRef<HTMLElement>(null);
  const focusHeading = useRef(false);
  const [languageError, setLanguageError] = useState(false);
  const [engine, setEngine] = useState(readStudioMusicEngine);
  const [saveError, setSaveError] = useState(false);
  const [inventory, setInventory] = useState<Partial<Record<IntelligenceSettingsScope, Query<IntelligenceSettings>>>>({});
  const [encoders, setEncoders] = useState<Query<AvailableH264Encoder[]>>();
  const [detecting, setDetecting] = useState(false);
  const [beatThisPresentOnDisk, setBeatThisPresent] = useState<boolean>();
  const [beatThis, setBeatThis] = useState<'checking' | 'ready' | { error: string }>();
  const [confirmBeatThis, setConfirmBeatThis] = useState(initialSection === 'music');
  const [semantic, setSemantic] = useState<Query<SemanticModelStatus>>();
  const [wd, setWd] = useState<Query<WdStatus>>();
  const [selectingWd, setSelectingWd] = useState(false);
  const [wdSelectionError, setWdSelectionError] = useState(false);
  const [cuts, setCuts] = useState<Query<VisualToolsStatus>>();
  const [checkingCuts, setCheckingCuts] = useState(false);
  const task = useSyncExternalStore(subscribeSettingsInstallTask, getInstallIdentity, getInstallIdentity);
  const result = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallResult, getSettingsInstallResult);
  const cutsScope = section === 'cuts' ? 'full' : section === 'motion' || (section === 'hardware' && showAdvanced) ? section : undefined;
  const cutsRequest = useRef(0);
  const needsSemantic = section === 'images' || (section === 'hardware' && showAdvanced);
  const scope = inventoryScope(section);
  const librosa = useLibrosa(section === 'music');
  const beatThisTask = task?.kind === 'install_beat_this' || task?.kind === 'uninstall_beat_this';
  const beatThisResult = result?.kind === 'install_beat_this' || result?.kind === 'uninstall_beat_this' ? result : null;
  useEffect(() => {
    if (section !== 'music' || beatThisTask) return;
    let active = true;
    void beatThisPresent().then((present) => {
      if (!active) return;
      setBeatThisPresent(present);
      if (!present) setBeatThis(undefined);
    }, (cause) => {
      if (!active) return;
      setBeatThisPresent(false);
      setBeatThis({ error: errorDetails(cause) });
    });
    return () => { active = false; };
  }, [section, beatThisTask]);
  useEffect(() => {
    if (beatThisTask) setBeatThis(undefined);
    if (beatThisResult?.kind === 'install_beat_this' && beatThisResult.state === 'completed') setBeatThis('ready');
  }, [beatThisTask, beatThisResult]);

  useEffect(() => {
    if (initialSection) setDestination((old) => old.section === initialSection ? old : { section: initialSection });
  }, [initialSection]);
  useEffect(() => {
    if (section !== 'agent' || task?.id) return;
    let active = true;
    void agentStatus().then((value) => { if (active) setAgentPacks({ value }); },
      (cause) => { if (active) setAgentPacks({ details: errorDetails(cause) }); });
    return () => { active = false; };
  }, [section, task?.id]);
  useLayoutEffect(() => {
    const panel = body.current;
    if (!panel) return;
    panel.scrollTop = 0;
    if (!focusHeading.current) return;
    focusHeading.current = false;
    const target = destination.anchor === 'view'
      ? panel.closest('.settings-body')?.querySelector<HTMLElement>('.settings-view-mode [aria-pressed=true]')
      : destination.anchor ? panel.querySelector<HTMLElement>(`[data-setting="${destination.anchor}"]`) : null;
    (target ?? panel.querySelector('h1'))?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }, [destination]);

  useEffect(() => {
    if (!scope) return;
    let current = true;
    void readIntelligenceSettings(scope).then(
      (value) => { if (current) setInventory((old) => ({ ...old, [scope]: { value } })); },
      (cause) => { if (current) setInventory((old) => ({ ...old, [scope]: { details: errorDetails(cause) } })); },
    );
    return () => { current = false; };
  }, [scope]);

  useEffect(() => { setCuts(undefined); }, [cutsScope]);
  useEffect(() => {
    const request = ++cutsRequest.current;
    setCheckingCuts(false);
    if (!cutsScope || task?.id) return;
    let active = true;
    void visualToolsStatus(false, cutsScope).then(
      (value) => { if (active && request === cutsRequest.current) setCuts({ value }); },
      (cause) => { if (active && request === cutsRequest.current) setCuts({ details: errorDetails(cause) }); },
    );
    return () => { active = false; };
  }, [cutsScope, task?.id]);

  useEffect(() => {
    if (!needsSemantic || task?.id) return;
    let current = true;
    void semanticModelStatus().then(
      (value) => { if (current) setSemantic({ value }); },
      (cause) => { if (current) setSemantic({ details: errorDetails(cause) }); },
    );
    return () => { current = false; };
  }, [needsSemantic, task?.id]);

  useEffect(() => {
    if (section !== 'images' || !showAdvanced || task?.id) return;
    let active = true;
    void wdTaggerStatus().then((value) => { if (active) setWd({ value }); },
      (cause) => { if (active) setWd({ details: errorDetails(cause) }); });
    return () => { active = false; };
  }, [section, showAdvanced, task?.id]);

  const selectWd = async (variant: WdVariant | null) => {
    setSelectingWd(true);
    setWdSelectionError(false);
    try {
      const output = await runSemanticJob(crypto.randomUUID(), { kind: 'select_wd', variant });
      if (output.kind === 'wd') setWd({ value: output.status });
    } catch { setWdSelectionError(true); }
    finally { setSelectingWd(false); }
  };

  const changePack = (kind: SettingsInstallKind, variant?: WdVariant) => {
    const operation = variant && (kind === 'install_wd' || kind === 'uninstall_wd')
      ? { kind, variant } : { kind } as SemanticOperation;
    return runSettingsInstall(kind, operation, { onWdStatus: (value) => setWd({ value }) });
  };

  const navigate = (next: Section, anchor?: string) => {
    setConfirmBeatThis(false);
    setAgentConfirmation(undefined);
    setShowExtra(Boolean(anchor && advancedAnchors.has(anchor)));
    focusHeading.current = true;
    setDestination({ section: next, anchor });
  };

  const refreshCuts = async () => {
    if (!cutsScope || checkingCuts || task) return;
    const request = ++cutsRequest.current;
    setCheckingCuts(true);
    try {
      const value = await visualToolsStatus(true, cutsScope);
      if (request === cutsRequest.current) setCuts({ value });
    } catch (cause) {
      if (request === cutsRequest.current) setCuts({ details: errorDetails(cause) });
    } finally { if (request === cutsRequest.current) setCheckingCuts(false); }
  };

  const detect = async () => {
    setDetecting(true);
    try { setEncoders({ value: await detectH264Hardware(encoders !== undefined) }); }
    catch (cause) { setEncoders({ details: errorDetails(cause) }); }
    finally { setDetecting(false); }
  };

  const checkBeatThis = async () => {
    setConfirmBeatThis(false);
    setBeatThis('checking');
    try { await checkBeatThisInstallation(); setBeatThis('ready'); }
    catch (cause) {
      if (errorDetails(cause) === 'beatThisUnavailable') setBeatThisPresent(false);
      setBeatThis({ error: errorDetails(cause) });
    }
  };
  const beatError = typeof beatThis === 'object'
    ? presentOperationError(beatThis.error, t('beatThisFailed'), locale) : undefined;

  const size = (value?: number | null) => value == null ? t('unknown') : bytes(value);
  const packLocked = Boolean(task) || checkingCuts || selectingWd;
  const cutsInfo = cuts && 'value' in cuts ? cuts.value : undefined;
  const semanticInfo = semantic && 'value' in semantic ? semantic.value : undefined;
  const wdInfo = wd && 'value' in wd ? wd.value : undefined;
  const checkButton = <button type="button" onClick={() => void refreshCuts()} disabled={packLocked || !cuts}>
    {t(checkingCuts ? 'checking' : 'check')}
  </button>;
  const status = (details?: string | null, ok = t('ready')) => <TechnicalStatus
    text={details ? t('unavailable') : cutsInfo?.inventory_only ? t('pendingVerification') : ok}
    details={details} detailsLabel={t('details')} />;
  const pending = (query: Query<unknown> | undefined, message = t('checking')) => !query
    ? <p role="status">{message}</p>
    : 'details' in query
      ? <div role="alert"><TechnicalStatus text={t('unavailable')} details={query.details} detailsLabel={t('details')} /></div>
      : null;
  const hardware = inventory.hardware && 'value' in inventory.hardware ? inventory.hardware.value : undefined;
  const storage = inventory.storage && 'value' in inventory.storage ? inventory.storage.value : undefined;
  const languageName = locale === 'fr' ? 'Français' : 'English';

  return <main className={`settings-screen settings-screen-${variant}`} data-view={advanced ? 'advanced' : 'simple'}>
    <header className="settings-header">
      <button type="button" className="settings-back" onClick={onBack}>
        <span aria-hidden="true">←</span>
          <span>{t(initialSection === 'music' ? 'backToStudio' : variant === 'overlay' ? 'backToEditor' : 'back')}</span>
      </button>
      <div className="settings-brand">
        <img src={amvMascotLogo} alt="" />
        <div><span>AMV STUDIO AI</span><small>MADE BY YUMERUW</small></div>
      </div>
    </header>
    <InstallBanner />
    <div className="settings-body">
      <SettingsNavigation current={section} onChoose={navigate} advanced={advanced} onViewChange={changeView}
        onBack={agentConfirmation ? () => setAgentConfirmation(undefined) : confirmBeatThis ? () => setConfirmBeatThis(false) : onBack} />
      <section className="settings-content" aria-labelledby="settings-title" ref={body}>
        <p className="settings-eyebrow">{t('title')}</p>
        <div className="settings-section-heading">
          <h1 id="settings-title" tabIndex={-1}>{t(section)}</h1>
          <button type="button" aria-expanded={tipOpen} aria-controls="settings-tip" onClick={() => setTipOpen((open) => !open)}>
            <svg viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="7" /><path d="M7 7a2 2 0 1 1 3 1.7Q9 9 9 10.2M9 12v.25" /></svg>
            {t('sectionTip')}
          </button>
        </div>
        <p id="settings-tip" hidden={!tipOpen}>{t(`${section}Tip`)}</p>
        {modeError && <p role="status">{t('modeSaveError')}</p>}
        {section === 'setup' && <InitialSetup />}
        {section === 'updates' && <AppUpdateSettings editing={variant === 'overlay'} onBack={onBack} />}
        {section === 'agent' && <section className="settings-card">
          <h2>{agentText('pack')}</h2>
          <p>{agentText('packPurpose')}</p>
          {agentPacks && 'value' in agentPacks && agentPacks.value.some((pack) => pack.needs_vc_runtime)
            && <p role="status" style={{ userSelect: 'text', overflowWrap: 'anywhere' }}>{agentText('vcRuntimeMissing')}</p>}
          {advanced && <><p>{agentText('packVersion')}</p><p>{agentText('packHardware')}</p></>}
          <label className="settings-field">{agentText('resourceMode')}
            <select data-setting="memory" value={agentResources.mode} onChange={(event) =>
              changeAgentResources({ ...agentResources, mode: event.currentTarget.value as AgentResources['mode'] })}>
              <option value="economy">{agentText('resourceEconomy')}</option>
              <option value="auto">{agentText('resourceAuto')}</option>
              <option value="keep">{agentText('resourceKeep')}</option>
            </select>
          </label>
          {agentResources.mode === 'auto' && <label className="settings-field">{agentText('resourceDelay')}
            <select value={agentResources.idleSeconds} onChange={(event) =>
              changeAgentResources({ ...agentResources, idleSeconds: Number(event.currentTarget.value) })}>
              {[15, 30, 60, 90, 180, 300, 900].map((seconds) => <option key={seconds} value={seconds}>{seconds}</option>)}
            </select>
          </label>}
          <p>{agentText('resourceHelp')}</p>
          <label data-setting="startup" tabIndex={-1} className="settings-field"><input type="checkbox" checked={agentResources.preload && agentResources.mode !== 'economy'}
            disabled={agentResources.mode === 'economy'} onChange={(event) =>
              changeAgentResources({ ...agentResources, preload: event.currentTarget.checked })} /> {agentText('preloadAtStartup')}</label>
          {agentResources.mode === 'economy' && <p>{t('preloadUnavailable', { mode: agentText('resourceEconomy') })}</p>}
          {extraButton(t('extraAgent'))}
          {showAdvanced && <><label className="settings-field">{agentText('contextSize')}
            <select data-setting="context" value={contextChoice} onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === 'custom') { setCustomContext(String(contextTokens ?? 8192)); return; }
              setCustomContext(undefined);
              changeAgentResources({ ...agentResources, contextTokens: value === 'auto' ? null : Number(value) });
            }}>
              <option value="auto">{agentText('contextAuto')}</option>
              {agentContextSizes.map((size) => <option key={size} value={size}>{agentText('contextValue', { size })}</option>)}
              <option value="custom">{agentText('contextCustom')}</option>
            </select>
          </label>
          {contextChoice === 'custom' && <div className="analysis-controls">
            <label className="settings-field">{agentText('contextCustomSize')}
              <input type="number" min={4096} max={131072} step={1} value={customValue}
                onChange={(event) => setCustomContext(event.currentTarget.value)} />
            </label>
            <button type="button" disabled={!validContextSize(Number(customValue)) || Number(customValue) === contextTokens}
              onClick={() => changeAgentResources({ ...agentResources, contextTokens: Number(customValue) })}>{agentText('contextSave')}</button>
            {!validContextSize(Number(customValue)) && <small>{agentText('invalidContext')}</small>}
          </div>}
          <p>{agentText('contextHelp')}</p>
          <label className="settings-field"><input type="checkbox" checked={agentResources.autoCompact} onChange={(event) =>
            changeAgentResources({ ...agentResources, autoCompact: event.currentTarget.checked })} /> {agentText('autoCompact')}</label>
          {agentResources.autoCompact && <label className="settings-field">{agentText('compactAt')}
            <select value={agentResources.compactAt} onChange={(event) =>
              changeAgentResources({ ...agentResources, compactAt: Number(event.currentTarget.value) })}>
              {[...new Set([50, 60, 70, 75, 80, 90, agentResources.compactAt])].sort((a, b) => a - b).map((value) =>
                <option key={value} value={value}>{percent(value / 100)}</option>)}
            </select>
          </label>}
          </>}
        </section>}
        {section === 'agent' && <section className="settings-card" data-setting="model" tabIndex={-1}>
          <h2>{t('modelActions')}</h2>
          {agentRuntime && <p role="status">{agentText(agentRuntimeLabels[agentRuntime.state])}
            {agentRuntime.contextTokens && ` · ${agentText('contextValue', { size: agentRuntime.contextTokens })}`}</p>}
          {(agentRuntime?.memoryRisk || estimatedMemoryRisk) && <p>{agentText('contextMemoryRisk')}</p>}
          {agentModelError && <p role="alert">{Object.prototype.hasOwnProperty.call(agentMessages, agentModelError)
            ? agentText(agentModelError as keyof typeof agentMessages) : agentText('failed')}</p>}
          {preferredPack && <div className="analysis-controls">
            <button type="button" disabled={Boolean(task || agentModelAction || agentRuntime?.state === 'active' || agentRuntime?.state === 'loading')}
              onClick={() => void runSettingsAgentAction(preferredPack.device, agentResources)}>{agentText('loadModel')}</button>
            <button type="button" disabled={Boolean(task || agentModelAction || agentRuntime?.state !== 'ready')}
              onClick={() => void runSettingsAgentAction(null, agentResources)}>{agentText('unloadModel')}</button>
            {agentModelAction?.loading && agentRuntime?.state === 'loading' && <>
              <button type="button" disabled={agentModelAction.cancelling} onClick={() => void cancelSettingsAgentLoad(agentModelAction.id)}>
                {agentModelAction.cancelling ? t('cancelling') : agentText('cancel')}
              </button>
              {agentModelAction.cancelFailed && <span role="alert">{t('packCancelFailed')}</span>}
            </>}
          </div>}
          {!agentPacks && <p role="status">{agentText('checking')}</p>}
          {agentPacks && 'details' in agentPacks && <TechnicalStatus text={agentText('failed')} details={agentPacks.details} detailsLabel={t('details')} />}
          {agentPacks && 'value' in agentPacks && <>
            {!agentPacks.value.length && <p>{agentText('unsupportedPlatform')}</p>}
            {agentPacks.value.map((pack) => <p key={pack.device} className="analysis-controls">
              <strong>{agentText(pack.device)}</strong>{pack.recommended && <span>{agentText('recommended')}</span>}
              <span>{agentText('packSize', { size: bytes(pack.bytes) })}</span>
              {pack.installed && <span>{agentText('installed')}</span>}
              <button type="button" disabled={Boolean(task)} onClick={() => setAgentConfirmation(pack)}>
                {agentText(pack.installed ? 'repair' : 'install')}
              </button>
            </p>)}
            {agentPacks.value.some((pack) => pack.installed) && <button type="button" disabled={Boolean(task)}
              onClick={() => setAgentConfirmation('remove')}>{agentText('remove')}</button>}
          </>}
          {agentConfirmation && <div role="group" className="analysis-controls">
            <p>{agentConfirmation === 'remove' ? agentText('removeConfirm') : agentText(agentConfirmation.installed ? 'repairConfirm' : 'installConfirm', {
              device: agentText(agentConfirmation.device), size: bytes(agentConfirmation.installed ? agentConfirmation.bytes : agentConfirmation.download_bytes),
            })}</p>
            <button type="button" disabled={Boolean(task)} onClick={() => {
              const next = agentConfirmation === 'remove' ? 'remove_agent' : agentConfirmation.device === 'cuda' ? 'install_agent_cuda' : 'install_agent_cpu';
              setAgentConfirmation(undefined);
              void changePack(next);
            }}>{agentText(agentConfirmation === 'remove' ? 'remove' : agentConfirmation.installed ? 'repair' : 'download')}</button>
            <button type="button" onClick={() => setAgentConfirmation(undefined)}>{agentText('cancel')}</button>
          </div>}
        </section>}
        {section === 'general' && <section className="settings-card">
          {releasedLocales.length > 1 ? <label>{t('language')}
            <select data-setting="language" value={preference} onChange={(event) => {
              const next = event.currentTarget.value as LanguagePreference;
              try { savePreference(next); setLanguageError(false); }
              catch { setLanguageError(true); }
            }}>
              <option value="system">{t('systemLanguage')}</option>
              {releasedLocales.map((item) => <option key={item} value={item}>{item === 'fr' ? 'Français' : 'English'}</option>)}
            </select>
          </label> : <dl><dt>{t('language')}</dt><dd>{languageName}</dd></dl>}
          {languageError && <p role="alert">{t('languageError')}</p>}
        </section>}
        {section === 'general' && <>
          <div data-setting="media" tabIndex={-1}><MediaDependencyControls status={mediaDependencies} embedded /></div>
          <section className="settings-engine-shortcuts">
            <h2>{t('engineShortcuts')}</h2>
            <div>{shortcuts.map(([item, description, taskLabel]) => <button type="button" key={item} onClick={() => navigate(item)}>
              <SectionIcon section={item} />
              <span><strong>{t(advanced ? item : taskLabel)}</strong><small>{description}</small></span>
            </button>)}</div>
          </section>
        </>}
        {section === 'music' && <>
          <section className="settings-card" data-setting="beat" tabIndex={-1}>
            <h2>{t('beatName')}</h2>
            {!beatThisTask && <>
              {beatError ? <div role="alert"><TechnicalStatus text={beatError.summary} details={beatError.details} detailsLabel={t('details')} /></div>
                : <p role="status">{t(beatThisPresentOnDisk === undefined || beatThis === 'checking' ? 'checking'
                  : !beatThisPresentOnDisk ? 'beatThisAbsent' : beatThis === 'ready' ? 'beatThisReady' : 'beatThisDetected')}</p>}
              <div className="analysis-controls">
                {beatThisPresentOnDisk && <button type="button" disabled={packLocked || beatThis === 'checking'} onClick={() => void checkBeatThis()}>
                  {t(beatThis === 'checking' ? 'checking' : 'checkBeatThis')}
                </button>}
                {beatThisPresentOnDisk !== undefined && (!beatThisPresentOnDisk || beatError) && !confirmBeatThis &&
                  <button type="button" disabled={packLocked} onClick={() => setConfirmBeatThis(true)}>
                    {t(beatThisPresentOnDisk ? 'beatThisRepair' : 'beatThisInstall')}
                  </button>}
                {beatThisPresentOnDisk && <button type="button" disabled={packLocked || beatThis === 'checking'}
                  onClick={() => void changePack('uninstall_beat_this')}>{t('beatThisRemove')}</button>}
              </div>
              {beatThisPresentOnDisk && <small>{t('beatThisRemoveHint')}</small>}
              {confirmBeatThis && (!beatThisPresentOnDisk || beatError) && beatThisPresentOnDisk !== undefined && <>
                <p>{t('beatThisDownload', { size: bytes(10826334) })}</p>
                <div className="analysis-controls">
                  <button type="button" disabled={packLocked} onClick={() => {
                    setConfirmBeatThis(false);
                    void changePack('install_beat_this');
                  }}>{t('beatThisConfirm')}</button>
                  <button type="button" onClick={() => setConfirmBeatThis(false)}>{t('cancel')}</button>
                </div>
              </>}
            </>}
            <p>{t('beatThisPurpose')}</p>
          </section>
          <section className="settings-card">
            <label>{t('defaultMusicEngine')}
              <select data-setting="engine" value={engine} onChange={(event) => {
                const next = event.currentTarget.value;
                if (next !== 'rust' && next !== 'librosa' && !((next === 'beat_this' || next === 'hybrid') && beatThisPresentOnDisk)) return;
                try { saveStudioMusicEngine(next); setEngine(next); setSaveError(false); }
                catch { setSaveError(true); }
              }}>
                <option value="hybrid" disabled={!beatThisPresentOnDisk}>{t('hybridMusic')}</option>
                <option value="librosa">{t('preferredLibrosa')}</option>
                <option value="rust">{t('rustMusic')}</option>
                <option value="beat_this" disabled={!beatThisPresentOnDisk}>
                  {t(beatThisPresentOnDisk === false ? 'beatThisMissingOption' : 'beatName')}
                </option>
              </select>
            </label>
            {(advanced || !tipOpen) && <p>{t('musicExample')}</p>}
            <p>{t('musicPreferenceHint')}</p>
            {saveError && <p role="alert">{t('saveMusicError')}</p>}
            <dl><dt>{t('rustMusic')}</dt><dd>{t('musicDevice')} · {t('ready')}</dd></dl>
          </section>
          <section className="settings-card" data-setting="librosa" tabIndex={-1}>
            <h2>{t('librosaName')}</h2>
            <LibrosaControls status={librosa} embedded />
          </section>
        </>}
        {section === 'cuts' && <>
          <section className="settings-card">
            <h2>FFmpeg</h2>
            <p>{t('ffmpegPurpose')}</p>
            {pending(cuts)}
            {cutsInfo && <dl><dt>FFmpeg / FFprobe</dt><dd>{status(cutsInfo.ffmpeg_error)}</dd></dl>}
            <div className="analysis-controls">
              {checkButton}
              <button type="button" onClick={() => navigate('motion')}>{t('openMotion')}</button>
              <button type="button" onClick={() => navigate('hardware')}>{t('openHardware')}</button>
            </div>
          </section>
          {(cutsInfo?.hybrid_supported || destination.anchor === 'hybrid') && extraButton(t('extraCuts'))}
          {showAdvanced && (cutsInfo?.hybrid_supported || destination.anchor === 'hybrid') && <section className="settings-card" data-setting="hybrid" tabIndex={-1}>
            <h2>TransNetV2 <small>{t('transnetOptional')}</small></h2>
            <p>{t('transnetPurpose')}</p>
            {cutsInfo?.hybrid_supported ? <>
              <dl>
                <dt>TransNetV2</dt><dd>{status(cutsInfo.weights_error, t('transnetSize', { size: bytes(30_481_608) }))}</dd>
                <dt>PyTorch CPU</dt><dd>{status(cutsInfo.cpu_error)}</dd>
                <dt>PyTorch CUDA</dt><dd>{status(cutsInfo.cuda_error)}</dd>
              </dl>
              {cutsInfo.weights_error && (cutsInfo.cached_weights_available || cutsInfo.download_weights_available
                ? <button type="button" disabled={packLocked} onClick={() => void changePack('install_transnet')}>
                  {t(cutsInfo.weights_present ? 'transnetRepair' : cutsInfo.cached_weights_available ? 'transnetCached' : 'transnetDownload')}
                </button>
                : <p>{t('transnetMissing')}</p>)}
              {cutsInfo.weights_present && <button type="button" disabled={packLocked}
                onClick={() => void changePack('uninstall_transnet')}>{t('transnetUninstall')}</button>}
              <details>
                <summary>{t(cutsInfo.weights_error ? 'transnetChoose' : 'transnetReplace')}</summary>
                <p>{t('transnetVerify')}</p>
                <button type="button" disabled={packLocked} onClick={() => void changePack('import_transnet')}>{t('transnetSelect')}</button>
              </details>
              {(cutsInfo.cpu_error || cutsInfo.cpu_update_available) && <button type="button" disabled={packLocked} onClick={() => void changePack('install_cuts_cpu')}>
                {cutsInfo.cpu_update_available ? t('updateModel', { model: 'PyTorch CPU' }) : t('installCutsCpu')}
              </button>}
            </> : cutsInfo && <p>{t('transnetUnsupported')}</p>}
          </section>}
        </>}
        {section === 'motion' && <section className="settings-card">
          <h2>Search+</h2>
          <p>{t('motionPurpose')}</p>
          {pending(cuts)}
          {cutsInfo && <dl><dt>Python / NumPy / OpenCV</dt><dd>{status(cutsInfo.visual_error)}</dd></dl>}
          {cutsInfo?.supported && cutsInfo.visual_error && <p>{t('motionRequires')}</p>}
          <div className="analysis-controls">
            {checkButton}
            {cutsInfo?.supported && cutsInfo.visual_error && <button type="button" disabled={packLocked}
              onClick={() => void changePack('install_visual')}>{t('installVisual')}</button>}
          </div>
        </section>}
        {section === 'images' && <section className="settings-card">
          <h2>SigLIP 2 NaFlex</h2>
          <p>{t('imagePurpose')}</p>
          {pending(semantic)}
          {semanticInfo && <>
            <dl>
              <dt>SigLIP 2</dt><dd>{t(semanticInfo.installed ? 'installed' : 'notInstalled')}</dd>
              <dt>Apache 2.0</dt><dd>{t('modelSize', { size: bytes(semanticInfo.model_bytes) })}</dd>
              {semanticInfo.installed && <><dt>{t('hardware')}</dt><dd>{t('localInference', {
                device: semanticInfo.cuda_installed ? 'NVIDIA CUDA 12.8' : 'CPU',
              })}</dd></>}
            </dl>
            <Details label={t('details')}>{t('modelRevision', { revision: semanticInfo.revision })}</Details>
            {!semanticInfo.installed && <p>{t('siglipRequirements')}</p>}
            {semanticInfo.installed && <p>{t('modelRepairHint')}</p>}
            {semanticInfo.cuda_update_available && <p>{t('cudaUpdateHint')}{' '}
              <button type="button" onClick={() => navigate('hardware', 'cuda')}>{t('openHardware')}</button></p>}
            {semanticInfo.supported ? <div className="analysis-controls">
              {semanticInfo.installed && <button type="button" disabled={packLocked} onClick={() => void changePack('install')}>
                {t(semanticInfo.update_available ? 'updateModel' : 'repairModel', { model: 'SigLIP 2' })}
              </button>}
              <button type="button" disabled={packLocked}
              onClick={() => void changePack(semanticInfo.installed ? 'uninstall' : 'install')}>
              {t(semanticInfo.installed ? 'uninstallSiglip' : 'installSiglip')}
              </button>
            </div> : <p>{t('supportedPlatforms')}</p>}
          </>}
        </section>}
        {section === 'images' && extraButton(t('extraImages'))}
        {section === 'images' && showAdvanced && <section className="settings-card" data-setting="wd" tabIndex={-1}>
          <h2>{t('wdTagger')}</h2>
          <p>{t('wdPurpose')}</p>
          {pending(wd)}
          {wdInfo && (wdInfo.supported ? <>
            <label>{t('wdSelection')}{' '}
              <select value={wdInfo.selected ?? ''} disabled={packLocked} onChange={(event) => {
                const value = event.currentTarget.value;
                void selectWd(value === 'vit' || value === 'eva02' ? value : null);
              }}>
                <option value="">{t('wdDisabled')}</option>
                {wdInfo.models.filter(({ installed, variant }) => installed || variant === wdInfo.selected)
                  .map(({ variant }) => <option key={variant} value={variant}>{wdNames[variant]}</option>)}
              </select>
            </label>
            {wdSelectionError && <p role="alert">{t('wdSelectFailed')}</p>}
            <p>{t('wdUsage')}</p>
            {wdInfo.update_available && <p>{t('wdSharedUpdate')}</p>}
            {wdInfo.models.map(({ variant, installed, model_bytes }) => <div key={variant} className="analysis-controls">
              <strong>{wdNames[variant]}</strong>
              <span>{t(installed ? 'installed' : 'notInstalled')} · {t('modelSize', { size: bytes(model_bytes) })}</span>
              {installed && <button type="button" disabled={packLocked} onClick={() => void changePack('install_wd', variant)}>
                {t(wdInfo.update_available ? 'updateModel' : 'repairModel', { model: wdNames[variant] })}
              </button>}
              <button type="button" disabled={packLocked} onClick={() => void changePack(installed ? 'uninstall_wd' : 'install_wd', variant)}>
                {t(installed ? 'wdUninstall' : 'wdInstall', { model: wdNames[variant] })}
              </button>
            </div>)}
          </> : <p>{t('supportedPlatforms')}</p>)}
        </section>}
        {section === 'hardware' && <>
          <section className="settings-card">
            <p>{t('hardwarePurpose')}</p>
            {pending(inventory.hardware, t('checkingHardware'))}
            {hardware && <dl>
              <dt>CPU</dt><dd>{hardware.cpu_threads == null ? t('unknown') : count('threadsOne', 'threadsOther', hardware.cpu_threads)}</dd>
              <dt>{t('ram')}</dt><dd>{size(hardware.ram_bytes)}</dd>
              {hardware.gpus.map(({ name, dedicated_bytes, free_dedicated_bytes, local_budget_remaining_bytes }, index) => <div key={`${name}:${index}`}>
                <dt>{name}</dt><dd>{t('vram', { size: size(dedicated_bytes) })}
                  {free_dedicated_bytes != null && <><br />{t('freeVram', { size: size(free_dedicated_bytes) })}</>}
                  {local_budget_remaining_bytes != null && <><br />{t('dxgi', { size: size(local_budget_remaining_bytes) })}</>}
                </dd>
              </div>)}
              {!hardware.gpus.length && <><dt>GPU</dt><dd>{t('noGpu')}</dd></>}
            </dl>}
            <button type="button" data-setting="encoders" disabled={detecting} onClick={() => void detect()}>
              {t(detecting ? 'checking' : encoders ? 'retestEncoders' : 'testEncoders')}
            </button>
            {encoders && ('details' in encoders
              ? <div role="alert"><TechnicalStatus text={t('encoderError')} details={encoders.details} detailsLabel={t('details')} /></div>
              : <p role="status">{encoders.value.length
                ? encoders.value.map(({ encoder, device }) => device ? `${encoder} (${device})` : encoder).join(', ')
                : t('cpuOnlyEncoder')}</p>)}
          </section>
          {extraButton(t('extraHardware'))}
          {showAdvanced && <section className="settings-card" data-setting="cuda" tabIndex={-1}>
            <h2>{t('nvidiaAcceleration')}</h2>
            {pending(cuts)}
            {pending(semantic)}
            {cutsInfo && <dl>
              <dt>NVDEC</dt><dd>{status(cutsInfo.nvdec_error)}</dd>
              {cutsInfo.hybrid_supported && <><dt>PyTorch CUDA</dt><dd>{status(cutsInfo.cuda_error)}</dd></>}
            </dl>}
            <p>{t('sharedCuda')}</p>
            <details><summary>{t('details')}</summary><p>{t('cudaRequirements')}</p></details>
            <div className="analysis-controls">
              {checkButton}
              {semanticInfo?.cuda_installed ? <>
                <button type="button" disabled={packLocked}
                  onClick={() => void changePack(semanticInfo.installed ? 'install_cuda' : 'install_cuts_cuda')}>
                  {t(semanticInfo.cuda_update_available ? 'updateModel' : 'repairModel', { model: 'PyTorch CUDA' })}
                </button>
                <button type="button" disabled={packLocked}
                  onClick={() => void changePack('uninstall_cuda')}>{t('uninstallCuda')}</button>
              </> : cutsInfo?.hybrid_supported && !cutsInfo.inventory_only && cutsInfo.cuda_error && !cutsInfo.nvdec_error
                ? <button type="button" disabled={packLocked} onClick={() => void changePack('install_cuts_cuda')}>{t('installCuda')}</button>
                : semanticInfo?.supported && semanticInfo.installed && !semanticInfo.cuda_installed && <button type="button" disabled={packLocked}
                  onClick={() => void changePack('install_cuda')}>{t('installCuda')}</button>}
            </div>
          </section>}
        </>}
        {section === 'storage' && <section className="settings-card">
          <p>{t('storageScope')}</p>
          {pending(inventory.storage, t('checkingStorage'))}
          {storage && <dl>
            <dt>{t('sceneStorage')}</dt><dd>{size(storage.scene_index_bytes)}</dd>
            <dt>{t('thumbnailStorage')}</dt><dd>{size(storage.thumbnail_bytes)}</dd>
            <dt>{t('proxyStorage')}</dt><dd>{size(storage.proxy_bytes)}</dd>
            <dt>{t('modelStorage')}</dt><dd>{size(storage.model_bytes)}</dd>
            <dt>{t('temporaryStorage')}</dt><dd>{size(storage.temporary_bytes)}</dd>
            <dt>{t('musicStorage')}</dt><dd>{size(storage.local_music_bytes)}</dd>
          </dl>}
        </section>}
        {section === 'credits' && <section className="settings-card">
          <p>{t('creditLibrosa')}</p>
          <p>{t('creditWd')}</p>
          <Details label={t('creditAmvTools')}>{amvToolsLicense}</Details>
        </section>}
      </section>
    </div>
  </main>;
}
