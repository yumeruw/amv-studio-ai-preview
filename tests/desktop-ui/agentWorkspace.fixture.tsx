import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import EditorScreen from '../../src/EditorScreen';
import { LocaleProvider } from '../../src/LocaleProvider';
import type { IndexedVideoSource, MediaReference, ProjectDocument } from '../../src/projectApi';
import { writeStudioProjectState } from '../../src/studioProjectState';
import { readAgentResources, saveAgentResources } from '../../src/localAgentApi';
import '../../src/App.css';

const session = { session_id: 'workspace-fixture', path: '/fixtures/edit.amvproj' };
const a = '/index/Imported/a.webm';
const b = '/index/Imported/b.webm';
const c = '/index/Selected/c.webm';
const d = '/index/Selected/d.webm';
const outside = '/index/Private/excluded.webm';
const song = '/index/song.wav';
const media = (id: string, path: string, kind: 'audio' | 'video' = 'video'): MediaReference => ({
  id, path, name: path.split('/').pop()!, media_type: kind, missing: false, metadata: { duration_seconds: kind === 'audio' ? 50 : 4 },
});
const time = (value: number) => ({ value, timebase_num: 1, timebase_den: 30 });
const initial: ProjectDocument = {
  id: 'editor-fixture', name: 'Workspace fixture', resolution: '1080p', fps: 30, schema_version: 2, created_at: 0, modified_at: 0,
  media: [media('a', a), media('b', b), media('song', song, 'audio')], studio_sources: [a, b, d],
  timeline: { tracks: [
    { id: 'video', kind: 'video', name: 'V1', clips: [
      { id: 'early', media_id: 'a', start: time(0), source_in: time(0), duration: time(30) },
      { id: 'at-44', media_id: 'b', start: time(1305), source_in: time(0), duration: time(30) },
    ] },
    { id: 'audio', kind: 'audio', name: 'A1', clips: [
      { id: 'music', media_id: 'song', start: time(0), source_in: time(0), duration: time(1350) },
    ] },
  ] },
};
const library: IndexedVideoSource[] = [a, b, c, outside].map((source) => ({
  source, count: 1, threshold: 10, engine: 'ffmpeg_scdet', semantic_count: 0, visual_ready: true, status: 'ready',
  authorized: source !== outside, retired: false,
}));
const plan = { fps: 30, music: song, frames: 90, reused: 0, cuts: [
  { source: a, sourceInUs: 0, startFrame: 0, frames: 30 },
  { source: b, sourceInUs: 1_000_000, startFrame: 30, frames: 30 },
  { source: a, sourceInUs: 2_000_000, startFrame: 60, frames: 30, locked: true },
] };
const analysis = { duration_seconds: 3, bpm: 120, waveform: [0.2, 0.4], intensity: [], onsets: [],
  beats_seconds: [0.5, 1, 1.5, 2, 2.5], downbeats_seconds: [0, 2], drops_seconds: [], sections: [] };
let documentState = initial;
let refreshDocument: () => void;
let holdIndex: Promise<void> | undefined;
let holdThumbnail: Promise<void> | undefined;
let indexPending = false;
let thumbnailPending = false;
let thumbnailFinished = false;
const calls: { command: string; args: any }[] = [];

