import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { createLocalizer, languagePreference, readLanguagePreference, resolveLocale, writeLanguagePreference } from '../../node_modules/.cache/amv-ui-tests/localization.js';
import { homeMessages } from '../../node_modules/.cache/amv-ui-tests/homeMessages.js';
import { settingsMessages } from '../../node_modules/.cache/amv-ui-tests/settingsMessages.js';
import { updateMessages } from '../../node_modules/.cache/amv-ui-tests/updateMessages.js';
import { searchMessages } from '../../node_modules/.cache/amv-ui-tests/searchMessages.js';
import { exportMessages } from '../../node_modules/.cache/amv-ui-tests/exportMessages.js';
import { analysisMessages } from '../../node_modules/.cache/amv-ui-tests/analysisMessages.js';
import { studioMessages } from '../../node_modules/.cache/amv-ui-tests/studioMessages.js';
import { agentMessages } from '../../node_modules/.cache/amv-ui-tests/agentMessages.js';
import { interfaceLocalizer, interfaceMessages } from '../../node_modules/.cache/amv-ui-tests/interfaceMessages.js';
import { isIncompleteWav, operationMessages, presentOperationError } from '../../node_modules/.cache/amv-ui-tests/operationErrorPresentation.js';
import { filterEditorShortcuts } from '../../node_modules/.cache/amv-ui-tests/editorShortcuts.js';
import { timelineFramePositionLabel } from '../../node_modules/.cache/amv-ui-tests/timelineDrag.js';
import { createRefreshableQuery } from '../../node_modules/.cache/amv-ui-tests/refreshableQuery.js';

test('system and stored preferences use released languages only', () => {
  assert.equal(languagePreference(null), 'system');
  assert.equal(languagePreference('en'), 'en');
  assert.equal(resolveLocale('en', ['fr-CA'], ['fr', 'en']), 'en');
  assert.equal(resolveLocale('en', ['en-US']), 'en');
  assert.equal(resolveLocale('system', ['ja-JP']), 'fr');
  assert.equal(resolveLocale('system', ['en-GB', 'fr-FR'], ['fr', 'en']), 'en');
  assert.equal(resolveLocale('system', ['es-ES', 'en-GB', 'fr-CA'], ['fr', 'en']), 'en');
  assert.equal(resolveLocale('fr', ['en-US'], ['fr', 'en']), 'fr');
});

test('catalogs have matching placeholders in both languages', () => {
  const tokens = (text) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const catalog of [homeMessages, settingsMessages, updateMessages, searchMessages, exportMessages, analysisMessages, studioMessages, agentMessages, interfaceMessages, operationMessages]) {
    for (const [key, [fr, en]] of Object.entries(catalog)) {
      assert.ok(fr.trim() && en.trim(), key);
      assert.deepEqual(tokens(fr), tokens(en), key);
      assert.doesNotMatch(fr, /\p{L}\([se]\)/u, key);
    }
  }
});

test('all three preferences survive a fresh read and a blocked store defaults to the system', () => {
  const persisted = new Map();
  const openStorage = () => ({
    getItem: (key) => persisted.get(key),
    setItem: (key, value) => persisted.set(key, value),
  });
  assert.equal(readLanguagePreference(openStorage), 'system');
  for (const preference of ['en', 'fr', 'system']) {
    writeLanguagePreference(openStorage(), preference);
    assert.equal(readLanguagePreference(openStorage), preference);
  }
  assert.equal(readLanguagePreference(() => { throw new Error('storage blocked'); }), 'system');
});

test('export labels keep all significant digits of NTSC cadence and localize the unit', () => {
  const fr = createLocalizer('fr', exportMessages);
  const en = createLocalizer('en', exportMessages);
  assert.equal(fr.t('fps', { rate: fr.preciseNumber(23.976) }), '23,976 i/s');
  assert.equal(en.t('fps', { rate: en.preciseNumber(23.976) }), '23.976 fps');
});

