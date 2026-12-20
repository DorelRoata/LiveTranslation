import '@fontsource/atkinson-hyperlegible/400.css';
import '@fontsource/atkinson-hyperlegible/700.css';
import '@fontsource/barlow-semi-condensed/600.css';
import '@fontsource/barlow-semi-condensed/700.css';
import QRCode from 'qrcode';
import { obsLanguageToViewMode } from './obs-language.js';
import { emptyLaneState, laneUpdatePlan, normalizeLaneState } from './caption-stream.js';
import {
  getLanguageName,
  normalizeSubtitleFont,
  normalizeSubtitleFullScreen,
  normalizeSubtitleLineCount,
  normalizeSubtitlePauseFade,
  normalizeSubtitleTextSize
} from './system-setup.js';
import {
  computeFullScreenLineCount,
  countVisibleLaneLines,
  getPauseFadeConfig,
  getPauseFadeStepDelay,
  popOldestDisplayedLine
} from './subtitle-fade.js';
import { decodePcm16Base64, schedulePlayback } from './pcm-audio.js';
import { createScreenWakeLock } from './wake-lock.js';
import { createMessageNotesView } from './message-notes-view.js';
import { createOriginalView, nativeLanguageName } from './original-view.js';
import {
  SMOOTH_START_BUFFER_MS,
  easeTickDelay,
  getLiveTickDelay,
  getPunctuationPause,
  getSmoothBatchSize,
  getSmoothTargetDelay,
  normalizePacingMode,
  shouldEndSmoothBatch
} from './subtitle-pacing.js';

// Error Handler
window.onerror = function (msg, url, line) {
  const errDiv = document.getElementById('debug-error-log') || document.createElement('div');
  errDiv.id = 'debug-error-log';
  errDiv.style.position = 'absolute';
  errDiv.style.bottom = '1rem';
  errDiv.style.left = '1rem';
  errDiv.style.background = 'rgba(239, 68, 68, 0.9)';
  errDiv.style.color = '#fff';
  errDiv.style.padding = '0.5rem 1rem';
  errDiv.style.borderRadius = '8px';
  errDiv.style.fontSize = '0.8rem';
  errDiv.style.zIndex = '9999';
  errDiv.style.fontFamily = 'monospace';
  errDiv.textContent = `JS Error: ${msg} at line ${line}`;
  document.body.appendChild(errDiv);
  return false;
};

let subtitleState = {
  lang1: emptyLaneState(),
  lang2: emptyLaneState(),
  targetLanguage1: "",
  targetLanguage2: "",
  targetLanguageName1: "",
  targetLanguageName2: "",
  subtitlePacing: "smooth",
  subtitleLineCount: 3,
  subtitleTextSize: "lg",
  subtitleFont: "outfit",
  subtitleFullScreen: false,
  subtitlePauseFade: "off",
  isDual: false,
  obsLanguage: "both"
};

// Client-side display state to store immutable locked lines. seq is the last
// relay piece this screen has shown (or queued to show).
let displayState = {
  lang1: {
    lines: [],
    activeLine: "",
    seq: 0
  },
  lang2: {
    lines: [],
    activeLine: "",
    seq: 0
  }
};

// Queues to store incoming words for smooth streaming
let wordQueue = {
  lang1: [],
  lang2: []
};
let pacingMode = 'smooth';
const queueReadyAt = { lang1: 0, lang2: 0 };
const lastQueueDrainedAt = { lang1: 0, lang2: 0 };
const smoothTickDelay = { lang1: 185, lang2: 185 };

// DOM Elements
const statusIndicator = document.getElementById('status-indicator');
const controlBar = document.getElementById('control-bar');
const btnViewBoth = document.getElementById('btn-view-both');
const btnViewLang1 = document.getElementById('btn-view-lang1');
const btnViewLang2 = document.getElementById('btn-view-lang2');
const btnAudioToggle = document.getElementById('btn-audio-toggle');
const btnWakeLock = document.getElementById('btn-wake-lock');
const subtitleLineButtons = document.querySelectorAll('.subtitle-lines-btn');
const subtitleSizeButtons = document.querySelectorAll('.subtitle-size-btn');
const subtitleFontSelect = document.getElementById('subtitle-font-select');
const btnFullScreenToggle = document.getElementById('btn-fullscreen-toggle');
const subtitleFadeSelect = document.getElementById('subtitle-fade-select');
const secLang1 = document.getElementById('sec-lang1');
const secLang2 = document.getElementById('sec-lang2');
const messagePanel = document.getElementById('message-panel');
const verseFloats = {
  lang1: document.getElementById('verse-float-lang1'),
  lang2: document.getElementById('verse-float-lang2')
};

// QR DOM Elements
const btnQrToggle = document.getElementById('btn-qr-toggle');
const qrFloat = document.getElementById('qr-float');
const qrCanvasProjector = document.getElementById('qr-canvas-projector');
const PROJECTOR_QR_KEY = 'live_translate_projector_qr';

// Message notes (Bible verses, summary, points). The operator turns them on
// for every screen; these buttons hide the summary or the verses on this
// screen only.
const SCREEN_NOTES_PARTS = {
  summary: { button: document.getElementById('btn-summary-toggle'), key: 'live_translate_projector_summary', name: 'Summary', what: 'the message summary and points' },
  verses: { button: document.getElementById('btn-verses-toggle'), key: 'live_translate_projector_verses', name: 'Bible', what: 'Bible verses' }
};
// v1.5.0 had one button for both.
const OLD_PROJECTOR_NOTES_KEY = 'live_translate_projector_notes';
const notesView = createMessageNotesView({
  panel: messagePanel,
  floats: verseFloats,
  recapOverlay: document.getElementById('recap-overlay'),
  onLayoutChange: () => scheduleVisibleLaneLayoutSync()
});

// The spoken language as captions, shown with the "Original" layout button.
const btnViewSrc = document.getElementById('btn-view-src');
const secSrc = document.getElementById('sec-src');
const originalView = createOriginalView({
  section: secSrc,
  element: document.getElementById('sub-src'),
  send: message => {
    if (subtitleSocket?.readyState === WebSocket.OPEN) subtitleSocket.send(JSON.stringify(message));
  }
});

// Shows the button once the host knows which language is being spoken.
function updateSourceButton(source) {
  if (!source?.code || obsMode) return;
  btnViewSrc.hidden = false;
  btnViewSrc.textContent = nativeLanguageName(source.code, source.name || 'Original');
}

// UI state configurations
const urlParams = new URLSearchParams(window.location.search);
const obsMode = urlParams.get('obs') === 'true';
let viewMode = obsLanguageToViewMode(urlParams.get('lang')); // 'both', 'lang1', 'lang2'
if (obsMode) document.body.classList.add('obs-mode');
notesView.setView({ obs: obsMode });
let audioEnabled = false;
let visibleLineCount = 3;
let subtitleTextSize = 'lg';
let subtitleFont = 'outfit';
let subtitleFullScreen = false;
let subtitlePauseFade = 'off';
let hasLocalDisplayOverride = false;
const SUBTITLE_DISPLAY_SETTINGS_KEY = 'live_translate_subtitle_display';

