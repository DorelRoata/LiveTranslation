// Server-side live subtitle paraphraser for the local relay.
// Runs a fast Gemini Flash-Lite text pass over short buffered thought-units
// when enabled by the operator, using both the raw translation and original
// spoken transcript. Always boots Off and resets to Off between sessions.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PARAPHRASE_SETTINGS,
  PARAPHRASE_MODELS,
  buildParaphraseRequest,
  formatParaphrasedAddition,
  getParaphraseLevelSpec,
  isParaphraseLengthSafe,
  normalizeParaphraseSettings,
  parseParaphraseResponse,
  persistedParaphrasePreferences,
  shouldFlushParaphraseBuffer
} from './src/paraphrase.js';

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta/models';
const SETTINGS_FILE = 'paraphrase.json';
const DEFAULT_REQUEST_TIMEOUT_MS = 2200;
const AUTH_COOLDOWN_MS = 60_000;
const ERROR_COOLDOWN_MS = 15_000;
const NEW_SESSION_SILENCE_MS = 30 * 60_000;
const MAX_TAIL_CHARS = 360;
const MAX_SOURCE_TAIL_CHARS = 900;
const LANGUAGE_VOTES = 20;

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const CLOSING_PUNCTUATION = /^[,.;:!?…)\]}"'”’»。、，！？；：]/u;

function appendTail(current, addition, maxChars) {
  const joined = current + addition;
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
}

function spokenCode(code) {
  const value = String(code || '').trim().toLowerCase();
  if (!value || value === 'auto' || value === 'none') return '';
  return value.startsWith('zh') ? value : value.split('-')[0];
}

function joinRawToTail(tail, rawChunk) {
  if (typeof rawChunk !== 'string' || !rawChunk.trim()) return '';
  if (!tail || !tail.trim()) return rawChunk.trimStart();
  if (/^\s/.test(rawChunk) || /\s$/.test(tail)) return rawChunk;
  if (CLOSING_PUNCTUATION.test(rawChunk)) return rawChunk;
  if (UNSPACED_SCRIPT.test(tail[tail.length - 1]) || UNSPACED_SCRIPT.test(rawChunk[0])) return rawChunk;
  return ` ${rawChunk}`;
}

function makeLaneState() {
  return {
    pending: '',
    firstAt: 0,
    lastAt: 0,
    inFlight: false,
    inFlightEpoch: 0,
    emittedTail: '',
    pauseTimer: null,
    maxWaitTimer: null
  };
}