test('locale controls number formats, plurals, durations and binary units', () => {
  const fr = createLocalizer('fr', homeMessages);
  const en = createLocalizer('en', homeMessages);
  assert.equal(fr.count('projectOne', 'projectOther', 2), '2 projets');
  assert.equal(en.count('projectOne', 'projectOther', 1), '1 project');
  assert.equal(en.count('projectOne', 'projectOther', 2), '2 projects');
  assert.match(fr.bytes(1.5 * 1024 ** 2), /1,5\sMio/);
  assert.match(en.bytes(1.5 * 1024 ** 2), /1\.5\sMiB/);
  assert.match(fr.seconds(1.25), /1,25/);
  assert.match(en.seconds(1.25), /1\.25/);
});

test('concurrent status requests share a backend call and force refresh bypasses the snapshot', async () => {
  let calls = 0;
  const cache = createRefreshableQuery(async () => ++calls, 30_000);
  const first = cache.read();
  assert.equal(cache.read(true), first);
  assert.equal(await first, 1);
  assert.equal(await cache.read(), 1);
  assert.equal(await cache.read(true), 2);
  assert.equal(calls, 2);
});

test('a late probe cannot overwrite published settings or block a retry after failure', async () => {
  let resolve;
  const cache = createRefreshableQuery(() => new Promise((done) => { resolve = done; }), 30_000);
  const stale = cache.read();
  await Promise.resolve();
  cache.publish('installed');
  resolve('missing');
  await stale;
  assert.equal(await cache.read(), 'installed');
  let calls = 0;
  const retry = createRefreshableQuery(async () => {
    if (++calls === 1) throw new Error('unavailable');
    return 'ready';
  }, 30_000);
  await assert.rejects(retry.read());
  assert.equal(await retry.read(), 'ready');
});

test('native error summaries retain actionable guidance and keep diagnostics available', () => {
  assert.match(presentOperationError('librosaUnavailable', 'Could not analyze the music.', 'en').summary, /Install or repair Librosa/);
  assert.match(presentOperationError('mediaToolsUnavailable', 'Import failed.', 'fr').summary, /Paramètres/);
  const conflict = 'Project file changed on disk before save publication; save conflict detected';
  assert.match(presentOperationError(conflict, 'Save failed.', 'en').summary, /Save as/);
  assert.match(presentOperationError(conflict, 'Échec de sauvegarde.', 'fr').summary, /Enregistrer sous/);
  assert.equal(presentOperationError(conflict, 'Save failed.', 'en').details, conflict);
  const wav = 'Ce WAV est incomplet.\nRIFF : données manquantes.';
  assert.equal(isIncompleteWav(wav), true);
  assert.match(presentOperationError(wav, 'Analysis failed.', 'en').summary, /WAV file is incomplete/);
  const denied = 'Le média audio n’est pas autorisé pour l’aperçu.';
  assert.equal(presentOperationError(denied, 'Analysis failed.', 'en').summary,
    'Access to this media file is denied for preview.');
  assert.equal(presentOperationError(denied, 'Échec de l’analyse.', 'fr').details, denied);
  assert.equal(isIncompleteWav('A WAV file is required.'), false);
  assert.equal(presentOperationError('Piste occupée : emplacement indisponible sur V1 (chevauchement interdit).', '', 'en').summary,
    'Track “V1” is occupied at this position.');
  assert.deepEqual(presentOperationError('subprocess exit 1', 'Could not open the project.', 'en'),
    { summary: 'Could not open the project.', details: 'subprocess exit 1' });
  assert.match(presentOperationError('Le profil NVDEC accepte les sources 4:2:0 de 8 ou 10 bits.', '', 'en').summary,
    /Use the CPU profile/);
  assert.match(presentOperationError('Audio invalide ou hors de la plage d’analyse (2 s à 20 min).', '', 'fr').summary,
    /entre 2 secondes et 20 minutes/);
});

