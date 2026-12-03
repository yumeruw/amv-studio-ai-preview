import test from 'node:test';
import assert from 'node:assert/strict';
import { RecoveryGeneration } from '../../node_modules/.cache/amv-ui-tests/recoveryGeneration.js';

test('a recovery write finishing after a project transition cannot update the new session', () => {
  const lifecycle = new RecoveryGeneration();
  const projectAWrite = lifecycle.current();

  lifecycle.invalidate();
  const projectBWrite = lifecycle.current();

  assert.equal(lifecycle.isCurrent(projectAWrite), false);
  assert.equal(lifecycle.isCurrent(projectBWrite), true);
});

test('closings and normal saves invalidate outstanding recovery results', () => {
  const lifecycle = new RecoveryGeneration();
  const pendingWrite = lifecycle.current();

  lifecycle.invalidate();

  assert.equal(lifecycle.isCurrent(pendingWrite), false);
  assert.equal(lifecycle.isCurrent(lifecycle.current()), true);
});

test('closely queued writes remain valid only for the latest project generation', () => {
  const lifecycle = new RecoveryGeneration();
  const firstWrite = lifecycle.current();
  const secondWrite = lifecycle.current();

  assert.equal(lifecycle.isCurrent(firstWrite), true);
  assert.equal(lifecycle.isCurrent(secondWrite), true);
  lifecycle.invalidate();
  assert.equal(lifecycle.isCurrent(firstWrite), false);
  assert.equal(lifecycle.isCurrent(secondWrite), false);
});

test('cancelling a project switch after discarding recovery resumes snapshots for the still-open project', () => {
  const lifecycle = new RecoveryGeneration();
  const currentProjectGeneration = lifecycle.current();

  lifecycle.suspend();
  assert.equal(lifecycle.isSuspended(), true);
  lifecycle.resume();

  assert.equal(lifecycle.isSuspended(), false);
  assert.equal(lifecycle.isCurrent(currentProjectGeneration), true);
});

test('clearing a recovery binding invalidates old writes and enables the new project', () => {
  const lifecycle = new RecoveryGeneration();
  const oldProjectGeneration = lifecycle.current();
  lifecycle.suspend();

  lifecycle.clearBinding();

  assert.equal(lifecycle.isCurrent(oldProjectGeneration), false);
  assert.equal(lifecycle.isSuspended(), false);
  assert.equal(lifecycle.isCurrent(lifecycle.current()), true);
});
