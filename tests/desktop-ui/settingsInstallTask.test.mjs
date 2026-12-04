import assert from 'node:assert/strict';
import test from 'node:test';
import {
  finishSettingsInstallTask, getSettingsInstallResult, getSettingsInstallTask,
  markSettingsInstallCancelling, startSettingsInstallTask,
  subscribeSettingsInstallTask, updateSettingsInstallProgress,
} from '../../node_modules/.cache/amv-ui-tests/settingsInstallTask.js';

test('settings installation remains observable across unmounts and rejects duplicate work', () => {
  let updates = 0;
  const unsubscribe = subscribeSettingsInstallTask(() => updates++);
  assert.equal(startSettingsInstallTask('job-1', 'install_transnet'), true);
  assert.equal(startSettingsInstallTask('job-2', 'install_cuts_cuda'), false);
  updateSettingsInstallProgress('job-1', { stage: 'download', completed: 4, total: 10 });
  assert.deepEqual(getSettingsInstallTask(), {
    id: 'job-1', kind: 'install_transnet',
    progress: { stage: 'download', completed: 4, total: 10 },
  });
  unsubscribe();
  assert.equal(getSettingsInstallTask().id, 'job-1');
  assert.equal(startSettingsInstallTask('job-2', 'install_cuts_cuda'), false);
  finishSettingsInstallTask('job-2');
  assert.equal(getSettingsInstallTask().id, 'job-1');
  const resubscribe = subscribeSettingsInstallTask(() => updates++);
  finishSettingsInstallTask('job-1');
  assert.equal(getSettingsInstallTask(), null);
  assert.equal(updates, 3);
  resubscribe();
});

test('the operation outcome remains visible when reopening settings', () => {
  assert.equal(startSettingsInstallTask('job-3', 'install_visual'), true);
  markSettingsInstallCancelling('obsolete-id');
  assert.equal(getSettingsInstallTask().cancelling, undefined);
  markSettingsInstallCancelling('job-3');
  assert.equal(getSettingsInstallTask().cancelling, true);
  finishSettingsInstallTask('job-3', { kind: 'install_visual', state: 'cancelled' });
  assert.deepEqual(getSettingsInstallResult(), { kind: 'install_visual', state: 'cancelled' });
  assert.equal(startSettingsInstallTask('job-4', 'install_cuda'), true);
  assert.equal(getSettingsInstallResult(), null);
  finishSettingsInstallTask('job-4');
});

test('download rate uses transferred bytes and resets after a restart or stage change', () => {
  assert.equal(startSettingsInstallTask('download', 'install_media'), true);
  const download = (completed, time) => updateSettingsInstallProgress('download', { stage: 'download', completed, total: 2400 }, time);
  download(800, 0);
  download(900, 250);
  assert.equal(getSettingsInstallTask().bytesPerSecond, undefined);
  download(1200, 1000);
  assert.equal(getSettingsInstallTask().bytesPerSecond, 400);
  download(0, 1500);
  assert.equal(getSettingsInstallTask().bytesPerSecond, undefined);
  download(200, 2500);
  assert.equal(getSettingsInstallTask().bytesPerSecond, 200);
  updateSettingsInstallProgress('download', { stage: 'verify', completed: 0, total: null }, 2600);
  assert.equal(getSettingsInstallTask().bytesPerSecond, undefined);
  finishSettingsInstallTask('download');
});
