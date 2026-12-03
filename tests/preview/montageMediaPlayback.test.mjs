import assert from 'node:assert/strict';
import test from 'node:test';
import { createMontageDriftTracker, observeMontagePlayAttempt } from '../../node_modules/.cache/amv-preview-tests/montageMediaPlayback.js';

test('drift correction ignores temporary lag and recovers sustained offsets at all preview rates', () => {
  for (const rate of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) {
    const track = createMontageDriftTracker(rate);
    assert.equal(track(0, -0.2, true), rate);
    assert.equal(track(100, -0.08, true), rate);
    assert.equal(track(500, -0.3, false), rate);
    assert.equal(track(700, -0.2, true), rate);
    assert.equal(track(1199, -0.2, true), rate);
    assert.equal(track(1200, -0.2, true), rate * 1.08);
    assert.equal(track(1300, -0.09, true), rate * 1.08);
    assert.equal(track(1400, -0.05, true), rate);
    assert.equal(track(1500, 0.16, true), rate);
    assert.equal(track(2000, 0.16, true), rate * 0.92);
    assert.equal(track(2100, 0.16, false), rate);
  }
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test('a play request resolving after Pause cannot pause the resumed Lecture → Pause → Lecture sequence', async () => {
  const pendingPlay = deferred();
  let currentOperation = 1;
  let shouldPlay = true;
  let pauseCalls = 0;
  let errorCalls = 0;
  observeMontagePlayAttempt(
    pendingPlay.promise,
    () => currentOperation === 1,
    () => shouldPlay,
    () => { pauseCalls += 1; },
    () => { errorCalls += 1; },
  );

  shouldPlay = false; // Pause invalidates the first play attempt.
  currentOperation = 2;
  pauseCalls += 1; // The pause effect stops the media element immediately.
  shouldPlay = true; // The next Espace or monitor-button press resumes.
  currentOperation = 3;

  pendingPlay.resolve();
  await flushPromises();
  assert.equal(pauseCalls, 1, 'the obsolete play promise must not pause the new playback');
  assert.equal(errorCalls, 0);
});

test('several rapid play requests may settle out of order without pausing the latest playback', async () => {
  const first = deferred();
  const second = deferred();
  let operation = 1;
  let shouldPlay = true;
  let pauseCalls = 0;
  const observe = (request, requestOperation) => observeMontagePlayAttempt(
    request.promise,
    () => operation === requestOperation,
    () => shouldPlay,
    () => { pauseCalls += 1; },
    () => {},
  );
  observe(first, 1);
  shouldPlay = false;
  operation = 2;
  pauseCalls += 1;
  shouldPlay = true;
  operation = 3;
  observe(second, 3);
  shouldPlay = false;
  operation = 4;
  pauseCalls += 1;
  shouldPlay = true;
  operation = 5;

  second.resolve();
  first.resolve();
  await flushPromises();
  assert.equal(pauseCalls, 2, 'only the two explicit pause operations should pause the element');
});

test('a play request resolving after a final Pause is stopped even after its effect was invalidated', async () => {
  const pendingPlay = deferred();
  let operation = 1;
  let shouldPlay = true;
  let pauseCalls = 0;
  observeMontagePlayAttempt(pendingPlay.promise, () => operation === 1, () => shouldPlay, () => { pauseCalls += 1; }, () => {});
  shouldPlay = false;
  operation = 2;
  pendingPlay.resolve();
  await flushPromises();
  assert.equal(pauseCalls, 1);
});

test('a stale rejected play request is ignored while a current rejected request is reported', async () => {
  const stale = deferred();
  let operation = 1;
  let shouldPlay = true;
  let errors = 0;
  observeMontagePlayAttempt(stale.promise, () => operation === 1, () => shouldPlay, () => {}, () => { errors += 1; });
  operation = 2;
  stale.reject(new Error('interrupted by pause'));
  await flushPromises();
  assert.equal(errors, 0);

  const current = deferred();
  observeMontagePlayAttempt(current.promise, () => operation === 2, () => shouldPlay, () => {}, () => { errors += 1; });
  current.reject(new Error('media error'));
  await flushPromises();
  assert.equal(errors, 1);
});
