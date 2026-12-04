import assert from 'node:assert/strict';
import test from 'node:test';
import { TIMELINE_THUMBNAIL_CONCURRENCY, queueTimelineThumbnailTask } from '../../node_modules/.cache/amv-timeline-tests/timelineThumbnailQueue.js';

test('video thumbnail work is limited to two concurrent background requests', async () => {
  let running = 0;
  let maximumRunning = 0;
  const tasks = Array.from({ length: 7 }, (_, index) => queueTimelineThumbnailTask(async () => {
    running += 1;
    maximumRunning = Math.max(maximumRunning, running);
    await new Promise((resolve) => setTimeout(resolve, 2));
    running -= 1;
    return index;
  }));
  assert.deepEqual(await Promise.all(tasks), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(maximumRunning, TIMELINE_THUMBNAIL_CONCURRENCY);
});

test('a failed thumbnail request releases a queue slot for later work', async () => {
  const failed = queueTimelineThumbnailTask(async () => { throw new Error('decode failed'); });
  const succeeding = queueTimelineThumbnailTask(async () => 'next');
  await assert.rejects(failed, /decode failed/);
  assert.equal(await succeeding, 'next');
});

test('an active selection takes the next available slot before speculative work', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const occupied = [queueTimelineThumbnailTask(() => gate), queueTimelineThumbnailTask(() => gate)];
  const order = [];
  const nearby = queueTimelineThumbnailTask(async () => order.push('nearby'));
  const selection = queueTimelineThumbnailTask(async () => order.push('selection'), () => 2);
  const controller = new AbortController();
  const obsolete = queueTimelineThumbnailTask(async () => order.push('obsolete'), () => 3, controller.signal);
  controller.abort();
  await assert.rejects(obsolete, { name: 'AbortError' });
  release();
  await Promise.all([...occupied, nearby, selection]);
  assert.deepEqual(order, ['selection', 'nearby']);
});