export function createParaphraser({
  emitLane = () => {},
  broadcast = () => {},
  readApiKey = async () => '',
  configDir = '',
  fetchImpl = globalThis.fetch,
  now = Date.now,
  logger = console,
  isReadingActive = () => false,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout
} = {}) {
  let settings = { ...DEFAULT_PARAPHRASE_SETTINGS };
  let setup = { sourceLanguage: 'auto', targetLanguage1: 'en', targetLanguage2: 'none' };
  let status = { state: 'off', detail: '' };
  let activeModel = PARAPHRASE_MODELS[0].id;
  let preferredModelIndex = 0;
  let avgLatencyMs = 0;
  let chunksParaphrased = 0;
  let fallbacks = 0;
  let scriptureSkipped = 0;
  let cooldownUntil = 0;
  let consecutiveFailures = 0;
  let lastTextAt = 0;
  let sourceTail = '';
  let heard = [];
  let spoken = '';
  let epoch = 0;
  let disposed = false;

  const lanes = {
    lang1: makeLaneState(),
    lang2: makeLaneState()
  };

  const settingsPath = configDir ? path.join(configDir, SETTINGS_FILE) : '';
  let settingsChanged = false;
  const loaded = (async () => {
    if (!settingsPath) return;
    try {
      const parsed = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      if (!settingsChanged) {
        // Preferences persist, but paraphrasing always starts Off on boot.
        settings = normalizeParaphraseSettings({ ...parsed, enabled: false }, DEFAULT_PARAPHRASE_SETTINGS);
        publish();
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger.warn?.(`Paraphrase preferences could not be read: ${error.message}`);
    }
  })();

  async function savePreferences() {
    if (!settingsPath) return;
    try {
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, `${JSON.stringify(persistedParaphrasePreferences(settings), null, 2)}\n`);
    } catch (error) {
      logger.warn?.(`Paraphrase preferences could not be saved: ${error.message}`);
    }
  }

  function laneTargetLanguage(lane) {
    const code = lane === 'lang1' ? setup.targetLanguage1 : setup.targetLanguage2;
    return code && code !== 'none' ? String(code) : 'en';
  }

  function currentSourceLanguage() {
    if (spoken) return spoken;
    const configured = spokenCode(setup.sourceLanguage);
    return configured || '';
  }

  function snapshot() {
    return {
      settings: { ...settings },
      status: {
        state: settings.enabled ? status.state : 'off',
        detail: settings.enabled ? status.detail : '',
        model: activeModel,
        avgLatencyMs,
        chunksParaphrased,
        fallbacks,
        scriptureSkipped
      }
    };
  }

  function publish() {
    if (!disposed) broadcast({ type: 'paraphrase-state', state: snapshot() });
  }

  function setStatus(state, detail = '') {
    status = { state, detail };
  }

  function clearLaneTimers(laneState) {
    if (laneState.pauseTimer) {
      clearTimeoutFn(laneState.pauseTimer);
      laneState.pauseTimer = null;
    }
    if (laneState.maxWaitTimer) {
      clearTimeoutFn(laneState.maxWaitTimer);
      laneState.maxWaitTimer = null;
    }
  }

  function scheduleLaneTimers(lane) {
    const laneState = lanes[lane];
    if (!laneState || disposed || !laneState.pending.trim() || laneState.inFlight) return;
    clearLaneTimers(laneState);

    const spec = getParaphraseLevelSpec(settings.level);
    const t = now();
    const pauseDelay = Math.max(25, spec.pauseMs - Math.max(0, t - laneState.lastAt));
    const maxDelay = Math.max(25, spec.maxWaitMs - Math.max(0, t - laneState.firstAt));

    laneState.pauseTimer = setTimeoutFn(() => {
      laneState.pauseTimer = null;
      void flushLane(lane);
    }, pauseDelay);
    laneState.pauseTimer?.unref?.();

    laneState.maxWaitTimer = setTimeoutFn(() => {
      laneState.maxWaitTimer = null;
      void flushLane(lane);
    }, maxDelay);
    laneState.maxWaitTimer?.unref?.();
  }

  function recordLatency(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    avgLatencyMs = avgLatencyMs ? Math.round(avgLatencyMs * 0.7 + ms * 0.3) : Math.round(ms);
  }

  function emitFormatted(lane, addition, meta) {
    if (!addition || !addition.trim()) return;
    lanes[lane].emittedTail = appendTail(lanes[lane].emittedTail, addition, MAX_TAIL_CHARS);
    emitLane(lane, addition, meta);
  }

  async function callGeminiParaphrase(apiKey, request) {
    const deadline = now() + requestTimeoutMs;
    const total = PARAPHRASE_MODELS.length;
    let lastError = null;

    for (let offset = 0; offset < total; offset++) {
      const idx = (preferredModelIndex + offset) % total;
      const candidate = PARAPHRASE_MODELS[idx];
      const thinkingOptions = candidate.thinking ? [candidate.thinking, null] : [null];

      for (const thinking of thinkingOptions) {
        const remaining = deadline - now();
        if (remaining <= 50) throw Object.assign(new Error('Paraphrase timed out.'), { name: 'TimeoutError' });

        const body = { ...request, generationConfig: { ...request.generationConfig } };
        if (thinking) body.generationConfig.thinkingConfig = thinking;

        const response = await fetchImpl(`${GEMINI_API}/${candidate.id}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(remaining)
        });
        const data = await response.json().catch(() => ({}));
        if (response.ok) {
          const text = data.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('') || '';
          if (!text) {
            throw new Error(data.promptFeedback?.blockReason
              ? `Gemini declined (${data.promptFeedback.blockReason}).`
              : 'Gemini returned an empty response.');
          }
          preferredModelIndex = idx;
          activeModel = candidate.id;
          return text;
        }
        const message = data.error?.message || `HTTP ${response.status}`;
        lastError = Object.assign(new Error(message), { httpStatus: response.status });
        if (response.status === 400 && thinking && /thinking/i.test(message)) continue;
        // Fail over to the next Flash candidate on missing model, unsupported config,
        // transient overload (503), or per-model rate limit (429) while budget remains.
        if ([400, 404, 429, 503].includes(response.status)) break;
        throw lastError;
      }
    }
    throw lastError || new Error('No Gemini Flash model available for paraphrasing.');
  }

  async function flushLane(lane, { forceRaw = false } = {}) {
    const laneState = lanes[lane];
    if (!laneState || disposed || laneState.inFlight) return;
    if (!laneState.pending.trim()) {
      clearLaneTimers(laneState);
      laneState.pending = '';
      laneState.firstAt = 0;
      return;
    }

    clearLaneTimers(laneState);
    const chunk = laneState.pending;
    laneState.pending = '';
    laneState.firstAt = 0;
    laneState.lastAt = 0;

    if (forceRaw || !settings.enabled) {
      const rawAddition = joinRawToTail(laneState.emittedTail, chunk);
      emitFormatted(lane, rawAddition, { paraphrased: false });
      return;
    }

    if (isReadingActive()) {
      scriptureSkipped += 1;
      setStatus('scripture', 'Bible reading detected — keeping exact wording.');
      const rawAddition = joinRawToTail(laneState.emittedTail, chunk);
      emitFormatted(lane, rawAddition, { paraphrased: false, scripture: true });
      publish();
      return;
    }

    if (cooldownUntil > now()) {
      fallbacks += 1;
      const rawAddition = joinRawToTail(laneState.emittedTail, chunk);
      emitFormatted(lane, rawAddition, { paraphrased: false, fallback: true });
      return;
    }

    const apiKey = await readApiKey().catch(() => '');
    if (!apiKey) {
      fallbacks += 1;
      setStatus('error', 'Gemini API key not configured — showing exact translation.');
      const rawAddition = joinRawToTail(laneState.emittedTail, chunk);
      emitFormatted(lane, rawAddition, { paraphrased: false, fallback: true });
      publish();
      return;
    }

    const requestEpoch = epoch;
    const alreadyShown = laneState.emittedTail;
    const request = buildParaphraseRequest({
      targetLanguageCode: laneTargetLanguage(lane),
      sourceLanguageCode: currentSourceLanguage(),
      alreadyShown,
      sourceSpeech: sourceTail,
      rawTranslation: chunk,
      level: settings.level,
      tone: settings.tone
    });

    laneState.inFlight = true;
    laneState.inFlightEpoch = requestEpoch;
    const startedAt = now();
    try {
      const rawJson = await callGeminiParaphrase(apiKey, request);
      if (disposed || requestEpoch !== epoch) return;
      const parsedText = parseParaphraseResponse(rawJson);
      if (!isParaphraseLengthSafe(chunk, parsedText)) {
        fallbacks += 1;
        logger.warn?.(`Subtitle paraphrase rejected oversized output (${lane}): raw=${chunk.length} chars, out=${parsedText.length} chars`);
        setStatus('fallback', 'Kept exact translation (paraphrase output was unusually long).');
        const rawAddition = joinRawToTail(alreadyShown, chunk);
        emitFormatted(lane, rawAddition, { paraphrased: false, fallback: true });
        publish();
        return;
      }
      const formatted = formatParaphrasedAddition(alreadyShown, parsedText, chunk);
      recordLatency(now() - startedAt);
      chunksParaphrased += 1;
      consecutiveFailures = 0;
      cooldownUntil = 0;
      setStatus('active', '');
      if (formatted) {
        emitFormatted(lane, formatted, { paraphrased: true, raw: chunk });
      }
      publish();
    } catch (error) {
      if (disposed || requestEpoch !== epoch) return;
      fallbacks += 1;
      consecutiveFailures += 1;
      const httpStatus = error?.httpStatus || 0;
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      let detail = isTimeout
        ? 'Gemini was slow — fell back to exact translation for that line.'
        : `Paraphrase fallback: ${error?.message || 'request failed'}`;
      if (httpStatus === 401 || httpStatus === 403) {
        cooldownUntil = now() + AUTH_COOLDOWN_MS;
        detail = 'Gemini API key was rejected — showing exact translation for 60 s.';
      } else if (httpStatus === 429 || consecutiveFailures >= 3) {
        cooldownUntil = now() + ERROR_COOLDOWN_MS;
        detail = httpStatus === 429
          ? 'Gemini rate limit reached — showing exact translation for 15 s.'
          : 'Gemini paraphrase unavailable — showing exact translation for 15 s.';
      }
      logger.warn?.(`Subtitle paraphrase fallback (${lane}): ${error?.message || error}`);
      setStatus(httpStatus === 401 || httpStatus === 403 ? 'error' : 'fallback', detail);
      const rawAddition = joinRawToTail(alreadyShown, chunk);
      emitFormatted(lane, rawAddition, { paraphrased: false, fallback: true });
      publish();
    } finally {
      if (laneState.inFlightEpoch === requestEpoch) {
        laneState.inFlight = false;
      }
      if (!disposed && requestEpoch === epoch && laneState.pending.trim()) {
        if (!settings.enabled) {
          void flushLane(lane, { forceRaw: true });
        } else {
          const t = now();
          const flushReason = shouldFlushParaphraseBuffer({
            text: laneState.pending,
            ageMs: t - laneState.firstAt,
            idleMs: t - laneState.lastAt,
            level: settings.level
          });
          if (flushReason) void flushLane(lane);
          else scheduleLaneTimers(lane);
        }
      }
    }
  }

  function isEnabled() {
    return Boolean(settings.enabled);
  }

  function applySettings(input = {}) {
    settingsChanged = true;
    cooldownUntil = 0;
    consecutiveFailures = 0;
    const wasEnabled = settings.enabled;
    settings = normalizeParaphraseSettings(input, settings);
    if (!settings.enabled) {
      setStatus('off', '');
      if (wasEnabled) {
        for (const lane of ['lang1', 'lang2']) {
          if (lanes[lane].pending.trim() && !lanes[lane].inFlight) {
            void flushLane(lane, { forceRaw: true });
          } else {
            clearLaneTimers(lanes[lane]);
          }
        }
      }
    } else if (!wasEnabled || status.state === 'off' || status.state === 'error' || status.state === 'fallback') {
      setStatus('ready', '');
    }
    void savePreferences();
    publish();
  }

  function setLanguages(nextSetup = {}) {
    setup = {
      sourceLanguage: nextSetup.sourceLanguage || setup.sourceLanguage || 'auto',
      targetLanguage1: nextSetup.targetLanguage1 || 'en',
      targetLanguage2: nextSetup.targetLanguage2 || 'none'
    };
  }

  function noteSpokenLanguage(language) {
    const code = spokenCode(language);
    if (!code) return;
    heard = [...heard, code].slice(-LANGUAGE_VOTES);
    const votes = new Map();
    for (const item of heard) votes.set(item, (votes.get(item) || 0) + 1);
    const [leader] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
    if (leader) spoken = leader;
  }

  function checkSilenceReset(t) {
    if (lastTextAt && t - lastTextAt > NEW_SESSION_SILENCE_MS) {
      endSession('silence');
      return true;
    }
    return false;
  }

  function addSource(text, language = '') {
    if (typeof text !== 'string' || !text.trim()) return;
    const t = now();
    checkSilenceReset(t);
    lastTextAt = t;
    sourceTail = appendTail(sourceTail, text, MAX_SOURCE_TAIL_CHARS);
    noteSpokenLanguage(language);
  }

  // Keep emittedTail warm even while paraphrasing is Off, so flipping it On
  // mid-sentence immediately gives Gemini the previous 1–2 sentences on screen.
  function notePassThrough(lane, text) {
    if (!lanes[lane] || typeof text !== 'string' || !text.trim()) return;
    const t = now();
    checkSilenceReset(t);
    lastTextAt = t;
    lanes[lane].emittedTail = appendTail(lanes[lane].emittedTail, text, MAX_TAIL_CHARS);
  }

  function pushLane(lane, text, { targetLanguage = '' } = {}) {
    if (!lanes[lane] || typeof text !== 'string' || !text.trim()) return false;
    const t = now();
    if (checkSilenceReset(t)) return false;
    if (!settings.enabled) {
      notePassThrough(lane, text);
      return false;
    }
    if (targetLanguage && targetLanguage !== 'none') {
      if (lane === 'lang1') setup.targetLanguage1 = targetLanguage;
      if (lane === 'lang2') setup.targetLanguage2 = targetLanguage;
    }

    lastTextAt = t;
    const laneState = lanes[lane];
    laneState.pending = laneState.pending ? laneState.pending + text : text;
    if (!laneState.firstAt) laneState.firstAt = t;
    laneState.lastAt = t;

    if (!laneState.inFlight) {
      const flushReason = shouldFlushParaphraseBuffer({
        text: laneState.pending,
        ageMs: t - laneState.firstAt,
        idleMs: 0,
        level: settings.level
      });
      if (flushReason) void flushLane(lane);
      else scheduleLaneTimers(lane);
    }
    return true;
  }

  function clear() {
    epoch += 1;
    sourceTail = '';
    for (const laneState of Object.values(lanes)) {
      clearLaneTimers(laneState);
      laneState.pending = '';
      laneState.firstAt = 0;
      laneState.lastAt = 0;
      laneState.emittedTail = '';
      laneState.inFlight = false;
    }
  }

  // Ends a session (stop button, long silence gap): always resets enabled to Off
  // while preserving the operator's saved slider level and tone.
  function endSession() {
    const wasEnabled = settings.enabled;
    clear();
    lastTextAt = 0;
    heard = [];
    spoken = '';
    settings = { ...settings, enabled: false };
    setStatus('off', '');
    if (wasEnabled) publish();
  }

  function resetToDefaults() {
    settingsChanged = true;
    clear();
    settings = { ...DEFAULT_PARAPHRASE_SETTINGS };
    setStatus('off', '');
    void savePreferences();
    publish();
  }

  function dispose() {
    disposed = true;
    for (const laneState of Object.values(lanes)) {
      clearLaneTimers(laneState);
    }
  }

  function summary() {
    const spec = getParaphraseLevelSpec(settings.level);
    return {
      enabled: Boolean(settings.enabled),
      level: settings.level,
      levelLabel: spec.label,
      tone: settings.tone,
      state: settings.enabled ? status.state : 'off',
      detail: settings.enabled ? status.detail : '',
      model: activeModel,
      avgLatencyMs,
      chunksParaphrased,
      fallbacks,
      scriptureSkipped
    };
  }

  return {
    loaded,
    isEnabled,
    applySettings,
    setLanguages,
    addSource,
    notePassThrough,
    pushLane,
    flushLane,
    clear,
    endSession,
    resetToDefaults,
    snapshot,
    summary,
    dispose
  };
}