const wakeLock = createScreenWakeLock(({ status, supported, desired, active }) => {
  btnWakeLock.classList.toggle('audio-active', active);
  btnWakeLock.disabled = !supported;
  btnWakeLock.setAttribute('aria-pressed', String(desired));

  if (!supported) {
    btnWakeLock.textContent = 'Unavailable';
    btnWakeLock.title = 'This browser does not support keeping the screen awake.';
  } else if (active) {
    btnWakeLock.textContent = 'Awake';
    btnWakeLock.title = 'Tap to allow normal screen dimming.';
  } else if (desired && (status === 'blocked' || status === 'released')) {
    btnWakeLock.textContent = 'Tap to Keep Awake';
    btnWakeLock.title = 'Tap to retry. Low Power Mode may prevent this feature.';
  } else if (desired) {
    btnWakeLock.textContent = 'Keep Awake';
    btnWakeLock.title = 'The screen will stay awake after browser permission is granted.';
  } else {
    btnWakeLock.textContent = 'Keep Awake';
    btnWakeLock.title = 'Tap to prevent the screen from dimming.';
  }
});

const savedWakePreference = localStorage.getItem('subtitles_keep_awake');
wakeLock.setEnabled(savedWakePreference !== 'false');

btnWakeLock.addEventListener('click', async () => {
  if (!wakeLock.isSupported()) return;
  if (wakeLock.isDesired() && !wakeLock.isActive()) {
    await wakeLock.request();
    return;
  }
  const enabled = !wakeLock.isDesired();
  localStorage.setItem('subtitles_keep_awake', String(enabled));
  await wakeLock.setEnabled(enabled);
});

window.addEventListener('pointerdown', () => {
  if (wakeLock.isDesired() && !wakeLock.isActive()) wakeLock.request();
}, { capture: true, once: true });

window.addEventListener('pagehide', () => wakeLock.dispose(), { once: true });

// Audio contexts & playback state
let audioContext = null;
let nextStartTime1 = 0;
let nextStartTime2 = 0;
let subtitleSocket = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

// Auto-hide app chrome after inactivity on both pointer and touch devices.
let controlsTimeout;
function setControlsHidden(hidden) {
  controlBar.classList.toggle('hidden', hidden);
  statusIndicator.classList.toggle('chrome-hidden', hidden);
}

function resetControlsTimer() {
  setControlsHidden(false);
  clearTimeout(controlsTimeout);
  controlsTimeout = setTimeout(() => setControlsHidden(true), 3000);
}
window.addEventListener('pointermove', resetControlsTimer, { passive: true });
window.addEventListener('pointerdown', resetControlsTimer, { passive: true });
window.addEventListener('touchmove', resetControlsTimer, { passive: true });
window.addEventListener('keydown', resetControlsTimer);
window.addEventListener('focusin', resetControlsTimer);
resetControlsTimer();

function refreshVisibleLanes() {
  if (viewMode !== 'lang2') reflowSubtitleLane('lang1');
  if (viewMode !== 'lang1') reflowSubtitleLane('lang2');
}

function syncVisibleLaneLayouts() {
  if (viewMode !== 'lang2') syncLaneAfterVerseChange('lang1');
  if (viewMode !== 'lang1') syncLaneAfterVerseChange('lang2');
}

let subtitleReflowFrame = 0;
function scheduleVisibleLaneReflow() {
  cancelAnimationFrame(subtitleReflowFrame);
  subtitleReflowFrame = requestAnimationFrame(refreshVisibleLanes);
}

let subtitleLayoutSyncFrame = 0;
function scheduleVisibleLaneLayoutSync() {
  cancelAnimationFrame(subtitleLayoutSyncFrame);
  subtitleLayoutSyncFrame = requestAnimationFrame(syncVisibleLaneLayouts);
}

window.addEventListener('resize', scheduleVisibleLaneReflow, { passive: true });
document.fonts?.ready.then(scheduleVisibleLaneReflow);

// Pause-fade state per lane: tracks quiet time since the last word rendered so
// lines can fade cleanly upward when the speaker stops talking.
const PAUSE_FADE_DURATION_MS = 420;
const lastLaneActivityAt = { lang1: 0, lang2: 0 };
const nextPauseFadeAt = { lang1: 0, lang2: 0 };
const pauseFadeActive = { lang1: false, lang2: false };

function markLaneActivity(lane, now = performance.now()) {
  lastLaneActivityAt[lane] = now;
  pauseFadeActive[lane] = false;
  nextPauseFadeAt[lane] = 0;
}

function resetLanePauseFade(lane) {
  lastLaneActivityAt[lane] = 0;
  pauseFadeActive[lane] = false;
  nextPauseFadeAt[lane] = 0;
}

