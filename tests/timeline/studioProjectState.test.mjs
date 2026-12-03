import assert from 'node:assert/strict';
import test from 'node:test';
import { forgetRemovedAnalysisSources, readDerushState, readStudioProjectState, writeDerushState, writeStudioProjectState } from '../../node_modules/.cache/amv-timeline-tests/studioProjectState.js';

const values = new Map();
globalThis.localStorage = {
  get length() { return values.size; },
  key(index) { return [...values.keys()][index] ?? null; },
  getItem(key) { return values.get(key) ?? null; },
  setItem(key, value) { values.set(key, value); },
};

test('Studio project settings and its proposal restore independently per project', () => {
  const plan = { fps: 30, music: 'song.wav', frames: 30, cuts: [{ source: 'scene.mp4', sourceInUs: 0, startFrame: 0, frames: 30 }], reused: 0 };
  writeStudioProjectState('project-a.amvproj', {
    song: 'song.wav', sources: ['scene.mp4'], density: 68, engine: 'librosa', plan,
    planInputs: { song: 'song.wav', sources: ['scene.mp4'], density: 68, engine: 'librosa', fps: 30 },
  });
  writeStudioProjectState('project-b.amvproj', { song: 'other.wav', sources: [], density: 20, engine: 'rust' });
  assert.equal(readStudioProjectState('project-a.amvproj', 30)?.plan?.cuts.length, 1);
  assert.equal(readStudioProjectState('project-b.amvproj', 30)?.song, 'other.wav');
  assert.equal(readStudioProjectState('project-a.amvproj', 25)?.plan, undefined, 'a proposal at a different project FPS is not reused');
});

test('removing a global source clears project selections even across a restart', () => {
  writeDerushState('closed-project.amvproj', { sources: ['c:/library/removed.mp4', 'keep.mp4'], threshold: 40, selectedSource: 'C:/library/removed.mp4', selectedScene: 3 });
  writeStudioProjectState('closed-project.amvproj', {
    song: 'kept.wav', sources: ['c:/library/removed.mp4', 'keep.mp4'], density: 80, engine: 'rust',
  });
  forgetRemovedAnalysisSources([String.raw`\\?\C:\library\removed.mp4`]);
  assert.deepEqual(readDerushState('closed-project.amvproj'), { sources: ['keep.mp4'], threshold: 40, selectedSource: '', selectedScene: 0 });
  assert.equal(readStudioProjectState('closed-project.amvproj', 30)?.song, 'kept.wav');
  assert.deepEqual(readStudioProjectState('closed-project.amvproj', 30)?.sources, ['keep.mp4']);
});

test('a project can remember Beat This! without replacing the selected engine on reopen', () => {
  writeStudioProjectState('beat-this-project.amvproj', {
    song: 'song.wav', sources: ['one.mp4'], density: 55, engine: 'beat_this',
  });
  assert.equal(readStudioProjectState('beat-this-project.amvproj', 30)?.engine, 'beat_this');
});

test('derush choices restore and invalid persisted values safely fall back', () => {
  writeDerushState('project-a.amvproj', { sources: ['one.mp4', 'two.mp4'], threshold: 12, selectedSource: 'one.mp4', selectedScene: 4 });
  assert.deepEqual(readDerushState('project-a.amvproj'), {
    sources: ['one.mp4', 'two.mp4'], threshold: 12, selectedSource: 'one.mp4', selectedScene: 4,
  });
  values.set([...values.keys()].find((key) => key.includes('project-a.amvproj') && key.startsWith('amv.derush')),
    JSON.stringify({ sources: [], threshold: 999, selectedSource: '', selectedScene: 0 }));
  assert.equal(readDerushState('project-a.amvproj'), undefined);
});
