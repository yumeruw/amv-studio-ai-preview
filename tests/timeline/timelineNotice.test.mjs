import assert from 'node:assert/strict';
import test from 'node:test';
import { TIMELINE_NOTICE_DURATION_MS, TimelineNoticeController } from '../../node_modules/.cache/amv-timeline-tests/timelineNotice.js';

function createNoticeHarness() {
  let nextHandle = 1;
  const scheduled = new Map();
  const notices = [];
  const scheduler = {
    schedule(callback, delayMs) {
      const handle = nextHandle++;
      scheduled.set(handle, { callback, delayMs, cancelled: false });
      return handle;
    },
    cancel(handle) {
      const entry = scheduled.get(handle);
      if (entry) entry.cancelled = true;
    },
    fire(handle) {
      scheduled.get(handle)?.callback();
    },
  };
  const controller = new TimelineNoticeController((notice) => notices.push(notice), scheduler);
  return { controller, notices, scheduled, scheduler };
}

test('a rejected collision is a temporary readable timeline notice', () => {
  const { controller, notices, scheduled } = createNoticeHarness();
  controller.bindProject('project-a');
  controller.show('project-a', 'Collision : le clip chevauche un autre clip.');

  assert.equal(notices.at(-1).message, 'Collision : le clip chevauche un autre clip.');
  assert.equal(notices.at(-1).kind, 'error');
  assert.equal([...scheduled.values()][0].delayMs, TIMELINE_NOTICE_DURATION_MS);
  [...scheduled.values()][0].callback();
  assert.equal(notices.at(-1), null);
});

test('a successful action or a new selection clears an obsolete collision message', () => {
  const { controller, notices } = createNoticeHarness();
  controller.bindProject('project-a');
  controller.show('project-a', 'Collision refusée.');
  controller.clear('project-a');
  assert.equal(notices.at(-1), null);

  controller.show('project-a', 'Collision refusée.');
  controller.clear('project-a'); // selection, undo/redo, or the start of a new edit
  assert.equal(notices.at(-1), null);
});

test('several rapid notices cannot let an older timeout hide the latest result', () => {
  const { controller, notices, scheduled } = createNoticeHarness();
  controller.bindProject('project-a');
  controller.show('project-a', 'Collision 1.');
  controller.show('project-a', 'Collision 2.');
  const [first, second] = [...scheduled.entries()];

  first?.[1].callback(); // Simulate a timeout already queued when it was cancelled.
  assert.equal(notices.at(-1).message, 'Collision 2.');
  second?.[1].callback();
  assert.equal(notices.at(-1), null);
});

test('a stale action from a previous project cannot show or clear a current notice', () => {
  const { controller, notices, scheduled } = createNoticeHarness();
  controller.bindProject('project-a');
  controller.show('project-a', 'Collision du projet A.');
  const oldTimer = [...scheduled.keys()][0];

  controller.bindProject('project-b');
  controller.show('project-a', 'Ancien résultat asynchrone.');
  controller.show('project-b', 'Résultat du projet B.');
  controller.clear('project-a');
  if (oldTimer !== undefined) scheduled.get(oldTimer)?.callback();

  assert.equal(notices.at(-1).message, 'Résultat du projet B.');
});

test('a message explicitly marked important stays until its action is resolved', () => {
  const { controller, notices, scheduled } = createNoticeHarness();
  controller.bindProject('project-a');
  controller.show('project-a', 'Action requise.', 'error', null);
  assert.equal(scheduled.size, 0);
  assert.equal(notices.at(-1).message, 'Action requise.');
  controller.clear('project-a');
  assert.equal(notices.at(-1), null);
});
