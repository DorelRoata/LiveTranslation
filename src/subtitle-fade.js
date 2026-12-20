// Pure helpers for full-screen subtitle line capacity and progressive
// line-by-line fade-up during speaker pauses. Kept DOM-free so they can be
// verified directly by unit tests.

export const SUBTITLE_PAUSE_FADES = Object.freeze(['off', 'fast', 'normal', 'slow']);

export const PAUSE_FADE_PRESETS = Object.freeze({
  fast: Object.freeze({ initialDelayMs: 6000, baseStepMs: 1400, minStepMs: 750 }),
  normal: Object.freeze({ initialDelayMs: 10000, baseStepMs: 1800, minStepMs: 900 }),
  slow: Object.freeze({ initialDelayMs: 15000, baseStepMs: 2200, minStepMs: 1000 })
});

export const MIN_FULLSCREEN_LINES = 2;
export const MAX_FULLSCREEN_LINES = 24;

export function normalizeSubtitleFullScreen(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

export function normalizeSubtitlePauseFade(value) {
  return SUBTITLE_PAUSE_FADES.includes(value) ? value : 'off';
}

export function getPauseFadeConfig(mode) {
  const safe = normalizeSubtitlePauseFade(mode);
  return safe === 'off' ? null : PAUSE_FADE_PRESETS[safe];
}

// Adaptive per-line interval once silence fade has started: calm when only a
// few lines are on screen, gently quicker when a full screen has 8–12+ lines
// so the screen still clears smoothly without dragging on.
export function getPauseFadeStepDelay(mode, remainingVisibleLines) {
  const config = getPauseFadeConfig(mode);
  if (!config) return 0;
  const count = Math.max(1, Number(remainingVisibleLines) || 1);
  if (count <= 4) return config.baseStepMs;
  const progress = Math.min(1, (count - 4) / 6);
  return Math.round(config.baseStepMs - (config.baseStepMs - config.minStepMs) * progress);
}

// Calculates how many subtitle lines fit cleanly inside a container height
// without clipping the bottom line.
export function computeFullScreenLineCount({
  availableHeight,
  lineHeightPx,
  lineGapPx = 0,
  fallbackLines = 3,
  minLines = MIN_FULLSCREEN_LINES,
  maxLines = MAX_FULLSCREEN_LINES
}) {
  const height = Number(availableHeight);
  const lineHeight = Number(lineHeightPx);
  const gap = Math.max(0, Number(lineGapPx) || 0);
  const stride = lineHeight + gap;
  const floorMin = Math.max(1, Number(minLines) || 1);
  const ceilMax = Math.max(floorMin, Number(maxLines) || MAX_FULLSCREEN_LINES);
  if (!Number.isFinite(height) || !Number.isFinite(stride) || height <= 0 || stride <= 0) {
    return Math.max(floorMin, Math.min(ceilMax, Number(fallbackLines) || 3));
  }
  const fit = Math.floor(height / stride);
  return Math.max(floorMin, Math.min(ceilMax, fit));
}

// Counts how many non-empty lines are currently displayed on screen for a lane.
export function countVisibleLaneLines(laneState, visibleCount) {
  if (!laneState) return 0;
  const limit = Math.max(1, Number(visibleCount) || 1);
  const hasActive = Boolean(laneState.activeLine && laneState.activeLine.trim());
  const maxHistory = hasActive ? Math.max(0, limit - 1) : limit;
  const historyShown = Math.min((laneState.lines || []).length, maxHistory);
  return historyShown + (hasActive ? 1 : 0);
}

// Removes the oldest *visible* line from a lane's display state while strictly
// preserving `laneState.seq` so the next spoken piece appends cleanly onto the
// remaining/blank screen without redrawing faded text.
export function popOldestDisplayedLine(laneState, visibleCount) {
  if (!laneState) return { changed: false, wasActiveLine: false, remainingVisible: 0 };
  const limit = Math.max(1, Number(visibleCount) || 1);
  const hasActive = Boolean(laneState.activeLine && laneState.activeLine.trim());
  const maxHistory = hasActive ? Math.max(0, limit - 1) : limit;
  const shownHistory = maxHistory > 0 ? (laneState.lines || []).slice(-maxHistory) : [];

  if (shownHistory.length > 0) {
    laneState.lines = shownHistory.slice(1);
    return {
      changed: true,
      wasActiveLine: false,
      remainingVisible: laneState.lines.length + (hasActive ? 1 : 0)
    };
  }

  if (hasActive) {
    laneState.lines = [];
    laneState.activeLine = '';
    return {
      changed: true,
      wasActiveLine: true,
      remainingVisible: 0
    };
  }

  laneState.lines = [];
  return { changed: false, wasActiveLine: false, remainingVisible: 0 };
}
