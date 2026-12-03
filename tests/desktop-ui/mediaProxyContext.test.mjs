import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('proxy generation and switching are available from the media context menu only', async () => {
  const source = await readFile(new URL('../../src/EditorScreen.tsx', import.meta.url), 'utf8');
  const style = await readFile(new URL('../../src/EditorScreen.css', import.meta.url), 'utf8');
  assert.match(source, /onContextMenu=\{\(event\) => \{\s*if \(item\.media_type !== 'video' \|\| item\.missing\) return;/);
  assert.match(source, /className="editor-project-context-menu editor-media-proxy-context-menu"/);
  assert.match(source, /cancelProxyGeneration\(mediaProxyContextItem\.id\)/);
  assert.match(source, /switchProxy\(mediaProxyContextItem\.id, !mediaProxyContextState\.enabled\)/);
  assert.match(source, /prepareProxy\(mediaProxyContextItem\)/);
  assert.doesNotMatch(source, /className="media-proxy-controls"/);
  assert.match(source, /media-proxy-indicator media-proxy-\$\{proxyItems\[item\.id\]\?\.status\}/);
  assert.match(source, /state\.enabled \? ui\('proxyActive'\) : ui\('proxyAvailable'\)/);
  assert.match(style, /\.media-proxy-indicator i/);
  assert.match(style, /\.media-proxy-indicator\.active i/);
});
