import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import amvMascotLogo from './assets/branding/amv-studio-mascot-ui.png';
import amvToolsLicense from '../docs/AMV_TOOLS_LICENSE.txt?raw';
import {
  cancelSemanticJob, checkBeatThisInstallation, detectH264Hardware, errorMessage,
  invalidateVisualToolsStatus, publishVisualToolsStatus, readIntelligenceSettings,
  runSemanticJob, semanticModelStatus, visualToolsStatus, wdTaggerStatus,
  type AvailableH264Encoder, type IntelligenceSettings, type IntelligenceSettingsScope,
  type SemanticModelStatus, type VisualToolsStatus, type WdStatus, type WdVariant,
} from './projectApi';
import { createLocalizer, releasedLocales, type LanguagePreference } from './localization';
import { useLocale } from './LocaleProvider';
import { settingsMessages } from './settingsMessages';
import { agentMessages, agentRuntimeLabels } from './agentMessages';
import { agentContextSizes, agentStatus, installAgentPack, preloadAgent, readAgentResources, removeAgentPack, saveAgentResources,
  stopAgent, unloadAgent, useAgentRuntime, validContextSize, type AgentPack, type AgentResources } from './localAgentApi';
import { readStudioMusicEngine, saveStudioMusicEngine } from './studioPreferences';
import { LibrosaControls, MediaDependencyControls, useLibrosa, type MediaDependencyState } from './DependencySetup';
import {
  finishSettingsInstallTask, getSettingsInstallResult, getSettingsInstallTask, markSettingsInstallCancelling,
  startSettingsInstallTask, subscribeSettingsInstallTask, updateSettingsInstallProgress,
  type SettingsInstallKind, type SettingsInstallResult,
} from './settingsInstallTask';

const sections = ['general', 'agent', 'music', 'cuts', 'motion', 'images', 'hardware', 'storage', 'credits'] as const;
const wdNames: Record<WdVariant, string> = { vit: 'ViT v3', eva02: 'EVA02 Large v3' };
type Section = typeof sections[number];
type Query<T> = { value: T } | { details: string };
type Localizer = ReturnType<typeof createLocalizer<keyof typeof settingsMessages>>;

