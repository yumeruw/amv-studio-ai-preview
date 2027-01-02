import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import logo from './assets/branding/amv-studio-mascot-ui.png';
import { useLocale } from './LocaleProvider';
import { createLocalizer } from './localization';
import { agentStatus } from './localAgentApi';
import {
  errorMessage, readIntelligenceSettings, semanticModelStatus,
  visualSetupStatus, wdTaggerStatus, type IntelligenceSettings, type SemanticOperation,
} from './projectApi';
import { invalidateDependencyStatus, readMediaStatus, readMusicStatus } from './DependencySetup';
import { cancelSettingsInstall, runSettingsInstall } from './runSettingsInstall';
import { getSettingsInstallTask, subscribeSettingsInstallTask, type SettingsInstallKind } from './settingsInstallTask';
import { changeSetupSelection, chooseProfile, coreSetupComponents, optionalSetupComponents, readSetup, saveSetup,
  type SetupChoice, type SetupComponent } from './setupPreferences';
import { setupMessages } from './setupMessages';
import { agentMessages } from './agentMessages';
import InstallProgress from './InstallProgress';
import './InitialSetup.css';

type Status = {
  needsVcRuntime?: boolean;
  state: 'ready' | 'detected' | 'missing' | 'repair' | 'unavailable' | 'checkFailed';
  details?: string | null;
  download?: number | null;
  disk?: number;
  model?: boolean;
};
type Inventory = Partial<Record<SetupComponent, Status>>;
const installSteps = {
  media: { kind: 'install_media' },
  music: { kind: 'install_librosa' },
  visual: { kind: 'install_visual' },
  semantic: { kind: 'install' },
  cuda: { kind: 'install_cuda' },
  wdVit: { kind: 'install_wd', variant: 'vit', activate_if_unset: true },
  wdEva: { kind: 'install_wd', variant: 'eva02', activate_if_unset: true },
  agentCpu: { kind: 'install_agent_cpu' },
  agentCuda: { kind: 'install_agent_cuda' },
} as const satisfies Record<SetupComponent, { kind: SettingsInstallKind } | SemanticOperation>;

const descriptions = {
  media: 'mediaInfo', music: 'musicInfo', visual: 'visualInfo', semantic: 'semanticInfo',
  cuda: 'cudaInfo', wdVit: 'wdInfo', wdEva: 'wdInfo', agentCpu: 'agentInfo', agentCuda: 'agentInfo',
} as const;
const profiles = ['essential', 'recommended', 'custom'] as const;

function failure(cause: unknown): Status {
  return { state: 'checkFailed', details: errorMessage(cause, '') };
}