test('confirmation and progress messages interpolate the correct quantities', () => {
  const fr = interfaceLocalizer('fr');
  const en = interfaceLocalizer('en');
  for (const [language, singular, plural] of [[fr, '1 clip copié.', '2 clips copiés.'], [en, '1 clip copied.', '2 clips copied.']]) {
    assert.equal(language.count('clipsCopiedOne', 'clipsCopiedOther', 1), singular);
    assert.equal(language.count('clipsCopiedOne', 'clipsCopiedOther', 2), plural);
    assert.doesNotMatch(language.count('removeIndexedSourceOne', 'removeIndexedSourceOther', 2, { sources: 'op.mp4' }), /\{\w+\}|\(s\)/);
    assert.doesNotMatch(language.t('videoProgress', { value1: 'FFmpeg', value2: 1, value3: 7, value4: 'op.mp4' }), /\{\w+\}/);
    assert.match(language.duration(67), /1\s*min\s+7\s*s/);
  }
  assert.equal(timelineFramePositionLabel(1.37, 30, 'en'), '1.367 s · f41/30');
  assert.equal(timelineFramePositionLabel(1.37, 30, 'fr'), '1,367 s · f41/30');
  assert.equal(filterEditorShortcuts('shift +', 'en').some(({ command }) => command === 'Redo'), true);
});

test('application views use catalogs for JSX copy and native dialog titles', () => {
  const sourceDirectory = new URL('../../src/', import.meta.url);
  const commonTerms = new Set([
    'AAC', 'AMV', 'AMV STUDIO AI', 'Apache 2.0', 'Audio', 'Beat This!', 'CPU', 'CPU · libx264', 'dB',
    'FFmpeg', 'FFmpeg / FFprobe', 'GPU', 'Image', 'Librosa 0.11.0', 'llama.cpp HTTP', 'M', 'MADE BY YUMERUW',
    'Normal', 'NVIDIA', 'NVIDIA CUDA 12.8', 'NVDEC', 'Page', 'Profil', 'Proxy', 'PyTorch CPU', 'PyTorch CUDA',
    'Python / NumPy / OpenCV', 'S', 'Search+', 'SigLIP 2', 'SigLIP 2 NaFlex', 'Source', 'Timeline',
    'Timeline +', 'TransNetV2', 'Maximum',
    'MP4 · H.264 + AAC', 'MP4 · H.264', '2160p (4K)', '4320p (8K)', 'Français', 'English',
  ]);
  const userAttributes = new Set(['alt', 'aria-label', 'aria-description', 'aria-valuetext', 'label', 'placeholder', 'title']);
  const missing = [];
  for (const file of readdirSync(sourceDirectory).filter((name) => name.endsWith('.tsx'))) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, sourceDirectory), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const check = (node, value) => {
      const phrase = value.trim().replace(/\s+/g, ' ');
      if (!/\p{L}/u.test(phrase) || commonTerms.has(phrase)) return;
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      missing.push(`${file}:${line + 1} ${phrase}`);
    };
    function checkTextExpression(node) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) check(node, node.text);
      if (ts.isParenthesizedExpression(node)) checkTextExpression(node.expression);
      if (ts.isConditionalExpression(node)) {
        checkTextExpression(node.whenTrue);
        checkTextExpression(node.whenFalse);
      }
      if (ts.isTemplateExpression(node)) {
        check(node, [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join(' '));
      }
    }
    function visit(node) {
      if (ts.isJsxText(node)) check(node, node.text);
      if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) checkTextExpression(node.expression);
      if (ts.isJsxAttribute(node) && userAttributes.has(node.name.getText(source))) {
        if (node.initializer && ts.isStringLiteral(node.initializer)) check(node.initializer, node.initializer.text);
        const value = node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression;
        if (value) checkTextExpression(value);
      }
      if (ts.isCallExpression(node) && /^(?:openDialog|saveDialog|open)$/.test(node.expression.getText(source))) {
        const options = node.arguments[0];
        if (options && ts.isObjectLiteralExpression(options)) {
          const title = options.properties.find((property) => property.name?.getText(source) === 'title');
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          if (!title || !ts.isPropertyAssignment(title) || ts.isStringLiteral(title.initializer)) missing.push(`${file}:${line} dialog title`);
        }
      }
      if (ts.isCallExpression(node) && /^(?:window\.(?:confirm|prompt)|pickShotFolder)$/.test(node.expression.getText(source))) {
        const message = node.arguments[0];
        if (!message || ts.isStringLiteral(message) || ts.isTemplateExpression(message)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          missing.push(`${file}:${line} dialog text`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(missing, []);
});