function applySubtitleDisplaySettings(
  lineCount,
  textSize,
  font = subtitleFont,
  fullScreen = subtitleFullScreen,
  pauseFade = subtitlePauseFade,
  persist = true
) {
  const previousFade = subtitlePauseFade;
  visibleLineCount = normalizeSubtitleLineCount(lineCount);
  subtitleTextSize = normalizeSubtitleTextSize(textSize);
  subtitleFont = normalizeSubtitleFont(font);
  subtitleFullScreen = normalizeSubtitleFullScreen(fullScreen);
  subtitlePauseFade = normalizeSubtitlePauseFade(pauseFade);
  document.body.dataset.subtitleSize = subtitleTextSize;
  document.body.dataset.subtitleLines = String(visibleLineCount);
  document.body.dataset.subtitleFont = subtitleFont;
  document.body.dataset.subtitleFullscreen = String(subtitleFullScreen);
  document.body.dataset.subtitleFade = subtitlePauseFade;
  document.body.style.setProperty('--subtitle-lines', String(visibleLineCount));
  document.body.style.setProperty('--src-lines', String(visibleLineCount));

  subtitleLineButtons.forEach(button => {
    const active = Number(button.dataset.lines) === visibleLineCount;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  subtitleSizeButtons.forEach(button => {
    const active = button.dataset.size === subtitleTextSize;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  if (subtitleFontSelect) {
    subtitleFontSelect.value = subtitleFont;
  }
  if (btnFullScreenToggle) {
    btnFullScreenToggle.classList.toggle('active', subtitleFullScreen);
    btnFullScreenToggle.setAttribute('aria-pressed', String(subtitleFullScreen));
    btnFullScreenToggle.textContent = subtitleFullScreen ? 'Full On' : 'Full Off';
  }
  if (subtitleFadeSelect) {
    subtitleFadeSelect.value = subtitlePauseFade;
  }

  originalView.setPauseFade(subtitlePauseFade);
  if (subtitlePauseFade !== previousFade) {
    const now = performance.now();
    for (const lane of ['lang1', 'lang2']) {
      if (subtitlePauseFade === 'off') {
        resetLanePauseFade(lane);
      } else if (displayState[lane].lines.length > 0 || displayState[lane].activeLine) {
        markLaneActivity(lane, now);
      } else {
        resetLanePauseFade(lane);
      }
    }
  }

  if (persist) {
    try {
      localStorage.setItem(SUBTITLE_DISPLAY_SETTINGS_KEY, JSON.stringify({
        lineCount: visibleLineCount,
        textSize: subtitleTextSize,
        font: subtitleFont,
        fullScreen: subtitleFullScreen,
        pauseFade: subtitlePauseFade
      }));
    } catch (error) {
      console.warn('Unable to save subtitle display settings:', error);
    }
  }
  scheduleVisibleLaneReflow();
  document.fonts?.ready.then(scheduleVisibleLaneReflow);
}

function loadSubtitleDisplaySettings() {
  try {
    const raw = localStorage.getItem(SUBTITLE_DISPLAY_SETTINGS_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      hasLocalDisplayOverride = true;
      applySubtitleDisplaySettings(
        saved.lineCount,
        saved.textSize,
        saved.font,
        saved.fullScreen,
        saved.pauseFade,
        false
      );
      return;
    }
    hasLocalDisplayOverride = false;
    applySubtitleDisplaySettings(3, 'lg', 'outfit', false, 'off', false);
  } catch (error) {
    console.warn('Unable to load subtitle display settings:', error);
    hasLocalDisplayOverride = false;
    applySubtitleDisplaySettings(3, 'lg', 'outfit', false, 'off', false);
  }
}

subtitleLineButtons.forEach(button => {
  button.addEventListener('click', () => {
    hasLocalDisplayOverride = true;
    applySubtitleDisplaySettings(button.dataset.lines, subtitleTextSize, subtitleFont, subtitleFullScreen, subtitlePauseFade);
    resetControlsTimer();
  });
});
subtitleSizeButtons.forEach(button => {
  button.addEventListener('click', () => {
    hasLocalDisplayOverride = true;
    applySubtitleDisplaySettings(visibleLineCount, button.dataset.size, subtitleFont, subtitleFullScreen, subtitlePauseFade);
    resetControlsTimer();
  });
});
subtitleFontSelect?.addEventListener('change', () => {
  hasLocalDisplayOverride = true;
  applySubtitleDisplaySettings(visibleLineCount, subtitleTextSize, subtitleFontSelect.value, subtitleFullScreen, subtitlePauseFade);
  resetControlsTimer();
});
btnFullScreenToggle?.addEventListener('click', () => {
  hasLocalDisplayOverride = true;
  applySubtitleDisplaySettings(visibleLineCount, subtitleTextSize, subtitleFont, !subtitleFullScreen, subtitlePauseFade);
  resetControlsTimer();
});
subtitleFadeSelect?.addEventListener('change', () => {
  hasLocalDisplayOverride = true;
  applySubtitleDisplaySettings(visibleLineCount, subtitleTextSize, subtitleFont, subtitleFullScreen, subtitleFadeSelect.value);
  resetControlsTimer();
});
loadSubtitleDisplaySettings();

// View toggling logic
btnViewBoth.addEventListener('click', () => {
  viewMode = 'both';
  updateUIElements();
  refreshVisibleLanes();
});
btnViewLang1.addEventListener('click', () => {
  viewMode = 'lang1';
  updateUIElements();
  refreshVisibleLanes();
});
btnViewLang2.addEventListener('click', () => {
  viewMode = 'lang2';
  updateUIElements();
  refreshVisibleLanes();
});
btnViewSrc.addEventListener('click', () => {
  viewMode = 'src';
  updateUIElements();
});

// Audio Playback context initialisation and toggling
btnAudioToggle.addEventListener('click', () => {
  audioEnabled = !audioEnabled;
  if (audioEnabled) {
    initAudioContext();
    btnAudioToggle.classList.add('audio-active');
    btnAudioToggle.textContent = 'Enabled';
    btnAudioToggle.setAttribute('aria-pressed', 'true');
  } else {
    btnAudioToggle.classList.remove('audio-active');
    btnAudioToggle.textContent = 'Disabled';
    btnAudioToggle.setAttribute('aria-pressed', 'false');
  }
});

function initAudioContext() {
  if (!audioContext) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: 24000
    });
  }
  if (audioContext.state === "suspended") {
    audioContext.resume();
  }
}

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Tracks the active-line DOM element per lane so we can append words incrementally
const activeDOMLine = { lang1: null, lang2: null };
const leavingDOMLine = { lang1: null, lang2: null };
const LINE_ADVANCE_DURATION_MS = 280;
const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
const measurementCanvas = document.createElement('canvas');
const measurementContext = measurementCanvas.getContext('2d');

const lastLaneMetrics = {
  lang1: { width: 0, fontSize: '' },
  lang2: { width: 0, fontSize: '' }
};

function isFullScreenActiveForLane(lane) {
  if (!subtitleFullScreen || obsMode) return false;
  if (viewMode !== 'both') {
    return !(messagePanel && !messagePanel.hidden);
  }
  const floatCard = verseFloats[lane];
  return !(floatCard && !floatCard.hidden);
}

function hasDualFloatVisible(lane) {
  return !obsMode && viewMode === 'both' && Boolean(verseFloats[lane] && !verseFloats[lane].hidden);
}

function getEffectiveVisibleLines(lane) {
  const fullScreenActive = isFullScreenActiveForLane(lane);
  const dualFloatActive = hasDualFloatVisible(lane);
  if (!fullScreenActive && !dualFloatActive) return visibleLineCount;
  const element = document.getElementById(`sub-${lane}`);
  if (!element || element.clientHeight <= 0) return visibleLineCount;

  const containerStyle = window.getComputedStyle(element);
  const paddingTop = Number.parseFloat(containerStyle.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(containerStyle.paddingBottom) || 0;
  const availableHeight = element.clientHeight - paddingTop - paddingBottom;
  if (availableHeight <= 0) return visibleLineCount;

  let lineNode = activeDOMLine[lane]?.isConnected ? activeDOMLine[lane] : element.querySelector('.sub-line-active, .sub-line');
  let probe = null;
  if (!lineNode) {
    probe = document.createElement('div');
    probe.className = 'sub-line-active';
    probe.style.visibility = 'hidden';
    probe.style.position = 'absolute';
    probe.textContent = 'Ag';
    element.appendChild(probe);
    lineNode = probe;
  }
  const lineStyle = window.getComputedStyle(lineNode);
  const fontSizePx = Number.parseFloat(lineStyle.fontSize) || 0;
  const parsedLineHeight = Number.parseFloat(lineStyle.lineHeight);
  const lineHeightPx = Number.isFinite(parsedLineHeight) ? parsedLineHeight : fontSizePx * 1.15;
  const lineGapPx = Number.parseFloat(lineStyle.marginBottom) || 0;
  probe?.remove();

  if (dualFloatActive) {
    return computeFullScreenLineCount({
      availableHeight,
      lineHeightPx,
      lineGapPx,
      fallbackLines: visibleLineCount,
      minLines: 1,
      maxLines: visibleLineCount
    });
  }

  return computeFullScreenLineCount({
    availableHeight,
    lineHeightPx,
    lineGapPx,
    fallbackLines: visibleLineCount
  });
}

function syncLaneAfterVerseChange(lane) {
  if ((viewMode === 'lang1' && lane !== 'lang1') ||
      (viewMode === 'lang2' && lane !== 'lang2') ||
      viewMode === 'src') return;

  const element = document.getElementById(`sub-${lane}`);
  const activeNode = activeDOMLine[lane]?.isConnected
    ? activeDOMLine[lane]
    : element?.querySelector('.sub-line-active, .sub-line');
  if (!element || !activeNode) {
    reflowSubtitleLane(lane);
    return;
  }

  const width = activeNode.clientWidth;
  const fontSize = window.getComputedStyle(activeNode).fontSize;
  const prev = lastLaneMetrics[lane];
  if (prev.fontSize && (Math.abs(width - prev.width) >= 2 || fontSize !== prev.fontSize)) {
    reflowSubtitleLane(lane);
    return;
  }
  lastLaneMetrics[lane] = { width, fontSize };

  const maxLines = getEffectiveVisibleLines(lane);
  const previousLines = Array.from(element.children);
  if (previousLines.length <= maxLines) return;

  const previousPositions = new Map(previousLines.map(line => [line, line.getBoundingClientRect()]));
  previousLines.forEach(line => line.getAnimations?.().forEach(animation => animation.cancel()));
  clearLeavingLine(lane);

  const excess = previousLines.length - maxLines;
  const outgoingLine = previousLines[0];
  const outgoingClone = createLeavingClone(lane, outgoingLine, previousPositions.get(outgoingLine));
  for (let i = 0; i < excess; i++) {
    if (previousLines[i] !== activeDOMLine[lane]) previousLines[i].remove();
  }

  animateRemainingLines(previousLines, previousPositions, outgoingLine, LINE_ADVANCE_DURATION_MS);
  animateLeavingClone(lane, outgoingClone, { durationMs: LINE_ADVANCE_DURATION_MS, shiftY: '-0.45em' });
}

function rebuildSubtitleDOM(lane, populateActive = true) {
  if (viewMode === 'lang1' && lane !== 'lang1') return;
  if (viewMode === 'lang2' && lane !== 'lang2') return;

  const element = document.getElementById(`sub-${lane}`);
  if (!element) return;

  // Full rebuild: history lines + fresh active line element
  const maxLines = getEffectiveVisibleLines(lane);
  const historyLines = displayState[lane].lines.slice(-Math.max(0, maxLines - 1));
  let html = historyLines
    .map(line => `<div class="sub-line">${escapeHtml(line)}</div>`)
    .join("");

  // Create an empty active line container
  html += `<div class="sub-line-active"></div>`;

  element.innerHTML = html;

  // Cache reference to the active line element for incremental appends
  activeDOMLine[lane] = element.querySelector('.sub-line-active');
  if (activeDOMLine[lane]) {
    lastLaneMetrics[lane] = {
      width: activeDOMLine[lane].clientWidth,
      fontSize: window.getComputedStyle(activeDOMLine[lane]).fontSize
    };
  }

  if (populateActive) {
    // Re-populate active line words that already exist in state (after a line break)
    const activeWords = displayState[lane].activeLine.split(/\s+/).filter(Boolean);
    activeWords.forEach(word => {
      appendWordSpan(lane, word, false); // no animation for already-visible words
    });
  }
}

function appendWordSpan(lane, word, animate = true) {
  if (viewMode === 'lang1' && lane !== 'lang1') return;
  if (viewMode === 'lang2' && lane !== 'lang2') return;

  const container = activeDOMLine[lane];
  if (!container) {
    // Fallback: if no cached container, do a full rebuild
    rebuildSubtitleDOM(lane);
    return;
  }

  // Add a space before the word if there are already children
  if (container.childNodes.length > 0) {
    container.appendChild(document.createTextNode(' '));
  }

  const span = document.createElement('span');
  span.textContent = word;
  if (animate) {
    span.className = 'sub-word';
  }
  container.appendChild(span);
}

function renderedLineWouldOverflow(lane, text) {
  const container = activeDOMLine[lane];
  if (!container || !measurementContext || container.clientWidth <= 0) return null;

  const style = window.getComputedStyle(container);
  measurementContext.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const letterSpacing = Number.parseFloat(style.letterSpacing) || 0;
  const renderedWidth = measurementContext.measureText(text).width +
    (letterSpacing * Math.max(0, text.length - 1));
  return renderedWidth > container.clientWidth * 0.98;
}

function clearLeavingLine(lane) {
  const line = leavingDOMLine[lane];
  if (!line) return;
  leavingDOMLine[lane] = null;
  line.getAnimations?.().forEach(animation => animation.cancel());
  line.remove();
}

function createLeavingClone(lane, outgoingLine, outgoingRect) {
  if (!outgoingLine || reducedMotionQuery.matches || !outgoingLine.textContent.trim()) return null;
  const computed = window.getComputedStyle(outgoingLine);
  const clone = document.createElement('div');
  clone.className = 'sub-line sub-line-leaving';
  clone.textContent = outgoingLine.textContent;
  clone.style.top = `${outgoingRect.top}px`;
  clone.style.left = `${outgoingRect.left}px`;
  clone.style.width = `${outgoingRect.width}px`;
  clone.style.fontSize = computed.fontSize;
  clone.style.fontWeight = computed.fontWeight;
  clone.style.fontFamily = computed.fontFamily;
  clone.style.lineHeight = computed.lineHeight;
  document.body.appendChild(clone);
  leavingDOMLine[lane] = clone;
  return clone;
}

function animateLeavingClone(lane, outgoingClone, { durationMs = LINE_ADVANCE_DURATION_MS, shiftY = '-0.45em' } = {}) {
  if (!outgoingClone) return;
  if (typeof outgoingClone.animate === 'function') {
    const animation = outgoingClone.animate([
      { opacity: 1, transform: 'translateY(0)' },
      { opacity: 0, transform: `translateY(${shiftY})` }
    ], {
      duration: durationMs,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'forwards'
    });
    const removeClone = () => {
      if (leavingDOMLine[lane] === outgoingClone) leavingDOMLine[lane] = null;
      outgoingClone.remove();
    };
    animation.onfinish = removeClone;
    animation.oncancel = removeClone;
  } else {
    if (leavingDOMLine[lane] === outgoingClone) leavingDOMLine[lane] = null;
    outgoingClone.remove();
  }
}

function animateRemainingLines(lines, previousPositions, excludedLine, durationMs = LINE_ADVANCE_DURATION_MS) {
  if (reducedMotionQuery.matches) return;
  for (const line of lines) {
    if (line === excludedLine || !line.isConnected || typeof line.animate !== 'function') continue;
    const previousRect = previousPositions.get(line);
    if (!previousRect) continue;
    const nextRect = line.getBoundingClientRect();
    const offsetY = previousRect.top - nextRect.top;
    if (Math.abs(offsetY) < 1) continue;
    line.animate([
      { transform: `translateY(${offsetY}px)` },
      { transform: 'translateY(0)' }
    ], {
      duration: durationMs,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
    });
  }
}

function advanceSubtitleDOM(lane, word) {
  if ((viewMode === 'lang1' && lane !== 'lang1') ||
      (viewMode === 'lang2' && lane !== 'lang2')) return;

  const element = document.getElementById(`sub-${lane}`);
  const currentActive = activeDOMLine[lane];
  if (!element || !currentActive) {
    rebuildSubtitleDOM(lane, false);
    appendWordSpan(lane, word, true);
    return;
  }

  const maxLines = getEffectiveVisibleLines(lane);
  const previousLines = Array.from(element.children);
  const previousPositions = new Map(previousLines.map(line => [line, line.getBoundingClientRect()]));
  const outgoingLine = previousLines.length >= maxLines ? previousLines[0] : null;
  previousLines.forEach(line => line.getAnimations?.().forEach(animation => animation.cancel()));
  clearLeavingLine(lane);

  const outgoingClone = outgoingLine ? createLeavingClone(lane, outgoingLine, previousPositions.get(outgoingLine)) : null;

  outgoingLine?.remove();
  while (element.children.length >= maxLines && element.firstElementChild !== currentActive) {
    element.firstElementChild.remove();
  }

  currentActive.className = 'sub-line';
  const nextActive = document.createElement('div');
  nextActive.className = 'sub-line-active';
  element.appendChild(nextActive);
  activeDOMLine[lane] = nextActive;
  appendWordSpan(lane, word, true);

  animateRemainingLines(previousLines, previousPositions, outgoingLine, LINE_ADVANCE_DURATION_MS);
  animateLeavingClone(lane, outgoingClone, { durationMs: LINE_ADVANCE_DURATION_MS, shiftY: '-0.45em' });
}

function fadeOldestVisibleLine(lane) {
  const maxLines = getEffectiveVisibleLines(lane);
  const popped = popOldestDisplayedLine(displayState[lane], maxLines);
  if (!popped.changed) return 0;

  if ((viewMode === 'lang1' && lane !== 'lang1') ||
      (viewMode === 'lang2' && lane !== 'lang2') ||
      viewMode === 'src') {
    return popped.remainingVisible;
  }

  const element = document.getElementById(`sub-${lane}`);
  if (!element) return popped.remainingVisible;
  const previousLines = Array.from(element.children);
  if (previousLines.length === 0) {
    rebuildSubtitleDOM(lane);
    return popped.remainingVisible;
  }

  const previousPositions = new Map(previousLines.map(line => [line, line.getBoundingClientRect()]));
  previousLines.forEach(line => line.getAnimations?.().forEach(animation => animation.cancel()));
  clearLeavingLine(lane);

  const outgoingLine = previousLines[0];
  const outgoingClone = createLeavingClone(lane, outgoingLine, previousPositions.get(outgoingLine));

  if (popped.wasActiveLine) {
    if (outgoingLine.classList.contains('sub-line-active')) {
      outgoingLine.replaceChildren();
      activeDOMLine[lane] = outgoingLine;
    } else {
      rebuildSubtitleDOM(lane, false);
    }
  } else {
    outgoingLine.remove();
    const expectedChildren = Math.max(1, popped.remainingVisible + (displayState[lane].activeLine ? 0 : 1));
    while (element.children.length > expectedChildren && element.firstElementChild !== activeDOMLine[lane]) {
      element.firstElementChild.remove();
    }
    animateRemainingLines(previousLines, previousPositions, outgoingLine, PAUSE_FADE_DURATION_MS);
  }

  animateLeavingClone(lane, outgoingClone, { durationMs: PAUSE_FADE_DURATION_MS, shiftY: '-0.55em' });
  return popped.remainingVisible;
}

function appendWordToDisplayState(lane, word) {
  let active = displayState[lane].activeLine;
  const fallbackMaxChars = 60;
  let breakReason = '';

  if (active) {
    // Check if the current active line ends with sentence punctuation (. ? !)
    const endsWithPunctuation = /[.?!]$/.test(active);

    const candidateLine = `${active} ${word}`;
    const renderedLineOverflow = renderedLineWouldOverflow(lane, candidateLine);
    const wouldExceedLimit = renderedLineOverflow ?? (candidateLine.length > fallbackMaxChars);

    if (endsWithPunctuation || wouldExceedLimit) {
      displayState[lane].lines.push(active);
      active = "";
      breakReason = endsWithPunctuation ? 'sentence' : 'length';
    }
  }

  // Append the new word
  active = active ? active + " " + word : word;
  displayState[lane].activeLine = active;

  const maxHistory = Math.max(30, getEffectiveVisibleLines(lane) + 8);
  while (displayState[lane].lines.length > maxHistory) {
    displayState[lane].lines.shift();
  }

  return breakReason;
}

function reflowSubtitleLane(lane) {
  clearLeavingLine(lane);
  const laneState = displayState[lane];
  const displayedText = [...laneState.lines, laneState.activeLine]
    .filter(Boolean)
    .join(' ');

  laneState.lines = [];
  laneState.activeLine = '';
  rebuildSubtitleDOM(lane, false);

  for (const word of displayedText.split(/\s+/).filter(Boolean)) {
    appendWordToDisplayState(lane, word);
  }
  rebuildSubtitleDOM(lane);
}

// rAF-based ticker state: last word timestamp per lane
const lastTickTime = { lang1: 0, lang2: 0 };

function resetLanePacing(lane) {
  queueReadyAt[lane] = 0;
  lastQueueDrainedAt[lane] = 0;
  smoothTickDelay[lane] = 185;
}

function enqueueWords(lane, words) {
  if (words.length === 0) return;
  const now = performance.now();
  markLaneActivity(lane, now);
  const wasEmpty = wordQueue[lane].length === 0;
  wordQueue[lane].push(...words.map(word => ({ word, queuedAt: now })));

  if (wasEmpty) {
    const hasOnlyBrieflyDrained = lastQueueDrainedAt[lane] > 0 &&
      now - lastQueueDrainedAt[lane] < 450;
    queueReadyAt[lane] = pacingMode === 'smooth' && !hasOnlyBrieflyDrained
      ? now + SMOOTH_START_BUFFER_MS
      : now;
    if (!hasOnlyBrieflyDrained) smoothTickDelay[lane] = 185;
  }
}

function markQueueDrained(lane, now) {
  queueReadyAt[lane] = 0;
  lastQueueDrainedAt[lane] = now;
  markLaneActivity(lane, performance.now());
}

function appendQueuedWord(lane, word) {
  markLaneActivity(lane, performance.now());
  const breakReason = appendWordToDisplayState(lane, word);
  if (breakReason) {
    advanceSubtitleDOM(lane, word);
  } else {
    appendWordSpan(lane, word, true);
  }
  return breakReason;
}

function tickLane(lane, now) {
  if (wordQueue[lane].length === 0) return;

  if (pacingMode === 'live') {
    const delay = getLiveTickDelay(wordQueue[lane].length);
    if (now - lastTickTime[lane] < delay) return;

    lastTickTime[lane] = now;
    const nextWord = wordQueue[lane].shift().word;
    const breakReason = appendQueuedWord(lane, nextWord);
    if (breakReason) {
      const breakPause = wordQueue[lane].length > 10 ? 150 : 350;
      lastTickTime[lane] += breakPause;
    }
    if (wordQueue[lane].length === 0) markQueueDrained(lane, now);
    return;
  }

  if (now < queueReadyAt[lane] || now - lastTickTime[lane] < smoothTickDelay[lane]) return;

  lastTickTime[lane] = now;
  const batchSize = Math.min(getSmoothBatchSize(wordQueue[lane].length), wordQueue[lane].length);
  let lastWord = '';
  let brokeWithoutPunctuation = false;
  for (let index = 0; index < batchSize; index++) {
    lastWord = wordQueue[lane].shift().word;
    const breakReason = appendQueuedWord(lane, lastWord);
    if (breakReason === 'length') brokeWithoutPunctuation = true;
    if (shouldEndSmoothBatch(lastWord)) break;
  }

  const remaining = wordQueue[lane].length;
  const punctuationPause = getPunctuationPause(lastWord, remaining);
  const fallbackLinePause = brokeWithoutPunctuation ? (remaining > 8 ? 60 : 160) : 0;
  lastTickTime[lane] += Math.max(punctuationPause, fallbackLinePause);

  if (remaining === 0) {
    markQueueDrained(lane, now);
    return;
  }

  const oldestWordAge = Math.max(0, now - wordQueue[lane][0].queuedAt);
  const targetDelay = getSmoothTargetDelay(remaining, oldestWordAge);
  smoothTickDelay[lane] = easeTickDelay(smoothTickDelay[lane], targetDelay);
}

function tickPauseFade(lane) {
  const config = getPauseFadeConfig(subtitlePauseFade);
  if (!config) return;
  const now = performance.now();
  if (wordQueue[lane].length > 0) {
    markLaneActivity(lane, now);
    return;
  }
  const visibleNow = countVisibleLaneLines(displayState[lane], getEffectiveVisibleLines(lane));
  if (visibleNow === 0) {
    pauseFadeActive[lane] = false;
    nextPauseFadeAt[lane] = 0;
    return;
  }
  if (!lastLaneActivityAt[lane]) {
    lastLaneActivityAt[lane] = now;
    return;
  }
  if (!pauseFadeActive[lane]) {
    if (now - lastLaneActivityAt[lane] < config.initialDelayMs) return;
    pauseFadeActive[lane] = true;
    const remaining = fadeOldestVisibleLine(lane);
    if (remaining > 0) {
      nextPauseFadeAt[lane] = now + getPauseFadeStepDelay(subtitlePauseFade, remaining);
    } else {
      resetLanePauseFade(lane);
    }
    return;
  }
  if (now < nextPauseFadeAt[lane]) return;
  const remaining = fadeOldestVisibleLine(lane);
  if (remaining > 0) {
    nextPauseFadeAt[lane] = now + getPauseFadeStepDelay(subtitlePauseFade, remaining);
  } else {
    resetLanePauseFade(lane);
  }
}

function rafLoop(timestamp) {
  tickLane('lang1', timestamp);
  tickLane('lang2', timestamp);
  tickPauseFade('lang1');
  tickPauseFade('lang2');
  requestAnimationFrame(rafLoop);
}

// Start the vsync-locked render loop
requestAnimationFrame(rafLoop);

// Redraws a lane instantly from the relay's full text: first connect, page
// refresh, reconnect, or a missed piece. No words are animated or guessed.
function redrawSubtitleLane(lane, words, seq) {
  displayState[lane] = { lines: [], activeLine: "", seq };
  wordQueue[lane] = [];
  resetLanePacing(lane);
  clearLeavingLine(lane);
  rebuildSubtitleDOM(lane, false);
  for (const word of words) {
    appendWordToDisplayState(lane, word);
  }
  rebuildSubtitleDOM(lane);
  if (words.length > 0) markLaneActivity(lane, performance.now());
  else resetLanePauseFade(lane);
}

// Shows a relay lane update. `addition` is the exact text Google sent for the
// newest piece; it animates in only when it directly follows what is shown.
function renderSubtitleLane(lane, addition) {
  const plan = laneUpdatePlan(displayState[lane].seq, subtitleState[lane] || emptyLaneState(), addition);
  if (plan.mode === 'append') {
    displayState[lane].seq = plan.seq;
    enqueueWords(lane, plan.words);
  } else if (plan.mode === 'redraw') {
    redrawSubtitleLane(lane, plan.words, plan.seq);
  }
}

function applyHostLayout(state) {
  if (!obsMode || !state?.obsLanguage) return;
  viewMode = obsLanguageToViewMode(state.obsLanguage);
}

function updateUIElements() {
  // 1. Language buttons text
  btnViewLang1.textContent = subtitleState.targetLanguageName1 || getLanguageName(subtitleState.targetLanguage1, 'Language 1');
  
  const isDualAvailable = subtitleState.isDual && subtitleState.targetLanguage2 !== 'none';
  if (isDualAvailable) {
    btnViewLang2.style.display = 'inline-block';
    btnViewLang2.textContent = subtitleState.targetLanguageName2 || getLanguageName(subtitleState.targetLanguage2, 'Language 2');
    btnViewBoth.style.display = 'inline-block';
  } else {
    btnViewLang2.style.display = 'none';
    btnViewBoth.style.display = 'none';
    if (viewMode === 'both' || viewMode === 'lang2') {
      viewMode = 'lang1';
      requestAnimationFrame(() => reflowSubtitleLane('lang1'));
    }
  }

  // 2. Active buttons selection styling
  btnViewBoth.classList.toggle('active', viewMode === 'both');
  btnViewLang1.classList.toggle('active', viewMode === 'lang1');
  btnViewLang2.classList.toggle('active', viewMode === 'lang2');
  btnViewBoth.setAttribute('aria-pressed', String(viewMode === 'both'));
  btnViewLang1.setAttribute('aria-pressed', String(viewMode === 'lang1'));
  btnViewLang2.setAttribute('aria-pressed', String(viewMode === 'lang2'));
  btnViewSrc.classList.toggle('active', viewMode === 'src');
  btnViewSrc.setAttribute('aria-pressed', String(viewMode === 'src'));
  document.body.classList.toggle('single-language-layout', viewMode !== 'both');
  notesView.setView({ mode: viewMode });
  originalView.setEnabled(viewMode === 'src');

  // 3. Grid Columns Visibility
  if (viewMode === 'both') {
    secLang1.classList.remove('hidden');
    secLang1.style.display = 'flex';
    secLang2.classList.remove('hidden');
    secLang2.style.display = 'flex';
  } else if (viewMode === 'lang1') {
    secLang1.classList.remove('hidden');
    secLang1.style.display = 'flex';
    secLang2.classList.add('hidden');
  } else if (viewMode === 'lang2') {
    secLang1.classList.add('hidden');
    secLang2.classList.remove('hidden');
    secLang2.style.display = 'flex';
  } else if (viewMode === 'src') {
    secLang1.classList.add('hidden');
    secLang2.classList.add('hidden');
  }
}

// Audio Playback Engine
const subtitlePcmRemainder = { 1: new Uint8Array(0), 2: new Uint8Array(0) };

function playPCMChunk(base64Data, channelId) {
  if (!audioEnabled || !audioContext) return;

  // Drop audio playback if that language is currently hidden by View Mode
  if (viewMode === 'src') return;
  if (viewMode === 'lang1' && channelId !== 1) return;
  if (viewMode === 'lang2' && channelId !== 2) return;

  try {
    initAudioContext();

    const decoded = decodePcm16Base64(base64Data, subtitlePcmRemainder[channelId] || new Uint8Array(0));
    subtitlePcmRemainder[channelId] = decoded.remainder;
    const float32 = decoded.float32;
    if (float32.length === 0) return;

    // Create AudioBuffer
    const audioBuffer = audioContext.createBuffer(1, float32.length, 24000);
    audioBuffer.copyToChannel(float32, 0);

    // Connect source node
    const sourceNode = audioContext.createBufferSource();
    sourceNode.buffer = audioBuffer;
    sourceNode.connect(audioContext.destination);

    const now = audioContext.currentTime;
    const queuedStart = channelId === 1 ? nextStartTime1 : nextStartTime2;
    const scheduled = schedulePlayback(now, queuedStart, audioBuffer.duration);
    if (channelId === 1) nextStartTime1 = scheduled.nextQueued;
    else nextStartTime2 = scheduled.nextQueued;
    if (!scheduled.play) return;

    sourceNode.start(scheduled.start);
  } catch (err) {
    console.error("Subtitles player failed to play PCM audio:", err);
  }
}

function connect() {
  if (subtitleSocket && (subtitleSocket.readyState === WebSocket.OPEN || subtitleSocket.readyState === WebSocket.CONNECTING)) return;
  const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProtocol}//${window.location.host}/local-subtitles-ws`;
  
  statusIndicator.style.backgroundColor = "#f59e0b"; // Yellow (Connecting)
  statusIndicator.style.boxShadow = "0 0 8px #f59e0b";
  statusIndicator.title = "Connecting to Host...";
  statusIndicator.setAttribute('aria-label', 'Connecting to host');
  
  const socket = new WebSocket(wsUrl);
  subtitleSocket = socket;

  let totalMsgs = 0;

  socket.onopen = () => {
    if (subtitleSocket !== socket) return;
    clearTimeout(reconnectTimer);
    reconnectAttempt = 0;
    statusIndicator.style.backgroundColor = "#10b981"; // Green (Connected)
    statusIndicator.style.boxShadow = "0 0 8px #10b981";
    statusIndicator.title = "Connected to Host";
    statusIndicator.setAttribute('aria-label', 'Connected to host');
    originalView.resubscribe();
  };

  socket.onmessage = (event) => {
    if (subtitleSocket !== socket) return;
    totalMsgs++;

    try {
      const data = JSON.parse(event.data);
      
      if (data.type === 'sync') {
        subtitleState = {
          ...data.state,
          lang1: normalizeLaneState(data.state?.lang1),
          lang2: normalizeLaneState(data.state?.lang2)
        };
        pacingMode = normalizePacingMode(subtitleState.subtitlePacing);
        if (!hasLocalDisplayOverride) {
          applySubtitleDisplaySettings(
            subtitleState.subtitleLineCount,
            subtitleState.subtitleTextSize,
            subtitleState.subtitleFont,
            subtitleState.subtitleFullScreen,
            subtitleState.subtitlePauseFade,
            false
          );
        }
        applyHostLayout(subtitleState);
        updateUIElements();
        renderSubtitleLane("lang1");
        renderSubtitleLane("lang2");
        if (data.messageNotes) {
          syncHostNotesSettings(data.messageNotes);
          notesView.update(data.messageNotes);
          updateSourceButton(data.messageNotes.source);
        }
      } else if (data.type === 'projector-display') {
        subtitleState.subtitleLineCount = normalizeSubtitleLineCount(data.subtitleLineCount);
        subtitleState.subtitleTextSize = normalizeSubtitleTextSize(data.subtitleTextSize);
        subtitleState.subtitleFont = normalizeSubtitleFont(data.subtitleFont ?? subtitleState.subtitleFont);
        subtitleState.subtitleFullScreen = normalizeSubtitleFullScreen(
          data.subtitleFullScreen ?? subtitleState.subtitleFullScreen
        );
        subtitleState.subtitlePauseFade = normalizeSubtitlePauseFade(
          data.subtitlePauseFade ?? subtitleState.subtitlePauseFade
        );
        if (window.innerWidth > 700 || !hasLocalDisplayOverride) {
          if (window.innerWidth > 700) {
            hasLocalDisplayOverride = false;
            try {
              localStorage.removeItem(SUBTITLE_DISPLAY_SETTINGS_KEY);
            } catch {
              // ignore storage failures
            }
          }
          applySubtitleDisplaySettings(
            subtitleState.subtitleLineCount,
            subtitleState.subtitleTextSize,
            subtitleState.subtitleFont,
            subtitleState.subtitleFullScreen,
            subtitleState.subtitlePauseFade,
            false
          );
        }
      } else if (data.type === 'message-notes') {
        syncHostNotesSettings(data.state);
        notesView.update(data.state);
        updateSourceButton(data.state?.source);
      } else if (data.type === 'source') {
        originalView.handle(data);
      } else if (data.type === 'append') {
        if ((data.lane === 'lang1' || data.lane === 'lang2') && typeof data.text === 'string') {
          subtitleState[data.lane] = normalizeLaneState({ text: data.full, seq: data.seq });
          renderSubtitleLane(data.lane, data.text);
        }
      } else if (data.type === 'audio') {
        playPCMChunk(data.audioData, data.channelId);
      } else if (data.type === 'clear') {
        subtitleState.lang1 = emptyLaneState();
        subtitleState.lang2 = emptyLaneState();
        displayState.lang1 = { lines: [], activeLine: "", seq: 0 };
        displayState.lang2 = { lines: [], activeLine: "", seq: 0 };
        wordQueue.lang1 = [];
        wordQueue.lang2 = [];
        resetLanePacing('lang1');
        resetLanePacing('lang2');
        resetLanePauseFade('lang1');
        resetLanePauseFade('lang2');
        activeDOMLine.lang1 = null;
        activeDOMLine.lang2 = null;
        clearLeavingLine('lang1');
        clearLeavingLine('lang2');
        
        const sec1 = document.getElementById("sub-lang1");
        if (sec1) sec1.innerHTML = "-";
        const sec2 = document.getElementById("sub-lang2");
        if (sec2) sec2.innerHTML = "-";
        originalView.clear();
      }
    } catch (err) {
      console.error("Error parsing WebSocket message:", err);
    }
  };

  socket.onclose = () => {
    if (subtitleSocket !== socket) return;
    subtitleSocket = null;
    statusIndicator.style.backgroundColor = "#ef4444"; // Red (Disconnected)
    statusIndicator.style.boxShadow = "0 0 8px #ef4444";
    statusIndicator.title = "Disconnected (Retrying...)";
    statusIndicator.setAttribute('aria-label', 'Disconnected. Retrying connection');
    const delay = Math.min(1000 * (2 ** reconnectAttempt), 8000);
    reconnectAttempt++;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delay);
  };

  socket.onerror = () => {
    if (subtitleSocket !== socket) return;
    socket.close();
  };
}