export default function InitialSetup({ onFinish }: { onFinish?: () => void }) {
  const { locale } = useLocale();
  const { t, bytes, percent } = createLocalizer(locale, setupMessages);
  const [saved, setSaved] = useState(() => readSetup(() => localStorage));
  const [choice, setChoice] = useState<SetupChoice>(() => saved ?? chooseProfile('recommended'));
  const [inventory, setInventory] = useState<Inventory>({});
  const [hardware, setHardware] = useState<IntelligenceSettings>();
  const [platform, setPlatform] = useState<string>();
  const [hardwareFailed, setHardwareFailed] = useState(false);
  const [scan, setScan] = useState<SetupComponent[]>();
  const [active, setActive] = useState<SetupComponent>();
  const [errors, setErrors] = useState<Partial<Record<SetupComponent, string>>>({});
  const [interrupted, setInterrupted] = useState<SetupComponent>();
  const [saveError, setSaveError] = useState(false);
  const [finished, setFinished] = useState(false);
  const running = useRef(false);
  const stop = useRef(false);
  const mounted = useRef(false);
  const task = useSyncExternalStore(subscribeSettingsInstallTask, getSettingsInstallTask, getSettingsInstallTask);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; stop.current = true; };
  }, []);

  useEffect(() => {
    let current = true;
    const publish = (next: Inventory) => { if (current) setInventory((previous) => ({ ...previous, ...next })); };
    void readMediaStatus(Boolean(scan)).then((value) => {
      if (current) setPlatform(value.platform);
      publish({ media: {
        state: value.version ? 'ready' : !value.can_install ? 'unavailable' : value.details ? 'repair' : 'missing',
        details: value.details, download: value.download_bytes, disk: value.disk_bytes ?? undefined,
      } });
    }, (cause) => publish({ media: failure(cause) }));
    void readMusicStatus(scan?.includes('music')).then((value) => publish({ music: {
      state: value.ready ? 'ready' : !value.supported ? 'unavailable' : !value.present ? 'missing'
        : value.verified === false ? 'detected' : 'repair', details: value.details,
    } }), (cause) => publish({ music: failure(cause) }));
    void visualSetupStatus(scan?.includes('visual')).then((value) => publish({ visual: {
      state: value.ready ? 'ready' : !value.supported ? 'unavailable' : !value.present ? 'missing'
        : value.verified === false ? 'detected' : 'repair',
    } }), (cause) => publish({ visual: failure(cause) }));
    void semanticModelStatus().then((value) => publish({
      semantic: { state: !value.supported ? 'unavailable' : value.installed ? 'detected' : 'missing',
        model: true, disk: value.model_bytes, download: value.installed ? null : value.model_bytes },
      cuda: { state: !value.supported ? 'unavailable' : value.cuda_installed ? 'detected' : 'missing' },
    }), (cause) => publish({ semantic: failure(cause), cuda: failure(cause) }));
    void wdTaggerStatus().then((value) => {
      const next: Inventory = {};
      for (const model of value.models) {
        next[model.variant === 'vit' ? 'wdVit' : 'wdEva'] = {
          state: !value.supported ? 'unavailable' : model.installed ? 'detected' : 'missing',
          model: true, disk: model.model_bytes, download: model.installed ? null : model.model_bytes,
        };
      }
      publish(next);
    }, (cause) => publish({ wdVit: failure(cause), wdEva: failure(cause) }));
    void agentStatus().then((packs) => {
      const next: Inventory = { agentCpu: { state: 'unavailable' }, agentCuda: { state: 'unavailable' } };
      for (const pack of packs) {
        next[pack.device === 'cuda' ? 'agentCuda' : 'agentCpu'] = {
          state: pack.installed ? 'detected' : 'missing', download: pack.download_bytes, disk: pack.bytes,
          needsVcRuntime: pack.needs_vc_runtime,
        };
      }
      publish(next);
    }, (cause) => publish({ agentCpu: failure(cause), agentCuda: failure(cause) }));
    void readIntelligenceSettings('hardware').then((value) => { if (current) setHardware(value); },
      () => { if (current) setHardwareFailed(true); });
    return () => { current = false; };
  }, [scan]);

  const selected = choice.selected;
  const nvidiaMissing = Boolean(hardware?.gpus.length) && !hardware?.gpus.some(({ name }) => /nvidia/i.test(name));
  const statusOf = (id: SetupComponent) => nvidiaMissing && (id === 'cuda' || id === 'agentCuda')
    && inventory[id]?.state === 'missing' ? { ...inventory[id], state: 'unavailable' as const } : inventory[id];
  const statuses = selected.map(statusOf);
  const anyUnavailable = statuses.some((status) => status?.state === 'unavailable');
  const scanPending = statuses.some((status) => !status);
  const canRun = statuses.every((status) => status && status.state !== 'unavailable' && status.state !== 'checkFailed');
  const allReady = statuses.every((status) => status?.state === 'ready');
  const canVerifyLocally = !allReady && selected.every((id) => {
    const state = statusOf(id)?.state;
    return state === 'ready' || ((id === 'music' || id === 'visual') && state === 'detected');
  });
  const recheck = () => {
    setFinished(false);
    setErrors({});
    setInterrupted(undefined);
    setInventory({});
    setHardware(undefined);
    setHardwareFailed(false);
    setScan([...selected]);
  };
  const mediaReady = inventory.media?.state === 'ready';
  const locked = Boolean(active || task);
  const hasErrors = selected.some((id) => errors[id] !== undefined);
  const needsRepair = statuses.some((status) => status?.state === 'repair');
  const optionalSelected = optionalSetupComponents.some((id) => selected.includes(id));
  const persist = (pending: boolean) => {
    try {
      const configured = !pending || saved?.configured === true;
      saveSetup(localStorage, choice, pending, configured);
      setSaved({ ...choice, pending, configured });
      setSaveError(false);
      return true;
    } catch { setSaveError(true); return false; }
  };
  const finish = () => {
    if (!persist(false)) return;
    setFinished(true);
    onFinish?.();
  };
  const updateChoice = (next: SetupChoice) => {
    setChoice(next);
    setFinished(false);
    setInterrupted(undefined);
  };
  const install = async () => {
    if (running.current || getSettingsInstallTask() || !canRun) return;
    if (allReady) { finish(); return; }
    if (!persist(true)) return;
    running.current = true;
    stop.current = false;
    let failed = false;
    let semanticFailed = false;
    for (const id of selected) {
      if (statusOf(id)?.state === 'ready') continue;
      if (stop.current || !mounted.current) break;
      if (id === 'cuda' && semanticFailed) continue;
      setActive(id);
      setInterrupted(undefined);
      setErrors((previous) => ({ ...previous, [id]: undefined }));
      const step = installSteps[id];
      const result = await runSettingsInstall(step.kind, step.kind.startsWith('install_agent') ? undefined : step as SemanticOperation,
        { verifyAgent: true, afterInstall: () => invalidateDependencyStatus(step.kind) });
      if (!mounted.current) break;
      if (result?.state === 'completed') {
        setInventory((previous) => ({ ...previous, [id]: { ...previous[id], state: 'ready', details: null, download: 0, needsVcRuntime: false } }));
      } else if (result?.state === 'failed') {
        setErrors((previous) => ({ ...previous, [id]: result.details }));
        failed = true;
        if (id === 'semantic') semanticFailed = true;
        if (id === 'media') break;
      } else { setInterrupted(id); stop.current = true; }
    }
    running.current = false;
    if (!mounted.current) return;
    setActive(undefined);
    if (!failed && !stop.current) finish();
  };

  const renderComponent = (id: SetupComponent) => {
    const status = statusOf(id);
    const selectedHere = selected.includes(id);
    const current = active === id;
    const progress = current ? task?.progress : undefined;
    const ratio = progress?.total ? Math.min(1, progress.completed / progress.total) : undefined;
    const details = errors[id] ?? status?.details;
    const label = current
      ? task?.cancelling ? 'cancelling' : progress?.stage === 'download' ? 'downloading'
        : progress?.stage === 'extract' ? 'extracting' : progress && ['runtime', 'dependencies', 'python'].includes(progress.stage) ? 'preparing' : 'checking'
      : errors[id] !== undefined ? 'failed' : interrupted === id ? 'cancelled'
        : active && selectedHere && status?.state !== 'ready' ? 'queued' : status?.state ?? 'checking';
    return <li key={id} className="setup-component" data-selected={selectedHere}>
      <label className="setup-component-select">
        <input type="checkbox" checked={selectedHere} disabled={id === 'media' || locked || (!selectedHere && status?.state === 'unavailable')}
          onChange={(event) => updateChoice(changeSetupSelection(choice, id, event.currentTarget.checked))} />
        <span><strong>{t(id)}</strong><small>{t(descriptions[id])}</small></span>
      </label>
      <div className="setup-component-status" data-state={label} role={current || label === 'failed' ? 'status' : undefined}>
        {id === 'media' && <small>{t('required')}</small>}
        <span>{t(label)}{ratio !== undefined && ` ${percent(ratio)}`}</span>
      </div>
      {(status?.download != null && status.download > 0 || status?.disk) && <small className="setup-component-sizes">
        {status?.download != null && status.download > 0 && <span>{t(status.model ? 'modelDownload' : 'download', { size: bytes(status.download) })}</span>}
        {status?.disk && <span>{t(status.model ? 'modelSize' : 'disk', { size: bytes(status.disk) })}</span>}
      </small>}
      {current && <InstallProgress task={task} label={t(id)} />}
      {selectedHere && (status?.needsVcRuntime || details === 'vcRuntimeMissing') &&
        <small style={{ gridColumn: '1 / -1', userSelect: 'text', overflowWrap: 'anywhere' }}>
          {createLocalizer(locale, agentMessages).t('vcRuntimeMissing')}
        </small>}
      {details && details !== 'vcRuntimeMissing' && <details className="operation-error-details"><summary>{t('details')}</summary><pre>{details}</pre></details>}
    </li>;
  };

  const content = <div className="setup-content">
    <p>{t(onFinish ? 'intro' : 'settingsIntro')}</p>
    <fieldset className="setup-profiles" disabled={locked}>
      <legend>{t('profiles')}</legend>
      {profiles.map((profile) => <label key={profile} data-selected={choice.profile === profile}>
        <input type="radio" name="setup-profile" checked={choice.profile === profile}
          onChange={() => updateChoice(profile === 'custom' ? { ...choice, profile } : chooseProfile(profile))} />
        <span><strong>{t(profile)}</strong><small>{t(`${profile}Info`)}</small></span>
      </label>)}
    </fieldset>
    <div className="setup-hardware" role="status">
      <strong>{t('hardware')}</strong>
      {hardware ? <span>{[
        hardware.cpu_threads != null && t('cpu', { count: hardware.cpu_threads }),
        hardware.ram_bytes != null && t('ram', { size: bytes(hardware.ram_bytes) }),
        ...(hardware.gpus.length ? hardware.gpus.map((gpu) => gpu.name) : [t('graphics')]),
      ].filter(Boolean).join(' · ')}</span> : <span>{t(hardwareFailed ? 'checkFailed' : 'checking')}</span>}
    </div>
    <section>
      <h2>{t('components')}</h2>
      <ul className="setup-components">{coreSetupComponents.map(renderComponent)}</ul>
    </section>
    <details className="setup-optional" open={choice.profile === 'custom' || optionalSelected}>
      <summary>{t('optional')}</summary>
      <ul className="setup-components">{optionalSetupComponents.map(renderComponent)}</ul>
      <p>{t('advanced')}</p>
    </details>
    {selected.some((id) => id !== 'media' && id !== 'agentCpu' && id !== 'agentCuda') && <p>{t('python')}</p>}
    {selected.some((id) => statusOf(id)?.disk) && <p>{t('extraDisk')}</p>}
    {platform === 'linux' && inventory.media?.state !== 'ready' && <p>{t(inventory.media?.state === 'unavailable' ? 'mediaManual' : 'linuxPermission')}</p>}
  </div>;
  const actions = <footer className="initial-setup-actions">
    {!locked && (finished || !allReady) && <p role="status">{t(finished ? 'done' : canVerifyLocally ? 'localCheck' : anyUnavailable ? 'chooseAvailable' : hasErrors ? 'retryHint'
      : saved?.pending ? 'resumeHint' : !canRun && !scanPending ? 'blockedHint' : 'consent')}</p>}
    {task && !active && <p role="status">{t('locked')}</p>}
    {saveError && <p role="alert">{t('saveError')}</p>}
    {mediaReady && !allReady && !locked && (hasErrors || saved?.pending || anyUnavailable) && <p>{t('optionalLater')}</p>}
    <div className="analysis-controls">
      {active ? <button type="button" disabled={task?.cancelling} onClick={() => {
        stop.current = true;
        void cancelSettingsInstall();
      }}>{t(task?.cancelling ? 'cancelling' : 'stop')}</button> : <>
        {!canVerifyLocally && <button type="button" disabled={locked || scanPending} onClick={recheck}>{t('recheck')}</button>}
        {mediaReady && !allReady && (hasErrors || saved?.pending || anyUnavailable) &&
          <button type="button" disabled={locked} onClick={finish}>{t('continue')}</button>}
        {!finished && <button type="button" className="setup-primary" disabled={locked || !canRun} onClick={canVerifyLocally ? recheck : () => void install()}>
          {t(allReady ? onFinish ? 'start' : 'finish' : canVerifyLocally ? 'verifyInstalled' : hasErrors ? 'retry' : saved?.pending ? 'resume'
            : needsRepair ? 'repairAndVerify' : 'install')}
        </button>}
      </>}
    </div>
  </footer>;
  if (!onFinish) return <div className="setup-panel setup-embedded">{content}{actions}</div>;
  return <main className="app setup-screen">
    <section className="setup-panel" aria-labelledby="setup-title">
      <header className="setup-header">
        <img src={logo} alt="" />
        <h1 id="setup-title">{t('title')}</h1>
      </header>
      {content}
      {actions}
    </section>
  </main>;
}
