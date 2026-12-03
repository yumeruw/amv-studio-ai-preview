import assert from 'node:assert/strict';
import test from 'node:test';
import { createTimelineMonitorClock } from '../../node_modules/.cache/amv-preview-tests/timelineMonitorClock.js';

test('monitor clock publishes every animation-frame sample independently of the throttled readout', () => {
  const clock = createTimelineMonitorClock();
  const received = [];
  const unsubscribe = clock.subscribe(() => received.push(clock.getSnapshot()));
  const animationFrames = [0, 1000 / 60, 2000 / 60, 3000 / 60, 4000 / 60];
  let lastReadout = 0;
  const readoutUpdates = [];

  for (const milliseconds of animationFrames) {
    clock.setTime(milliseconds / 1000);
    if (milliseconds - lastReadout >= 33) {
      lastReadout = milliseconds;
      readoutUpdates.push(milliseconds);
    }
  }
  unsubscribe();

  assert.equal(received.length, animationFrames.length - 1);
  assert.deepEqual(received, animationFrames.slice(1).map((milliseconds) => milliseconds / 1000));
  assert.equal(readoutUpdates.length, 2, 'the slower UI readout remains throttled');
});

test('monitor clock ignores invalid times, clamps negative seeks, and avoids duplicate notifications', () => {
  const clock = createTimelineMonitorClock(1);
  let notifications = 0;
  const unsubscribe = clock.subscribe(() => notifications++);

  clock.setTime(Number.NaN);
  clock.setTime(Infinity);
  clock.setTime(1);
  clock.setTime(-2);
  clock.setTime(0);
  unsubscribe();

  assert.equal(clock.getSnapshot(), 0);
  assert.equal(notifications, 1);
});