// --- Corner QR: stays on the projector while subtitles keep running ---
let subtitlesUrl = `${window.location.protocol}//${window.location.host}/subtitles.html`;
let qrFloatEnabled = false;
let qrRenderedFor = '';

function renderProjectorQr() {
  if (!qrFloatEnabled || qrRenderedFor === subtitlesUrl) return;
  QRCode.toCanvas(qrCanvasProjector, subtitlesUrl, {
    width: 168,
    margin: 1,
    color: {
      dark: '#000000',
      light: '#ffffff'
    },
    errorCorrectionLevel: 'M'
  }, function (error) {
    if (error) console.error("Projector QR Code error:", error);
    else qrRenderedFor = subtitlesUrl;
  });
}

function setQrFloat(enabled, persist = true) {
  qrFloatEnabled = Boolean(enabled);
  qrFloat.classList.toggle('hidden', !qrFloatEnabled);
  qrFloat.setAttribute('aria-hidden', String(!qrFloatEnabled));
  btnQrToggle.classList.toggle('active', qrFloatEnabled);
  btnQrToggle.setAttribute('aria-pressed', String(qrFloatEnabled));
  btnQrToggle.textContent = qrFloatEnabled ? 'QR On' : 'QR Off';
  document.body.classList.toggle('qr-on', qrFloatEnabled);
  btnQrToggle.title = qrFloatEnabled
    ? 'Hide the corner QR code.'
    : 'Show a QR code in the bottom-right so people can open subtitles on their phone.';
  if (persist) {
    try {
      localStorage.setItem(PROJECTOR_QR_KEY, qrFloatEnabled ? '1' : '0');
    } catch (error) {
      console.warn('Unable to save projector QR setting:', error);
    }
  }
  if (qrFloatEnabled) renderProjectorQr();
}