interface SettingsScreenProps {
  variant?: 'page' | 'overlay';
  initialSection?: 'cuts';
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

function taskMessage({ t }: Localizer, task: NonNullable<ReturnType<typeof getSettingsInstallTask>>) {
  if (task.cancelling) return t('cancelling');
  if (task.kind === 'import_transnet') return t('packImporting');
  if (task.kind === 'uninstall' || task.kind === 'uninstall_cuda' || task.kind === 'uninstall_wd' || task.kind === 'remove_agent') return t('packRemoving');
  return t(task.progress?.stage === 'download' ? 'packDownloading' : task.progress?.stage === 'verify' ? 'checking' : 'packBusy');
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
  const [agentModelAction, setAgentModelAction] = useState<string>();
  const [agentModelError, setAgentModelError] = useState<string>();
  const changeAgentResources = (resources: AgentResources) => {
    setAgentResources(resources);
    saveAgentResources(resources);
  };
  const [agentConfirmation, setAgentConfirmation] = useState<AgentPack | 'remove'>();
  const [section, setSection] = useState<Section>(initialSection ?? 'general');
  const agentRuntime = useAgentRuntime(section === 'agent');
  const installedPacks = agentPacks && 'value' in agentPacks ? agentPacks.value.filter(({ installed }) => installed) : [];
  const preferredPack = installedPacks.find(({ recommended }) => recommended) ?? installedPacks[0];
  const contextTokens = agentResources.contextTokens;
  const contextChoice = customContext !== undefined ? 'custom'
    : contextTokens === null ? 'auto' : agentContextSizes.includes(contextTokens) ? String(contextTokens) : 'custom';
  const customValue = customContext ?? String(contextTokens ?? 8192);
  const estimatedMemoryRisk = preferredPack?.estimated_context_budget != null
    && (contextTokens ?? preferredPack.automatic_context) > preferredPack.estimated_context_budget;
  const runAgentModelAction = async (load: boolean) => {
    if (load && !preferredPack) return;
    const id = crypto.randomUUID();
    setAgentModelAction(id);
    setAgentModelError(undefined);
    try {
      if (load && preferredPack) await preloadAgent(id, preferredPack.device, agentResources);
      else await unloadAgent();
    } catch (cause) {
      const code = errorDetails(cause);
      if (code !== 'cancelled') setAgentModelError(code);
    } finally { setAgentModelAction(undefined); }
  };
  const body = useRef<HTMLElement>(null);
  const focusHeading = useRef(false);
  const [languageError, setLanguageError] = useState(false);
  const [engine, setEngine] = useState(readStudioMusicEngine);
  const [saveError, setSaveError] = useState(false);
  const [inventory, setInventory] = useState<Partial<Record<IntelligenceSettingsScope, Query<IntelligenceSettings>>>>({});
  const [encoders, setEncoders] = useState<Query<AvailableH264Encoder[]>>();
  const [detecting, setDetecting] = useState(false);
  const [beatThis, setBeatThis] = useState<'checking' | 'ready' | 'absent'>();
  const [semantic, setSemantic] = useState<Query<SemanticModelStatus>>();
  const [wd, setWd] = useState<Query<WdStatus>>();
  const [selectingWd, setSelectingWd] = useState(false);
  const [wdSelectionError, setWdSelectionError] = useState(false);
  const [cuts, setCuts] = useState<Query<VisualToolsStatus>>();
  const [checkingCuts, setCheckingCuts] = useState(false);
  const task = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask, getSettingsInstallTask);
  const result = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallResult, getSettingsInstallResult);
  const taskProgress = task?.progress?.total ? Math.min(.99, task.progress.completed / task.progress.total) : undefined;
  const needsCuts = section === 'cuts' || section === 'motion' || section === 'hardware';
  const needsSemantic = section === 'images' || section === 'hardware';
  const scope = inventoryScope(section);
  const librosa = useLibrosa(section === 'music');

  useEffect(() => { if (initialSection) setSection(initialSection); }, [initialSection]);
  useEffect(() => {
    if (section !== 'agent' || task) return;
    let active = true;
    void agentStatus().then((value) => { if (active) setAgentPacks({ value }); },
      (cause) => { if (active) setAgentPacks({ details: errorDetails(cause) }); });
    return () => { active = false; };
  }, [section, task?.id]);
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
    if (!focusHeading.current) return;
    focusHeading.current = false;
    body.current?.querySelector('h1')?.focus();
  }, [section]);

  useEffect(() => {
    if (!scope) return;
    let current = true;
    void readIntelligenceSettings(scope).then(
      (value) => { if (current) setInventory((old) => ({ ...old, [scope]: { value } })); },
      (cause) => { if (current) setInventory((old) => ({ ...old, [scope]: { details: errorDetails(cause) } })); },
    );
    return () => { current = false; };
  }, [scope]);

  useEffect(() => {
    if (!needsCuts || task?.id) return;
    let current = true;
    void visualToolsStatus().then(
      (value) => { if (current) setCuts({ value }); },
      (cause) => { if (current) setCuts({ details: errorDetails(cause) }); },
    );
    return () => { current = false; };
  }, [needsCuts, task?.id]);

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
    if (section !== 'images' || task?.id) return;
    let active = true;
    void wdTaggerStatus().then((value) => { if (active) setWd({ value }); },
      (cause) => { if (active) setWd({ details: errorDetails(cause) }); });
    return () => { active = false; };
  }, [section, task?.id]);

  const selectWd = async (variant: WdVariant | null) => {
    setSelectingWd(true);
    setWdSelectionError(false);
    try {
      const output = await runSemanticJob(crypto.randomUUID(), { kind: 'select_wd', variant });
      if (output.kind === 'wd') setWd({ value: output.status });
    } catch { setWdSelectionError(true); }
    finally { setSelectingWd(false); }
  };

  const changePack = async (kind: SettingsInstallKind, variant?: WdVariant) => {
    const id = crypto.randomUUID();
    if (!startSettingsInstallTask(id, kind)) return;
    invalidateVisualToolsStatus();
    let outcome: SettingsInstallResult;
    try {
      if (kind === 'install_agent_cpu' || kind === 'install_agent_cuda') {
        await installAgentPack(id, kind === 'install_agent_cuda' ? 'cuda' : 'cpu', (progress) =>
          updateSettingsInstallProgress(id, { stage: 'download', ...progress }));
      } else if (kind === 'remove_agent') await removeAgentPack();
      else {
        const progress = (data: Parameters<typeof updateSettingsInstallProgress>[1]) => updateSettingsInstallProgress(id, data);
        const output = kind === 'install_wd' || kind === 'uninstall_wd'
          ? await runSemanticJob(id, { kind, variant: variant! }, undefined, progress)
          : await runSemanticJob(id, { kind }, undefined, progress);
        if (output.kind === 'cuts') publishVisualToolsStatus(output.status);
        if (output.kind === 'wd') setWd({ value: output.status });
      }
      outcome = { kind, state: 'completed' };
    } catch (cause) {
      outcome = getSettingsInstallTask()?.cancelling
        ? { kind, state: 'cancelled' }
        : { kind, state: 'failed', details: errorDetails(cause) };
    }
    finishSettingsInstallTask(id, outcome);
  };

  const navigate = (next: Section) => {
    if (next === section) return;
    setAgentConfirmation(undefined);
    focusHeading.current = true;
    setSection(next);
  };

  const cancelPack = async () => {
    if (!task || task.cancelling) return;
    try {
      if (task.kind === 'install_agent_cpu' || task.kind === 'install_agent_cuda') {
        markSettingsInstallCancelling(task.id);
        await stopAgent(task.id);
      } else if (await cancelSemanticJob(task.id)) markSettingsInstallCancelling(task.id);
    } catch {
      // The terminal result stays responsible for reporting installation failures.
    }
  };

  const refreshCuts = async () => {
    if (checkingCuts || task) return;
    setCheckingCuts(true);
    try { setCuts({ value: await visualToolsStatus(true) }); }
    catch (cause) { setCuts({ details: errorDetails(cause) }); }
    finally { setCheckingCuts(false); }
  };

  const detect = async () => {
    setDetecting(true);
    try { setEncoders({ value: await detectH264Hardware(encoders !== undefined) }); }
    catch (cause) { setEncoders({ details: errorDetails(cause) }); }
    finally { setDetecting(false); }
  };

  const checkBeatThis = async () => {
    setBeatThis('checking');
    try { await checkBeatThisInstallation(); setBeatThis('ready'); }
    catch { setBeatThis('absent'); }
  };

  const size = (value?: number | null) => value == null ? t('unknown') : bytes(value);
  const packLocked = Boolean(task) || checkingCuts || selectingWd;
  const cutsInfo = cuts && 'value' in cuts ? cuts.value : undefined;
  const semanticInfo = semantic && 'value' in semantic ? semantic.value : undefined;
  const wdInfo = wd && 'value' in wd ? wd.value : undefined;
  const checkButton = <button type="button" onClick={() => void refreshCuts()} disabled={packLocked || !cuts}>
    {t(checkingCuts ? 'checking' : 'check')}
  </button>;
  const status = (details?: string | null, ok = t('ready')) => <TechnicalStatus
    text={details ? t('unavailable') : ok} details={details} detailsLabel={t('details')} />;
  const pending = (query: Query<unknown> | undefined, message = t('checking')) => !query
    ? <p role="status">{message}</p>
    : 'details' in query
      ? <div role="alert"><TechnicalStatus text={t('unavailable')} details={query.details} detailsLabel={t('details')} /></div>
      : null;
  const hardware = inventory.hardware && 'value' in inventory.hardware ? inventory.hardware.value : undefined;
  const storage = inventory.storage && 'value' in inventory.storage ? inventory.storage.value : undefined;
  const languageName = locale === 'fr' ? 'Français' : 'English';

  return <main className={`settings-screen settings-screen-${variant}`}>
    <header className="settings-header">
      <button type="button" className="settings-back" onClick={onBack}>
        <span aria-hidden="true">←</span>
        <span>{t(variant === 'overlay' ? 'backToEditor' : 'back')}</span>
      </button>
      <div className="settings-brand">
        <img src={amvMascotLogo} alt="" />
        <div><span>AMV STUDIO AI</span><small>MADE BY YUMERUW</small></div>
      </div>
    </header>
    <div className="settings-body">
      <nav className="settings-links" aria-label={t('navigation')}>
        {sections.map((item) => <button type="button" key={item} aria-current={item === section ? 'page' : undefined}
          onClick={() => navigate(item)}>{t(item)}</button>)}
      </nav>
      <section className="settings-content" aria-labelledby="settings-title" ref={body}>
        <p className="settings-eyebrow">{t('title')}</p>
        <h1 id="settings-title" tabIndex={-1}>{t(section)}</h1>
        {(task || result) && <section className="settings-card settings-operation">
          {task ? <div className="analysis-controls" role="status">
            <span>{taskMessage(language, task)}</span>
            <progress aria-label={taskMessage(language, task)} max={1} value={taskProgress} />
            {taskProgress !== undefined && <span>{percent(taskProgress)}</span>}
            {taskProgress === undefined && task.progress?.stage === 'download' && task.progress.completed > 0
              && <span>{bytes(task.progress.completed)}</span>}
            {task.kind !== 'import_transnet' && task.kind !== 'remove_agent' && <button type="button" disabled={task.cancelling}
              onClick={() => void cancelPack()}>{t('cancel')}</button>}
          </div> : result && <div role={result.state === 'failed' ? 'alert' : 'status'}>
            <TechnicalStatus text={t(result.state === 'failed' ? 'packError' : result.state === 'cancelled' ? 'packCancelled' : 'packDone')}
              details={result.state === 'failed' ? result.details : null} detailsLabel={t('details')} />
          </div>}
        </section>}
        {section === 'agent' && <section className="settings-card">
          <h2>{agentText('pack')}</h2>
          <p>{agentText('packPurpose')}</p><p>{agentText('packVersion')}</p><p>{agentText('packHardware')}</p>
          <label className="settings-field">{agentText('resourceMode')}
            <select value={agentResources.mode} onChange={(event) =>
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
          <label className="settings-field"><input type="checkbox" checked={agentResources.preload && agentResources.mode !== 'economy'}
            disabled={agentResources.mode === 'economy'} onChange={(event) =>
              changeAgentResources({ ...agentResources, preload: event.currentTarget.checked })} /> {agentText('preloadAtStartup')}</label>
          <label className="settings-field">{agentText('contextSize')}
            <select value={contextChoice} onChange={(event) => {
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
          {agentRuntime && <p role="status">{agentText(agentRuntimeLabels[agentRuntime.state])}
            {agentRuntime.contextTokens && ` · ${agentText('contextValue', { size: agentRuntime.contextTokens })}`}</p>}
          {(agentRuntime?.memoryRisk || estimatedMemoryRisk) && <p>{agentText('contextMemoryRisk')}</p>}
          {agentModelError && <p role="alert">{Object.prototype.hasOwnProperty.call(agentMessages, agentModelError)
            ? agentText(agentModelError as keyof typeof agentMessages) : agentText('failed')}</p>}
          {preferredPack && <div className="analysis-controls">
            <button type="button" disabled={Boolean(task || agentModelAction || agentRuntime?.state === 'active' || agentRuntime?.state === 'loading')}
              onClick={() => void runAgentModelAction(true)}>{agentText('loadModel')}</button>
            <button type="button" disabled={Boolean(task || agentModelAction || agentRuntime?.state !== 'ready')}
              onClick={() => void runAgentModelAction(false)}>{agentText('unloadModel')}</button>
            {agentModelAction && agentRuntime?.state === 'loading' && <button type="button" onClick={() =>
              void stopAgent(agentModelAction).catch(() => undefined)}>{agentText('cancel')}</button>}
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
            <select value={preference} onChange={(event) => {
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
        {section === 'general' && <MediaDependencyControls status={mediaDependencies} embedded />}
        {section === 'music' && <section className="settings-card">
          <p>{t('musicExample')}</p>
          <label>{t('defaultMusicEngine')}
            <select value={engine} onChange={(event) => {
              const next = event.currentTarget.value === 'rust' ? 'rust' : 'librosa';
              try { saveStudioMusicEngine(next); setEngine(next); setSaveError(false); }
              catch { setSaveError(true); }
            }}>
              <option value="librosa">{t('preferredLibrosa')}</option>
              <option value="rust">{t('rustMusic')}</option>
            </select>
          </label>
          <p>{t('musicPreferenceHint')}</p>
          {saveError && <p role="alert">{t('saveMusicError')}</p>}
          <LibrosaControls status={librosa} embedded />
          <dl>
            <dt>{t('rustMusic')}</dt><dd>{t('musicDevice')} · {t('ready')}</dd>
            <dt>Beat This!</dt><dd>{t('beatThisPurpose')}</dd>
          </dl>
          <button type="button" disabled={beatThis === 'checking'} onClick={() => void checkBeatThis()}>
            {t(beatThis === 'checking' ? 'checking' : 'checkBeatThis')}
          </button>
          {beatThis && beatThis !== 'checking' && <p role="status">{t(beatThis === 'ready' ? 'beatThisReady' : 'beatThisAbsent')}</p>}
        </section>}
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
          {cutsInfo?.hybrid_supported && <section className="settings-card">
            <h2>TransNetV2 <small>{t('transnetPrivate')}</small></h2>
            <p>{t('transnetPurpose')}</p>
            <dl>
              <dt>TransNetV2</dt><dd>{status(cutsInfo.weights_error, t('transnetSize', { size: bytes(30_481_608) }))}</dd>
              <dt>PyTorch CPU</dt><dd>{status(cutsInfo.cpu_error)}</dd>
              <dt>PyTorch CUDA</dt><dd>{status(cutsInfo.cuda_error)}</dd>
            </dl>
            {cutsInfo.weights_error && (cutsInfo.cached_weights_available
              ? <button type="button" disabled={packLocked} onClick={() => void changePack('install_transnet')}>{t('transnetCached')}</button>
              : <p>{t('transnetMissing')}</p>)}
            <details>
              <summary>{t(cutsInfo.weights_error ? 'transnetChoose' : 'transnetReplace')}</summary>
              <p>{t('transnetVerify')}</p>
              <button type="button" disabled={packLocked} onClick={() => void changePack('import_transnet')}>{t('transnetSelect')}</button>
            </details>
            {cutsInfo.cpu_error && <button type="button" disabled={packLocked} onClick={() => void changePack('install_cuts_cpu')}>{t('installCutsCpu')}</button>}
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
            {semanticInfo.supported ? <button type="button" disabled={packLocked}
              onClick={() => void changePack(semanticInfo.installed ? 'uninstall' : 'install')}>
              {t(semanticInfo.installed ? 'uninstallSiglip' : 'installSiglip')}
            </button> : <p>{t('supportedPlatforms')}</p>}
          </>}
        </section>}
        {section === 'images' && <section className="settings-card">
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
            {wdInfo.models.map(({ variant, installed, model_bytes }) => <div key={variant} className="analysis-controls">
              <strong>{wdNames[variant]}</strong>
              <span>{t(installed ? 'installed' : 'notInstalled')} · {t('modelSize', { size: bytes(model_bytes) })}</span>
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
            <button type="button" disabled={detecting} onClick={() => void detect()}>
              {t(detecting ? 'checking' : encoders ? 'retestEncoders' : 'testEncoders')}
            </button>
            {encoders && ('details' in encoders
              ? <div role="alert"><TechnicalStatus text={t('encoderError')} details={encoders.details} detailsLabel={t('details')} /></div>
              : <p role="status">{encoders.value.length
                ? encoders.value.map(({ encoder, device }) => device ? `${encoder} (${device})` : encoder).join(', ')
                : t('cpuOnlyEncoder')}</p>)}
          </section>
          <section className="settings-card">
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
              {semanticInfo?.cuda_installed && <button type="button" disabled={packLocked}
                onClick={() => void changePack('uninstall_cuda')}>{t('uninstallCuda')}</button>}
              {cutsInfo?.hybrid_supported && cutsInfo.cuda_error && !cutsInfo.nvdec_error
                ? <button type="button" disabled={packLocked} onClick={() => void changePack('install_cuts_cuda')}>{t('installCuda')}</button>
                : semanticInfo?.supported && semanticInfo.installed && !semanticInfo.cuda_installed && <button type="button" disabled={packLocked}
                  onClick={() => void changePack('install_cuda')}>{t('installCuda')}</button>}
            </div>
          </section>
        </>}
        {section === 'storage' && <section className="settings-card">
          <p>{t('storageScope')}</p>
          {pending(inventory.storage, t('checkingStorage'))}
          {storage && <dl>
            <dt>{t('sceneStorage')}</dt><dd>{size(storage.scene_index_bytes)}</dd>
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
