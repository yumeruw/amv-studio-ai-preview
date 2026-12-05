import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { createRoot } from 'react-dom/client';
import App from '../../src/App';
import { LocaleProvider } from '../../src/LocaleProvider';
import { defaultMusicEngine } from '../../src/studioPreferences';
import '../../src/ControlStyles.css';

const setupKey = 'amv.initial-setup.v1';
const installs: string[] = [];
let mediaReady = false;
let musicReady = false;
let visualReady = false;
let releaseDownload: (() => void) | undefined;
let rejectVisual = true;
let simulatePause = true;
let oldProfile = false;
const root = createRoot(document.querySelector('#root')!);

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function waitFor<T>(description: string, read: () => T | undefined | false): Promise<T> {
  const until = performance.now() + 4000;
  while (performance.now() < until) {
    const result = read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${description}\n${document.body.innerText}`);
}

const text = (value: string) => document.body.innerText.includes(value);
async function click(label: string) {
  (await waitFor(label, () => [...document.querySelectorAll('button')]
    .find((button) => !button.disabled && button.getClientRects().length > 0 && button.textContent?.trim() === label))).click();
}

async function start(restart: number) {
  const previous = document.querySelector('#root > *');
  root.render(<LocaleProvider key={restart}><App /></LocaleProvider>);
  await waitFor('Application remounted', () => {
    const current = document.querySelector('#root > *');
    return current !== null && current !== previous;
  });
}

async function run() {
  localStorage.clear();
  localStorage.setItem('amv.interface-language.v1', 'fr');
  localStorage.setItem('amv.studio.music-engine', 'rust');
  mockWindows('main');
  mockIPC(async (command, args: any) => {
    switch (command) {
      case 'media_dependencies_status': return { platform: 'windows', can_install: true, download_bytes: mediaReady ? 0 : 119467219,
        version: mediaReady ? '9.1' : null, details: null };
      case 'librosa_status': return { supported: true, ready: musicReady, present: musicReady, details: null };
      case 'visual_setup_status': return { supported: true, ready: visualReady, present: visualReady || oldProfile };
      case 'semantic_model_status': return { supported: true, installed: oldProfile, cuda_installed: false, model_bytes: 1500000000 };
      case 'wd_tagger_status': return { supported: true, models: [
        { variant: 'vit', installed: oldProfile, model_bytes: 350000000 }, { variant: 'eva02', installed: false, model_bytes: 440000000 },
      ] };
      case 'agent_status': return [{ device: 'cpu', installed: false, bytes: 6900000000, download_bytes: 6900000000 }];
      case 'read_intelligence_settings': return { cpu_threads: 12, ram_bytes: 16000000000, gpus: [{ name: 'AMD Radeon' }] };
      case 'list_projects': return [];
      case 'list_project_recoveries': return { snapshots: [], warnings: [] };
      case 'cancel_semantic_job': setTimeout(() => releaseDownload?.(), 0); return true;
      case 'run_semantic_job': {
        const { kind } = args.operation;
        installs.push(kind);
        if (kind === 'install_media' && simulatePause) {
          args.onProgress.onmessage({ stage: 'download', completed: 25, total: 100 });
          await new Promise<void>((resolve) => { releaseDownload = resolve; });
          simulatePause = false;
          throw new Error('cancelled');
        }
        if (kind === 'install_media') mediaReady = true;
        if (kind === 'install_librosa') musicReady = true;
        if (kind === 'install_visual' && rejectVisual) {
          rejectVisual = false;
          throw new Error('fixture: damaged environment');
        }
        if (kind === 'install_visual') visualReady = true;
        return { kind: 'dependencies' };
      }
    }
    return null;
  }, { shouldMockEvents: true });

  await start(0);
  await waitFor('First run and hardware detection', () => text('12 processeurs logiques'));
  const selected = document.querySelectorAll('.setup-component input:checked');
  assert(selected.length === 3 && text('Configuration recommandée'), 'Unexpected default components');
  assert(installs.length === 0, 'Setup started a download before consent');
  await click('Installer et vérifier');
  await waitFor('Per-component download progress', () => document.querySelector('progress')?.value === 0.25);
  await click('Interrompre');
  await waitFor('Interrupted setup is stored', () => text('Interrompu') && JSON.parse(localStorage.getItem(setupKey)!).pending);
  await start(1);
  await click('Reprendre l’installation');
  await waitFor('Visual failure and details', () => text('Échec') && document.querySelector('details pre'));
  assert(installs.join(',') === 'install_media,install_media,install_librosa,install_visual', 'Unexpected resume order');
  await click('Réparer ou réessayer');
  await waitFor('Setup completion', () => document.querySelector('.welcome-screen'));
  assert(installs.at(-1) === 'install_visual' && Number(installs.length) === 5, 'Repair reinstalled successful components');
  await start(2);
  await waitFor('Restored home without setup', () => document.querySelector('.welcome-screen'));
  assert(!JSON.parse(localStorage.getItem(setupKey)!).pending, 'Completed setup is still pending');
  assert(localStorage.getItem('amv.studio.music-engine') === 'rust', 'An explicit music engine choice was changed');
  assert(defaultMusicEngine('librosa', true) === 'librosa' && defaultMusicEngine('librosa', false) === 'rust'
    && defaultMusicEngine('rust', true) === 'rust', 'Music engine priority is incorrect');

  localStorage.removeItem(setupKey);
  oldProfile = true;
  await start(3);
  await waitFor('Upgraded profile uses ready modules', () => text('Accéder à l’accueil'));
  await click('Accéder à l’accueil');
  await waitFor('Upgraded profile reaches home', () => document.querySelector('.welcome-screen'));
  assert(Number(installs.length) === 5, 'An already installed component was reinstalled');
}

void run().then(() => (window as any).report('PASS'), (error) => (window as any).report(error.stack ?? String(error)));