try {
  setQrFloat(localStorage.getItem(PROJECTOR_QR_KEY) === '1', false);
} catch (error) {
  console.warn('Unable to load projector QR setting:', error);
}

async function initProjectorSharingQR() {
  try {
    const res = await fetch('/api/network-ip');
    const data = await res.json();
    const port = window.location.port ? `:${window.location.port}` : '';
    const nextUrl = `${window.location.protocol}//${data.ip}${port}/subtitles.html`;
    if (nextUrl !== subtitlesUrl) {
      subtitlesUrl = nextUrl;
      qrRenderedFor = '';
      renderProjectorQr();
    }
  } catch (err) {
    console.error("Could not fetch network IP for QR code:", err);
  }
}
initProjectorSharingQR();

btnQrToggle.addEventListener('click', () => {
  setQrFloat(!qrFloatEnabled);
  resetControlsTimer();
});

const localNotesAllowed = { summary: true, verses: true };
const hostNotesEnabled = { summary: false, verses: true };

function syncScreenNotesButtons() {
  notesView.setView({
    summary: localNotesAllowed.summary,
    verses: localNotesAllowed.verses
  });
  for (const [part, { button, name, what }] of Object.entries(SCREEN_NOTES_PARTS)) {
    const hostOn = hostNotesEnabled[part];
    const effective = hostOn && localNotesAllowed[part];
    button.classList.toggle('active', effective);
    button.setAttribute('aria-pressed', String(effective));
    button.textContent = `${name} ${effective ? 'On' : 'Off'}`;
    if (!hostOn) {
      button.title = window.innerWidth > 700
        ? `${name} is turned off on the dashboard. Click to turn on ${what}.`
        : `${name} is turned off on the dashboard.`;
    } else {
      button.title = effective
        ? `Hide ${what} on this screen only.`
        : `Show ${what} on this screen.`;
    }
  }
}

