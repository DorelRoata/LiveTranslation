import assert from 'node:assert/strict';
import test from 'node:test';
import { appendLaneText, laneUpdatePlan } from '../src/caption-stream.js';
import {
  computeFullScreenLineCount,
  countVisibleLaneLines,
  getPauseFadeConfig,
  getPauseFadeStepDelay,
  normalizeSubtitleFullScreen,
  normalizeSubtitlePauseFade,
  popOldestDisplayedLine
} from '../src/subtitle-fade.js';

test('full-screen and pause-fade normalizers default safely to off', () => {
  assert.equal(normalizeSubtitleFullScreen(undefined), false);
  assert.equal(normalizeSubtitleFullScreen(false), false);
  assert.equal(normalizeSubtitleFullScreen('false'), false);
  assert.equal(normalizeSubtitleFullScreen(true), true);
  assert.equal(normalizeSubtitleFullScreen('true'), true);

  assert.equal(normalizeSubtitlePauseFade(undefined), 'off');
  assert.equal(normalizeSubtitlePauseFade('invalid'), 'off');
  for (const mode of ['off', 'fast', 'normal', 'slow']) {
    assert.equal(normalizeSubtitlePauseFade(mode), mode);
  }
});

test('pause-fade step interval stays calm for few lines and accelerates gently for full screens', () => {
  assert.equal(getPauseFadeConfig('off'), null);
  assert.equal(getPauseFadeStepDelay('off', 5), 0);

  const normal = getPauseFadeConfig('normal');
  assert.equal(normal.initialDelayMs, 10000);
  assert.equal(getPauseFadeStepDelay('normal', 2), normal.baseStepMs);
  assert.equal(getPauseFadeStepDelay('normal', 4), normal.baseStepMs);
  assert.ok(getPauseFadeStepDelay('normal', 7) < normal.baseStepMs);
  assert.ok(getPauseFadeStepDelay('normal', 7) > normal.minStepMs);
  assert.equal(getPauseFadeStepDelay('normal', 12), normal.minStepMs);
});

test('computeFullScreenLineCount calculates clean viewport capacity without clipping', () => {
  // 1080p sanctuary projector with Large text (~85px font, ~98px line height, 4px gap)
  assert.equal(computeFullScreenLineCount({
    availableHeight: 980,
    lineHeightPx: 98,
    lineGapPx: 4,
    fallbackLines: 3
  }), 9);

  // Small text on tall screen stays capped at MAX_FULLSCREEN_LINES (24)
  assert.equal(computeFullScreenLineCount({
    availableHeight: 2000,
    lineHeightPx: 40,
    lineGapPx: 4,
    fallbackLines: 3
  }), 24);

  // Very short / invalid container measurements fall back safely
  assert.equal(computeFullScreenLineCount({
    availableHeight: 0,
    lineHeightPx: 98,
    lineGapPx: 4,
    fallbackLines: 4
  }), 4);
  assert.equal(computeFullScreenLineCount({
    availableHeight: 110,
    lineHeightPx: 100,
    lineGapPx: 4,
    fallbackLines: 3
  }), 2);

  // Dual-language with a verse card below: keeps full 3 lines at L, trims cleanly to 2 at 2XL without shrinking font
  assert.equal(computeFullScreenLineCount({
    availableHeight: 330,
    lineHeightPx: 87,
    lineGapPx: 4,
    fallbackLines: 3,
    minLines: 1,
    maxLines: 3
  }), 3);
  assert.equal(computeFullScreenLineCount({
    availableHeight: 320,
    lineHeightPx: 127,
    lineGapPx: 4,
    fallbackLines: 3,
    minLines: 1,
    maxLines: 3
  }), 2);
});

test('popOldestDisplayedLine peels visible lines top-down and preserves seq for clean resume', () => {
  const laneState = {
    lines: ['Hidden 1', 'Hidden 2', 'Visible 1', 'Visible 2'],
    activeLine: 'Visible 3',
    seq: 42
  };
  assert.equal(countVisibleLaneLines(laneState, 3), 3);

  // Peel 1: removes oldest *visible* line ("Visible 1") and drops hidden older lines
  const step1 = popOldestDisplayedLine(laneState, 3);
  assert.deepEqual(step1, { changed: true, wasActiveLine: false, remainingVisible: 2 });
  assert.deepEqual(laneState, { lines: ['Visible 2'], activeLine: 'Visible 3', seq: 42 });

  // Peel 2: removes "Visible 2"
  const step2 = popOldestDisplayedLine(laneState, 3);
  assert.deepEqual(step2, { changed: true, wasActiveLine: false, remainingVisible: 1 });
  assert.deepEqual(laneState, { lines: [], activeLine: 'Visible 3', seq: 42 });

  // Peel 3: fades final active line and leaves screen cleanly empty while preserving seq
  const step3 = popOldestDisplayedLine(laneState, 3);
  assert.deepEqual(step3, { changed: true, wasActiveLine: true, remainingVisible: 0 });
  assert.deepEqual(laneState, { lines: [], activeLine: '', seq: 42 });

  // Peel 4: no-op on already empty lane
  const step4 = popOldestDisplayedLine(laneState, 3);
  assert.deepEqual(step4, { changed: false, wasActiveLine: false, remainingVisible: 0 });

  // When speech resumes, seq matches so laneUpdatePlan appends only the new words
  const serverLane = appendLaneText({ text: 'Old sermon text.', seq: 42 }, ' Amen brothers.');
  const plan = laneUpdatePlan(laneState.seq, serverLane, ' Amen brothers.');
  assert.deepEqual(plan, { mode: 'append', seq: 43, words: ['Amen', 'brothers.'] });
});
