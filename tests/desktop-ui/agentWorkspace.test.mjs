import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'vite';

test('the editor keeps Montage and Studio agent commands independent', { timeout: 45_000 }, async () => {
  const browser = process.env.AMV_TEST_BROWSER ?? (process.platform === 'win32'
    ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : 'chromium');
  const temporary = resolve(tmpdir());
  const directory = await mkdtemp(join(temporary, 'amv-agent-workspace-'));
  try {
    const makeMedia = async (type, name, args) => {
      const output = join(directory, name);
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args, output]);
      return 'data:' + type + ';base64,' + (await readFile(output)).toString('base64');
    };
    const assets = await Promise.all([
      makeMedia('video/webm', 'shot.webm', ['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=4', '-c:v', 'libvpx-vp9']),
      makeMedia('audio/wav', 'song.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3']),
      makeMedia('image/jpeg', 'shot.jpg', ['-f', 'lavfi', '-i', 'testsrc2=s=160x90', '-frames:v', '1']),
    ]);
    const bundle = await build({ logLevel: 'error', build: {
      write: false, minify: false, modulePreload: false,
      rollupOptions: { input: 'tests/desktop-ui/agentWorkspace.fixture.tsx', output: { codeSplitting: false } },
    } });
    const script = bundle.output.find((file) => file.type === 'chunk');
    const styles = bundle.output.find((file) => file.fileName.endsWith('.css'));
    assert.ok(script && styles);
    const page = join(directory, 'fixture.html');
    await writeFile(page, [
      '<!doctype html><meta charset="utf-8"><div id="root"></div>',
      '<style>', styles.source, '</style>',
      '<script>',
      'window.testMedia = ' + JSON.stringify(assets) + ';',
      'window.report = (message) => { const result = document.createElement("pre"); result.className = "test-result"; result.textContent = message; document.body.append(result); };',
      'addEventListener("error", (event) => report(event.error?.stack || event.message));',
      'addEventListener("unhandledrejection", (event) => report(event.reason?.stack || event.reason));',
      '</script><script type="module">', script.code.replace(/<\/script/gi, '<\\/script'), '</script>',
    ].join('\n'), 'utf8');
    const { stdout } = await promisify(execFile)(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--window-size=1440,1080', '--run-all-compositor-stages-before-draw', '--virtual-time-budget=30000', '--dump-dom',
      '--user-data-dir=' + join(directory, 'profile'), pathToFileURL(page).href,
    ], { windowsHide: true, timeout: 35_000, maxBuffer: 8 * 1024 * 1024 });
    const reports = [...stdout.matchAll(/<pre class="test-result">([\s\S]*?)<\/pre>/g)].map((match) => match[1]);
    assert.ok(reports.length === 1 && reports[0] === 'PASS', reports.length ? reports.join('\n') : 'The editor fixture did not report a result.');
  } finally {
    if (dirname(directory) === temporary) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
