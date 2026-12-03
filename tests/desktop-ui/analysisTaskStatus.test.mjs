import assert from 'node:assert/strict';
import test from 'node:test';
import {
  batchProgress, dismissAnalysisNotice, getAnalysisNotice, publishAnalysisNotice,
  setAnalysisTask, getAnalysisTask, subscribeAnalysisNotice, subscribeAnalysisTask,
} from '../../node_modules/.cache/amv-ui-tests/analysisTaskStatus.js';

test('batch progress includes completed sources and never reports completion before task finish', () => {
  assert.equal(batchProgress(0, 0.5, 4), 0.125);
  assert.equal(batchProgress(2, 0.5, 4), 0.625);
  assert.equal(batchProgress(3, 1, 4), 0.99);
  assert.equal(batchProgress(0, undefined, 0), undefined);
});

test('global task updates are observable and clear when the task ends', () => {
  let updates = 0;
  const unsubscribe = subscribeAnalysisTask(() => updates++);
  setAnalysisTask('shots', { kind: 'shots', label: 'Indexation', completed: 2, total: 4 });
  assert.equal(getAnalysisTask().completed, 2);
  setAnalysisTask('shots', null);
  assert.equal(getAnalysisTask(), null);
  assert.equal(updates, 2);
  unsubscribe();
});

test('terminal notices persist across navigation, replace older notices, and can be dismissed', () => {
  let updates = 0;
  const unsubscribe = subscribeAnalysisNotice(() => updates++);
  publishAnalysisNotice({ state: 'completed', message: 'Terminé.' }, 0);
  const first = getAnalysisNotice();
  publishAnalysisNotice({ state: 'error', message: 'Échec.', details: 'FFmpeg indisponible.' });
  const error = getAnalysisNotice();
  assert.notEqual(error.id, first.id);
  assert.equal(error.state, 'error');
  assert.equal(error.details, 'FFmpeg indisponible.');
  dismissAnalysisNotice(first.id);
  assert.equal(getAnalysisNotice().id, error.id);
  dismissAnalysisNotice(error.id);
  assert.equal(getAnalysisNotice(), null);
  assert.equal(updates, 3);
  unsubscribe();
});

test('temporary completion notices disappear automatically', async () => {
  publishAnalysisNotice({ state: 'completed', message: 'Indexation terminée.' }, 10);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(getAnalysisNotice(), null);
});