function Fixture() {
  const [project, setProject] = useState(initial);
  documentState = project;
  refreshDocument = () => setProject((existing) => {
    const refreshed = structuredClone(existing);
    for (const track of refreshed.timeline.tracks) {
      track.clips = track.clips.map(({ id, ...clip }) => ({ ...clip, id }));
    }
    return { ...refreshed, modified_at: 1 };
  });
  return <LocaleProvider><EditorScreen project={project} session={session} onProjectChanged={setProject}
    mediaDependencies={{ value: { platform: 'windows', arch: 'x86_64', version: '9.1', can_install: true, details: null },
      error: undefined, refresh: () => {} }}
    startWithProjectDialog={false} onProjectOpened={async () => {}} onSaved={() => {}}
    recoveryId={null} recovered={false} recoveredSourceChanged={false} onRecoveryResolved={() => {}} onBack={async () => {}} /></LocaleProvider>;
}

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}
async function waitFor<T>(description: string, read: () => T | undefined | false): Promise<T> {
  const timeLimit = performance.now() + 4000;
  do {
    const result = read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (performance.now() < timeLimit);
  throw new Error(`${description}\n${document.body.innerText.slice(-2500)}`);
}
const panel = () => document.querySelector<HTMLElement>('.amv-agent-panel');
function button(name: string, scope: ParentNode = document) {
  return [...scope.querySelectorAll('button')].find((item) => item.getClientRects().length > 0
    && (item.getAttribute('aria-label') === name || item.textContent?.trim() === name) && !item.disabled);
}
async function click(name: string, scope: ParentNode = document) {
  (await waitFor(name, () => button(name, scope))).click();
}
async function send(text: string) {
  const box = await waitFor('Agent composer', () => panel()?.querySelector('textarea') ?? undefined);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
  box.dispatchEvent(new Event('input', { bubbles: true }));
  await click('Envoyer', panel()!);
}
const sourceNames = () => documentState.timeline.tracks[0]!.clips.map(({ media_id }) => media_id).join(',');
const storedStudio = () => localStorage.getItem('amv.studio-project.v1:' + encodeURIComponent(session.path));
const projectThumbnails = () => calls.filter(({ command, args }) => command === 'get_video_thumbnails' && args.allowPartial);

async function run() {
  localStorage.setItem('amv.interface-language.v1', 'fr');
  writeStudioProjectState(session.path, {
    song, sources: initial.studio_sources!, engine: 'rust', density: 50, plan,
    planInputs: { song, sources: initial.studio_sources!, engine: 'rust', density: 50, fps: 30 },
  });
  const paths = await Promise.all((window as any).testMedia.map(async (url: string) =>
    URL.createObjectURL(await (await fetch(url)).blob())));
  mockWindows('main');
  let simulateInference = false;
  let failNextInference = false;
  let inspectSurface: 'montage' | 'studio' | undefined;
  // Only the native IPC boundary is substituted. React, agent commands, validation, history and media elements run normally.
  mockIPC(async (command, args: any) => {
    calls.push({ command, args });
    switch (command) {
      case 'agent_status': return simulateInference
        ? [{ device: 'cpu', installed: true, recommended: true, bytes: 42, download_bytes: 0 }] : [];
      case 'agent_runtime_status': return simulateInference
        ? { state: 'ready', device: 'cpu', contextTokens: 32768, memoryRisk: false } : { state: 'unloaded' };
      case 'list_indexed_sources': return library;
      case 'librosa_status': return { supported: true, present: false, ready: false, details: null };
      case 'allow_video_preview': case 'allow_audio_preview':
        check(args.sessionId === session.session_id, 'Preview grant must belong to the editor session');
        return args.path;
      case 'playable_media_url':
        check(args.sessionId === session.session_id, 'Playback must use the granting session');
        return args.path.endsWith('.webm') ? paths[0] : args.path.endsWith('.wav') ? paths[1] : paths[2];
      case 'get_video_thumbnail': case 'get_audio_waveform': return paths[2];
      case 'get_video_thumbnails':
        if (args.allowPartial && holdThumbnail) {
          thumbnailPending = true;
          await holdThumbnail;
          thumbnailFinished = true;
        }
        return args.timesSeconds.map(() => paths[2]);
      case 'analyze_music': return analysis;
      case 'analyze_video_shots':
        check(args.libraryOnly && args.existingCuts && !args.enrich, 'Agent must read the index without rebuilding it');
        if (args.source === c) {
          indexPending = true;
          await holdIndex;
        }
        return { source: args.source, engine: 'ffmpeg_scdet', cached: true, schema_version: 2,
          scenes: [{ start_us: 0, end_us: 4_000_000 }], semantic_count: 0, visual_ready: true, visual_warning: null };
      case 'create_media_references':
        check(args.req.paths.join(',') === c, 'Only the chosen authorized source may be imported');
        return [media('c', c)];
      case 'start_agent':
        check(simulateInference && (inspectSurface || args.sources.length === 0), 'A conversation must avoid opening source files');
        check(args.resources.contextTokens === 32768 && args.resources.autoCompact === true, 'Saved model preferences did not reach the runtime');
        return 32768;
      case 'agent_completion':
        if (inspectSurface) {
          const previous = args.messages.filter(({ role }: { role: string }) => role === 'tool').at(-1);
          const tool = !previous ? (inspectSurface === 'studio' ? 'proposal' : 'timeline')
            : JSON.parse(previous.content).shots ? undefined : 'mark_shots';
          if (tool) {
            const page = previous && JSON.parse(previous.content);
            const shot = page?.cuts?.[0]?.shot ?? page?.clips?.find(({ shot }: { shot?: string }) => shot)?.shot;
            const target = tool === 'mark_shots' ? { shots: [{ shot, reason: 'Geste à vérifier' }] } : { seconds: inspectSurface === 'studio' ? 1 : 44 };
            return { message: { tool_calls: [{ id: tool, type: 'function', function: { name: tool, arguments: JSON.stringify(target) } }] } };
          }
          return { message: { content: '### Raccord\n\n1. **À 44 s**\n2. À vérifier <img>' } };
        }
        check(simulateInference && args.tools.length === 0, 'A greeting requested tools or arose from a local command');
        if (failNextInference) { failNextInference = false; throw new Error('runtimeFailed'); }
        return { message: { content: 'Bonjour !' }, usage: { promptTokens: 21, completionTokens: 3 } };
      default: return null;
    }
  }, { shouldMockEvents: true });
  createRoot(document.querySelector('#root')!).render(<Fixture />);

  await click('Agent IA local');
  const studioBefore = storedStudio();
  await send('Combien de plans contient ma timeline actuelle ?');
  await waitFor('Video-only count', () => panel()?.textContent?.includes('La timeline contient 2 plans vidéo.'));
  check(sourceNames() === 'a,b' && storedStudio() === studioBefore, 'Counting changed a workspace');
  check(!calls.some(({ command }) => command === 'analyze_music' || command === 'analyze_video_shots'), 'Counting prepared Studio or accessed indexes');

  await send('Échange les plans 1 et 2');
  await click('Appliquer les retouches');
  await waitFor('Montage applied swap', () => sourceNames() === 'b,a');
  await click('Annuler (Ctrl+Z)');
  await waitFor('Montage undid swap', () => sourceNames() === 'a,b');

  const thumbnailGate = Promise.withResolvers<void>();
  holdThumbnail = thumbnailGate.promise;
  await click('Studio IA');
  const firstStudioCut = await waitFor('First Studio cut', () =>
    document.querySelector<HTMLButtonElement>('.studio-edit-strip button') ?? undefined);
  firstStudioCut.scrollIntoView({ block: 'center', inline: 'nearest' });
  firstStudioCut.click();
  await waitFor('Studio thumbnails queued', () => thumbnailPending);
  check(!panel(), 'The Montage panel opened in Studio');
  await click('Agent IA local');
  await waitFor('Independent Studio transcript', () => panel()?.textContent?.includes('sources sélectionnées'));
  check(!panel()?.textContent?.includes('Combien de plans'), 'Montage request leaked into Studio');
  await click('Montage');
  await waitFor('Montage transcript restored', () => panel()?.textContent?.includes('Combien de plans'));

  const indexGate = Promise.withResolvers<void>();
  holdIndex = indexGate.promise;
  await send('Remplace le plan situé à 44 secondes par une scène issue du dossier déjà indexé « Selected »');
  await waitFor('Replacement is reading the authorized index', () => indexPending);
  check(document.querySelector('.analysis-task-indicator')?.textContent?.includes('Montage ·'), 'Montage task mislabeled');
  refreshDocument();
  await click('Studio IA');
  const secondCut = await waitFor('Second Studio cut', () =>
    [...document.querySelectorAll<HTMLButtonElement>('.studio-edit-strip button')][1]);
  secondCut.click();
  await waitFor('Selection can change during the task', () => secondCut.getAttribute('aria-pressed') === 'true');
  thumbnailGate.resolve();
  await waitFor('Studio thumbnail request completed during the Montage task', () => thumbnailFinished);
  indexGate.resolve();
  await click('Montage');
  await waitFor('Replacement draft survived navigation and thumbnail loading', () => button('Appliquer les retouches'));
  check(sourceNames() === 'a,b' && !documentState.media.some(({ id }) => id === 'c'), 'A draft edited the project');
  await waitFor('Before/after thumbnails', () => panel()?.querySelectorAll('.amv-agent-draft img').length === 2);
  await click('Nouvelle conversation', panel()!);
  await waitFor('Reset removed the transcript while retaining the draft', () => button('Appliquer les retouches')
    && !panel()?.textContent?.includes('déjà indexé'));
  await click('Appliquer les retouches');
  await waitFor('Replacement publication', () => sourceNames() === 'a,c');
  await click('Annuler (Ctrl+Z)');
  await waitFor('Replacement transaction undone', () => sourceNames() === 'a,b' && documentState.media.length === initial.media.length);
  check(storedStudio() === studioBefore, 'Montage changed the stored Studio proposal');
  check(!calls.some(({ args }) => args?.source === outside || args?.path === outside), 'The agent accessed a private folder');

  await click('Studio IA');
  const cuts = document.querySelectorAll<HTMLButtonElement>('.studio-edit-strip button');
  cuts[0]!.click();
  const previewStart = calls.length;
  await click('Prévisualiser');
  await waitFor('Studio requests a scope for the restored source', () => calls.slice(previewStart).some(
    ({ command, args }) => command === 'allow_video_preview' && args.path === a && args.sessionId === session.session_id));
  cuts[1]!.click();
  await waitFor('Studio seek follows the selected cut', () =>
    document.querySelector<HTMLAudioElement>('.studio-editor audio')?.currentTime === 1 && cuts[1]!.getAttribute('aria-pressed') === 'true');
  const thumbnailCount = projectThumbnails().length;
  const stripInstants = new Set(plan.cuts.map(({ source, sourceInUs }) => `${source}:${sourceInUs / 1e6}`));
  const requestedInstants = (requests: ReturnType<typeof projectThumbnails>) => requests.flatMap(({ args }) =>
    (args.timesSeconds as number[]).map((time) => `${args.path}:${time}`));
  const cachedStripInstants = new Set(requestedInstants(projectThumbnails()).filter((value) => stripInstants.has(value)));
  await send('Échange les plans 1 et 2');
  await waitFor('Studio swap preview', () => button('Appliquer les retouches'));
  check(storedStudio() === studioBefore
    && !requestedInstants(projectThumbnails().slice(thumbnailCount)).some((value) => cachedStripInstants.has(value)),
  'The draft rebuilt the proposal or reloaded a cached strip thumbnail');
  await click('Appliquer les retouches');
  await waitFor('Targeted Studio swap saved', () => JSON.parse(storedStudio()!).plan.cuts[0].source === b);
  check(JSON.stringify(JSON.parse(storedStudio()!).plan.cuts[2]) === JSON.stringify(plan.cuts[2]), 'Studio modified a locked cut');
  check(sourceNames() === 'a,b', 'Studio changed the Montage timeline');
  await click('Annuler la retouche');
  await waitFor('Studio undo restored the proposal', () => storedStudio() === studioBefore);

  await click('Montage');
  const staleGate = Promise.withResolvers<void>();
  holdIndex = staleGate.promise;
  indexPending = false;
  await send('Remplace le plan à 44 secondes par une scène du dossier « Selected »');
  await waitFor('The second replacement is reading the index', () => indexPending);
  await click('Rétablir (Ctrl+Y ou Ctrl+Maj+Z)');
  await waitFor('The real timeline changed during the task', () => sourceNames() === 'a,c');
  staleGate.resolve();
  await waitFor('The outdated draft is rejected', () =>
    panel()?.querySelector('[role="alert"]')?.textContent?.includes('a changé pendant la tâche'));
  check(!button('Appliquer les retouches'), 'A stale replacement could overwrite the newer timeline');
  check(!calls.some(({ command }) => command === 'start_agent' || command === 'agent_completion'), 'A local command launched the model');

  simulateInference = true;
  saveAgentResources({ ...readAgentResources(), contextTokens: 32768 });
  await click('Replier', panel()!);
  await click('Agent IA local');
  await send('Bonjour !');
  const meter = await waitFor('Usage is shown using actual counters', () => panel()?.querySelector('meter') ?? undefined);
  check(meter.value === 24 && meter.max === 32768, 'The usage bar did not use the reported context and tokens');
  const contextMenu = panel()!.querySelector<HTMLDetailsElement>('.amv-agent-context')!;
  contextMenu.open = true;
  contextMenu.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
  await click('Nouvelle conversation', panel()!);
  await waitFor('The old transcript stays visible but the meter resets', () =>
    panel()?.textContent?.includes('Bonjour !') && !panel()?.querySelector('meter'));
  await send('Bonsoir !');
  const last = await waitFor('Second request reached the model', () => {
    const [first, second] = calls.filter(({ command }) => command === 'agent_completion');
    return first && second?.args.messages;
  });
  check(last.map(({ role }: { role: string }) => role).join(',') === 'system,user', 'New conversation sent earlier turns');
  await waitFor('The second reply completed', () => panel()?.querySelector('meter') ?? undefined);
  await click('Effacer l’historique affiché', panel()!);
  await waitFor('Clearing the transcript preserves the measured context', () =>
    !panel()?.textContent?.includes('Bonsoir !') && Boolean(panel()?.querySelector('meter')));
  await send('Salut !');
  const context = await waitFor('Third request reached the model', () =>
    calls.filter(({ command }) => command === 'agent_completion')[2]?.args.messages);
  check(context.some(({ content }: { content: string }) => content === 'Bonsoir !'), 'Clearing the transcript changed the model context');
  check(!calls.some(({ command }) => command === 'stop_agent' || command === 'unload_agent'), 'Reset stopped the runtime');

  await waitFor('The third reply completed', () => panel()?.querySelectorAll('.amv-agent-answer').length === 1);
  const retryStart = calls.length;
  failNextInference = true;
  await send('Merci !');
  await waitFor('The interrupted request recovered', () => panel()?.querySelectorAll('.amv-agent-answer').length === 2);
  const retryCalls = calls.slice(retryStart);
  check(retryCalls.filter(({ command }) => command === 'stop_agent').length === 1
    && retryCalls.filter(({ command }) => command === 'agent_completion').length === 2,
  'The transient failure was not retried exactly once');

  const finding = () => panel()?.querySelector<HTMLButtonElement>('.amv-agent-findings button:not(:disabled)') ?? undefined;
  inspectSurface = 'montage';
  await send('Quel plan se trouve à 44 secondes ?');
  (await waitFor('Montage shows a validated reference', finding)).click();
  await waitFor('Linked Montage clip selected', () =>
    document.querySelector('[data-prototype-action="at-44"]')?.getAttribute('aria-pressed') === 'true');
  await waitFor('Markdown list and heading are rendered safely', () => panel()?.querySelector('.amv-agent-answer ol strong')?.textContent === 'À 44 s'
    && panel()?.querySelector('.amv-agent-answer h3')?.textContent === 'Raccord'
    && !panel()?.querySelector('.amv-agent-answer img'));
  check(sourceNames() === 'a,c', 'Locating a Montage shot altered the timeline');
  await click('Studio IA');
  await waitFor('Studio ruler has time labels', () => document.querySelectorAll('.studio-axis-ruler span').length > 1);
  if (!panel()) await click('Agent IA local');
  inspectSurface = 'studio';
  await send('Quel plan se trouve à une seconde ?');
  (await waitFor('Studio shows a validated reference', finding)).click();
  await waitFor('Linked Studio shot selected and preview open', () =>
    document.querySelectorAll('.studio-edit-strip button')[1]?.getAttribute('aria-pressed') === 'true'
      && document.querySelector<HTMLAudioElement>('.studio-editor audio')?.currentTime === 1
      && document.querySelector('.studio-proposal-preview'));
  const timeBox = document.querySelector<HTMLInputElement>('.studio-axis-jump input')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(timeBox, '00:01.500');
  timeBox.dispatchEvent(new Event('input', { bubbles: true }));
  await click('Aller au repère');
  await waitFor('Studio jumps to an instant inside the cut', () =>
    document.querySelector<HTMLAudioElement>('.studio-editor audio')?.currentTime === 1.5);
  check(storedStudio() === studioBefore, 'Locating a Studio shot altered the proposal');
}

void run().then(() => 'PASS', (error) => String(error.stack ?? error))
  .then((result) => (window as any).report(result));
