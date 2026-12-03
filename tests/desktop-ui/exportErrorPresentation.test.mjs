import test from 'node:test';
import assert from 'node:assert/strict';
import { presentExportError } from '../../node_modules/.cache/amv-ui-tests/exportErrorPresentation.js';
import { exportMessages } from '../../node_modules/.cache/amv-ui-tests/exportMessages.js';

test('AV1 decoder failures show a concise explanation and retain technical details', () => {
  const message = 'FFmpeg a échoué : [libaom-av1] Failed to decode frame: Bitstream not supported by this decoder\nValue 23 of seq_level_idx[0] is not yet defined';
  assert.deepEqual(presentExportError(message), {
    summary: exportMessages.av1Error[0],
    details: message,
  });
});

test('a decoder failure without AV1 evidence stays generic', () => {
  const message = 'FFmpeg a échoué : [h264] failed to decode frame';
  assert.deepEqual(presentExportError(message, 'en'), { summary: exportMessages.encodingError[1], details: message });
});

test('other FFmpeg errors also keep their bounded diagnostic behind details', () => {
  const message = `FFmpeg a échoué : ${'détail technique '.repeat(30)}`;
  const presentation = presentExportError(message);
  assert.equal(presentation.summary, 'L’encodage a échoué. Aucun MP4 incomplet n’a été enregistré.');
  assert.equal(presentation.details, message.trim());
});

test('a process exit without stderr remains copyable in both locales', () => {
  const details = 'FFmpeg a échoué (exit code: 1).';
  assert.deepEqual(presentExportError(details, 'fr'), { summary: exportMessages.encodingError[0], details });
  assert.deepEqual(presentExportError(details, 'en'), { summary: exportMessages.encodingError[1], details });
});

test('a temporary mix write failure keeps its system diagnostic', () => {
  const details = 'Impossible de réserver le mixage temporaire : espace insuffisant.';
  assert.deepEqual(presentExportError(details, 'fr'), { summary: exportMessages.exportError[0], details });
});

test('short validation errors remain directly visible without artificial details', () => {
  const message = 'Ce fichier existe déjà. Choisis un autre nom.';
  assert.deepEqual(presentExportError(message), { summary: exportMessages.existingTarget[0] });
});

test('English uses an English summary and preserves the backend message for diagnostics', () => {
  const message = 'Impossible d’accéder au dossier de destination : accès refusé.';
  assert.deepEqual(presentExportError(message, 'en'), {
    summary: exportMessages.destinationUnavailable[1],
    details: message,
  });
});