function syncHostNotesSettings(notesState) {
  if (!notesState?.settings) return;
  hostNotesEnabled.summary = Boolean(notesState.settings.notes);
  hostNotesEnabled.verses = notesState.settings.verses !== false;
  syncScreenNotesButtons();
}

function setNotesPartOnThisScreen(part, enabled, persist = true) {
  localNotesAllowed[part] = Boolean(enabled);
  const { key } = SCREEN_NOTES_PARTS[part];
  syncScreenNotesButtons();
  if (persist) {
    try {
      localStorage.setItem(key, localNotesAllowed[part] ? '1' : '0');
    } catch (error) {
      console.warn('Unable to save the notes setting:', error);
    }
  }
}

function savedNotesPart(key) {
  try {
    return (localStorage.getItem(key) ?? localStorage.getItem(OLD_PROJECTOR_NOTES_KEY)) !== '0';
  } catch (error) {
    return true;
  }
}

for (const [part, { button, key }] of Object.entries(SCREEN_NOTES_PARTS)) {
  localNotesAllowed[part] = savedNotesPart(key);
  button.addEventListener('click', () => {
    if (!hostNotesEnabled[part] && window.innerWidth > 700 && subtitleSocket?.readyState === WebSocket.OPEN) {
      setNotesPartOnThisScreen(part, true);
      const settingKey = part === 'summary' ? 'notes' : 'verses';
      hostNotesEnabled[part] = true;
      subtitleSocket.send(JSON.stringify({ type: 'notes-settings', settings: { [settingKey]: true } }));
      syncScreenNotesButtons();
    } else {
      setNotesPartOnThisScreen(part, !localNotesAllowed[part]);
    }
    resetControlsTimer();
  });
}
syncScreenNotesButtons();

connect();
