import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  DEFAULT_PARAPHRASE_SETTINGS,
  PARAPHRASE_LEVELS,
  PARAPHRASE_MODELS,
  buildParaphraseRequest,
  formatParaphrasedAddition,
  isParaphraseLengthSafe,
  normalizeParaphraseSettings,
  parseParaphraseResponse,
  persistedParaphrasePreferences,
  shouldFlushParaphraseBuffer
} from '../src/paraphrase.js';
import { createParaphraser } from '../server-paraphrase.js';
import { attachLocalRelay, setActiveRelay } from '../server-support.js';

function fakeGeminiResponse(text) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        candidates: [{ content: { parts: [{ text: JSON.stringify({ text }) }] } }]
      };
    }
  };
}

function fakeErrorResponse(status, message) {
  return {
    ok: false,
    status,
    async json() {
      return { error: { message } };
    }
  };
}

test('default settings are Off and normalization guards invalid slider stops and styles', () => {
  assert.deepEqual(DEFAULT_PARAPHRASE_SETTINGS, { enabled: false, level: 2, tone: 'church' });
  assert.deepEqual(normalizeParaphraseSettings({}), DEFAULT_PARAPHRASE_SETTINGS);

  for (const level of [1, 2, 3, 4]) {
    assert.equal(normalizeParaphraseSettings({ level }).level, level);
    assert.ok(PARAPHRASE_LEVELS[level].label);
  }
  assert.equal(normalizeParaphraseSettings({ level: 0 }).level, 2);
  assert.equal(normalizeParaphraseSettings({ level: 5 }).level, 2);
  assert.equal(normalizeParaphraseSettings({ level: 2.5 }).level, 2);
  assert.equal(normalizeParaphraseSettings({ tone: 'general' }).tone, 'general');
  assert.equal(normalizeParaphraseSettings({ tone: 'pirate' }).tone, 'church');
  assert.equal(normalizeParaphraseSettings({ enabled: 'yes' }).enabled, false);

  // Persisted preferences never store enabled=true so startup is always Off.
  assert.deepEqual(
    persistedParaphrasePreferences({ enabled: true, level: 4, tone: 'general' }),
    { level: 4, tone: 'general' }
  );
});

test('request builder covers all 4 levels, omits deprecated sampling params, and enforces JSON schema', () => {
  assert.equal(PARAPHRASE_MODELS[0].id, 'gemini-flash-lite-latest');
  assert.equal(PARAPHRASE_MODELS[0].thinking.thinkingLevel, 'minimal');
  assert.equal(PARAPHRASE_MODELS[1].id, 'gemini-3.5-flash-lite');

  for (const level of [1, 2, 3, 4]) {
    const req = buildParaphraseRequest({
      targetLanguageCode: 'en',
      sourceLanguageCode: 'ro',
      alreadyShown: 'God calls us to peace.',
      sourceSpeech: 'și când venim la El cu inima curată',
      rawTranslation: 'and when we, when you come to him with the clean heart.',
      level,
      tone: level === 4 ? 'general' : 'church'
    });
    const sys = req.systemInstruction.parts[0].text;
    const user = req.contents[0].parts[0].text;
    assert.match(sys, new RegExp(`Level ${level} of 4`));
    assert.match(sys, new RegExp(PARAPHRASE_LEVELS[level].label));
    assert.match(user, /already_shown \(DO NOT REPEAT\):\nGod calls us to peace\./);
    assert.match(user, /source_speech \(recent original-language transcript\):/);
    assert.match(user, /raw_translation \(rewrite ONLY this segment\):/);
    assert.equal(req.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(req.generationConfig.responseSchema.required, ['text']);
    assert.equal('temperature' in req.generationConfig, false);
    assert.equal('topP' in req.generationConfig, false);
    assert.equal('topK' in req.generationConfig, false);
  }
});

test('buffer flush rules scale across levels and handle pauses, caps, and unspaced scripts', () => {
  // Short non-terminal fragment waits.
  assert.equal(shouldFlushParaphraseBuffer({ text: 'And so when', level: 2 }), '');
  // Complete sentence flushes once min words reached.
  assert.equal(shouldFlushParaphraseBuffer({ text: 'Amen.', level: 2 }), '');
  assert.equal(shouldFlushParaphraseBuffer({ text: 'God loves you very much.', level: 2 }), 'sentence');
  // Higher level waits for slightly more words before clause flush.
  const twelveWords = 'one two three four five six seven eight nine ten eleven twelve,';
  assert.equal(shouldFlushParaphraseBuffer({ text: twelveWords, level: 1 }), 'clause');
  assert.equal(shouldFlushParaphraseBuffer({ text: twelveWords, level: 3 }), '');
  // Pause or max-wait flushes even without punctuation.
  assert.equal(shouldFlushParaphraseBuffer({ text: 'short fragment', idleMs: 1400, level: 2 }), 'pause');
  assert.equal(shouldFlushParaphraseBuffer({ text: 'short fragment', ageMs: 4300, level: 2 }), 'max-wait');
  // Unspaced CJK characters flush cleanly by effective word count.
  assert.equal(shouldFlushParaphraseBuffer({ text: '神爱世人甚至将他的独生子赐给他们。', level: 2 }), 'sentence');
});

test('response parser and formatter remove wrapping quotes, strip leading echo, and keep clean spacing', () => {
  assert.equal(parseParaphraseResponse('{"text":"Clean sentence."}'), 'Clean sentence.');
  assert.equal(parseParaphraseResponse('```json\n{"text":"Fenced text."}\n```'), 'Fenced text.');
  assert.equal(parseParaphraseResponse('{"text":""}'), '');

  assert.equal(formatParaphrasedAddition('', '"Walk in peace."', 'walk in peace.'), 'Walk in peace.');
  assert.equal(
    formatParaphrasedAddition('Leave yesterday behind.', 'yesterday behind. Walk freely with God.', 'walk freely'),
    ' Walk freely with God.'
  );
  // Single short word is not stripped.
  assert.equal(formatParaphrasedAddition('We trust in God', 'God is faithful.', 'God is faithful.'), ' God is faithful.');
  // Unspaced script gets no artificial space.
  assert.equal(formatParaphrasedAddition('我们知道', '他是信实的。', '他是信实的。'), '他是信实的。');
  // Empty result emits nothing.
  assert.equal(formatParaphrasedAddition('Amen.', '', 'uh'), '');
});

test('paraphraser boots Off even if config file has enabled:true, and restores saved slider level and style', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'live-translate-paraphrase-'));
  try {
    writeFileSync(path.join(dir, 'paraphrase.json'), JSON.stringify({ enabled: true, level: 4, tone: 'general' }));
    const p = createParaphraser({ configDir: dir });
    await p.loaded;
    assert.deepEqual(p.snapshot().settings, { enabled: false, level: 4, tone: 'general' });
    p.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('paraphraser uses latest Flash-Lite, fails over across 404/503, preserves order, and falls back to raw on 500', async () => {
  const emitted = [];
  const urls = [];
  const bodies = [];
  let callIndex = 0;

  const fetchImpl = async (url, init) => {
    callIndex += 1;
    urls.push(url);
    bodies.push(JSON.parse(init.body));
    // Call 1: simulate 404 on alias -> fails over to gemini-3.5-flash-lite and remembers it.
    if (callIndex === 1) return fakeErrorResponse(404, 'model not found');
    if (callIndex === 2) return fakeGeminiResponse('God wants us to come with a clean heart.');
    // Call 3: simulate transient 503 on 3.5-flash-lite -> fails over to gemini-3.1-flash-lite!
    if (callIndex === 3) return fakeErrorResponse(503, 'service unavailable');
    if (callIndex === 4) return fakeGeminiResponse('We can walk freely with him.');
    // Call 5: simulate hard 500 -> falls back safely to raw chunk.
    return fakeErrorResponse(500, 'internal error');
  };

  const p = createParaphraser({
    emitLane: (lane, text, meta) => emitted.push({ lane, text, meta }),
    readApiKey: async () => 'test-key-12345678901234567890',
    fetchImpl,
    logger: { warn() {} }
  });

  // Off by default: pushLane returns false (zero API calls).
  assert.equal(p.pushLane('lang1', 'This should pass straight through.'), false);
  assert.equal(urls.length, 0);

  // Turn on at Level 3 with Romanian source context.
  p.applySettings({ enabled: true, level: 3, tone: 'church' });
  p.addSource('Dumnezeu vrea să venim cu inima curată.', 'ro');
  assert.equal(p.pushLane('lang1', 'And so God he wants that we come with clean heart.'), true);

  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].text, ' God wants us to come with a clean heart.');
  assert.equal(emitted[0].meta.paraphrased, true);
  assert.match(urls[0], /gemini-flash-lite-latest:generateContent/);
  assert.match(urls[1], /gemini-3\.5-flash-lite:generateContent/);
  assert.equal(bodies[1].generationConfig.thinkingConfig.thinkingLevel, 'minimal');
  // Previous pass-through text warmed already_shown!
  assert.match(bodies[1].contents[0].parts[0].text, /This should pass straight through\./);

  // Next chunk starts at remembered gemini-3.5-flash-lite, hits 503, fails over cleanly to gemini-3.1-flash-lite.
  p.pushLane('lang1', ' Because if we let go we walk freely with him.');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(urls[2], /gemini-3\.5-flash-lite:generateContent/);
  assert.match(urls[3], /gemini-3\.1-flash-lite:generateContent/);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].text, ' We can walk freely with him.');
  assert.equal(emitted[1].meta.paraphrased, true);

  // Hard 500 falls back to raw text without losing words.
  p.pushLane('lang1', ' Keep trusting in the promise every single day.');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].text, ' Keep trusting in the promise every single day.');
  assert.equal(emitted[2].meta.paraphrased, false);
  assert.equal(emitted[2].meta.fallback, true);
  assert.equal(p.summary().fallbacks, 1);

  // endSession resets enabled to false while keeping level 3.
  p.endSession();
  assert.deepEqual(p.snapshot().settings, { enabled: false, level: 3, tone: 'church' });
  p.dispose();
});

test('runaway-length anti-hallucination guard rejects oversized outputs and falls back to raw text', async () => {
  assert.equal(isParaphraseLengthSafe('God is good.', 'God is truly good.'), true);
  assert.equal(isParaphraseLengthSafe('God is good.', 'word '.repeat(60)), false);

  const emitted = [];
  const p = createParaphraser({
    emitLane: (lane, text, meta) => emitted.push({ lane, text, meta }),
    readApiKey: async () => 'test-key-12345678901234567890',
    fetchImpl: async () => fakeGeminiResponse('Fabricated sermon paragraph '.repeat(15)),
    logger: { warn() {} }
  });

  p.applySettings({ enabled: true, level: 4 });
  p.pushLane('lang1', 'And so we pray together in peace today.');
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].text, 'And so we pray together in peace today.');
  assert.equal(emitted[0].meta.paraphrased, false);
  assert.equal(emitted[0].meta.fallback, true);
  assert.equal(p.summary().fallbacks, 1);
  p.dispose();
});

test('auth and rate-limit errors trigger a short cooldown instead of hammering Gemini on every chunk', async () => {
  let clock = 10_000;
  let apiCalls = 0;
  const emitted = [];

  const p = createParaphraser({
    emitLane: (lane, text, meta) => emitted.push({ lane, text, meta }),
    readApiKey: async () => 'bad-key-12345678901234567890',
    now: () => clock,
    fetchImpl: async () => {
      apiCalls += 1;
      return fakeErrorResponse(401, 'API key not valid');
    },
    logger: { warn() {} }
  });

  p.applySettings({ enabled: true, level: 2 });
  p.pushLane('lang1', 'First sentence hits auth error right away.');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(apiCalls, 1);
  assert.equal(p.summary().state, 'error');

  // Within the 60s auth cooldown, chunks pass straight through raw with 0 API calls.
  clock += 5_000;
  p.pushLane('lang1', ' Second sentence bypasses API during cooldown.');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(apiCalls, 1);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].text, ' Second sentence bypasses API during cooldown.');

  // Changing settings clears cooldown so the operator can retry immediately.
  p.applySettings({ level: 3 });
  p.pushLane('lang1', ' Third sentence tries again after settings update.');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(apiCalls, 2);
  p.dispose();
});

test('Bible readings auto-protect exact wording without calling Gemini', async () => {
  const emitted = [];
  let apiCalls = 0;
  let reading = true;

  const p = createParaphraser({
    emitLane: (lane, text, meta) => emitted.push({ lane, text, meta }),
    readApiKey: async () => 'test-key-12345678901234567890',
    isReadingActive: () => reading,
    fetchImpl: async () => {
      apiCalls += 1;
      return fakeGeminiResponse('Rewritten after reading.');
    },
    logger: { warn() {} }
  });

  p.applySettings({ enabled: true, level: 4 });
  p.pushLane('lang1', 'For God so loved the world that he gave his only Son.');
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(apiCalls, 0);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].text, 'For God so loved the world that he gave his only Son.');
  assert.equal(emitted[0].meta.scripture, true);
  assert.equal(p.summary().state, 'scripture');

  // Once reading finishes, paraphrasing resumes normally.
  reading = false;
  p.pushLane('lang1', ' So brothers, you know, we must really take this to heart.');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(apiCalls, 1);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].text, ' Rewritten after reading.');
  assert.equal(emitted[1].meta.paraphrased, true);
  p.dispose();
});

test('toggling Off flushes any buffered fragment raw so zero words are lost', async () => {
  const emitted = [];
  const p = createParaphraser({
    emitLane: (lane, text, meta) => emitted.push({ lane, text, meta }),
    readApiKey: async () => 'test-key-12345678901234567890',
    fetchImpl: async () => fakeGeminiResponse('Unused'),
    logger: { warn() {} }
  });

  p.applySettings({ enabled: true, level: 2 });
  p.pushLane('lang1', 'Unfinished fragment');
  assert.equal(emitted.length, 0);

  p.applySettings({ enabled: false });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].text, 'Unfinished fragment');
  assert.equal(emitted[0].meta.paraphrased, false);
  p.dispose();
});

test('local relay stays pass-through when Off and broadcasts paraphrased text when turned On', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'live-translate-relay-para-'));
  const server = http.createServer();
  let apiCalls = 0;
  const relay = attachLocalRelay(server, null, {
    notesOptions: { configDir: dir, search: null },
    paraphraseOptions: {
      configDir: dir,
      readApiKey: async () => 'test-key-12345678901234567890',
      fetchImpl: async () => {
        apiCalls += 1;
        return fakeGeminiResponse('God wants us to walk in peace.');
      },
      logger: { warn() {} }
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', err => (err ? reject(err) : resolve()));
  });
  const url = `ws://127.0.0.1:${server.address().port}/local-subtitles-ws`;

  const connect = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('error', reject);
    ws.once('message', raw => resolve({ ws, hello: JSON.parse(raw.toString()) }));
  });

  const nextOfType = (ws, type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 2000);
    const onMsg = raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === type) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });

  const sockets = [];
  try {
    const { ws: viewer, hello } = await connect();
    const { ws: dashboard } = await connect();
    sockets.push(viewer, dashboard);

    assert.equal(hello.paraphrase.settings.enabled, false);
    assert.equal(hello.paraphrase.settings.level, 2);

    // Default Off: immediate pass-through, exact keys, zero Flash calls.
    const passThrough = nextOfType(viewer, 'append');
    dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'Amen.' }));
    assert.deepEqual(await passThrough, { type: 'append', lane: 'lang1', text: 'Amen.', seq: 1, full: 'Amen.' });
    assert.equal(apiCalls, 0);

    // Enable paraphrasing at Level 3.
    const stateReady = nextOfType(dashboard, 'paraphrase-state');
    dashboard.send(JSON.stringify({ type: 'paraphrase-settings', settings: { enabled: true, level: 3 } }));
    const updated = await stateReady;
    assert.equal(updated.state.settings.enabled, true);
    assert.equal(updated.state.settings.level, 3);

    // Send source + mumbled translation -> both viewer AND dashboard receive paraphrased line.
    const viewerAppend = nextOfType(viewer, 'append');
    const dashAppend = nextOfType(dashboard, 'append');
    dashboard.send(JSON.stringify({ type: 'source-append', text: 'Dumnezeu vrea să umblăm în pace.', language: 'ro' }));
    dashboard.send(JSON.stringify({
      type: 'append',
      lane: 'lang1',
      text: ' And so God he wants that we, you know, walk in peace today.'
    }));
    const [vMsg, dMsg] = await Promise.all([viewerAppend, dashAppend]);
    assert.equal(apiCalls, 1);
    assert.equal(vMsg.text, ' God wants us to walk in peace.');
    assert.equal(vMsg.paraphrased, true);
    assert.equal(dMsg.text, vMsg.text);
    assert.equal(vMsg.seq, 2);

    // Ending session resets paraphrasing to Off while preserving Level 3.
    const ended = nextOfType(dashboard, 'paraphrase-state');
    dashboard.send(JSON.stringify({ type: 'paraphrase-session-end' }));
    const endState = await ended;
    assert.equal(endState.state.settings.enabled, false);
    assert.equal(endState.state.settings.level, 3);
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const client of relay.wss.clients) client.terminate();
    await new Promise(resolve => relay.wss.close(() => resolve()));
    await new Promise(resolve => server.close(() => resolve()));
    setActiveRelay(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard markup and CSS wire the Off-by-default toggle, 4-stop slider, style buttons, and lane badges', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');

  assert.match(html, /id="paraphrase-panel"[^>]*data-enabled="off"/);
  assert.match(html, /id="paraphrase-toggle"/);
  assert.doesNotMatch(html, /id="paraphrase-toggle"[^>]*checked/);
  assert.match(html, /id="paraphrase-level-slider"[^>]*min="1"[^>]*max="4"/);
  for (const stop of [1, 2, 3, 4]) {
    assert.match(html, new RegExp(`class="paraphrase-stop[^"]*"[^>]*data-level="${stop}"`));
  }
  assert.match(html, /class="segmented-btn paraphrase-tone-btn[^"]*"[^>]*data-tone="church"/);
  assert.match(html, /class="segmented-btn paraphrase-tone-btn[^"]*"[^>]*data-tone="general"/);
  assert.match(html, /id="paraphrase-lane-badge-1"/);
  assert.match(html, /id="paraphrase-lane-badge-2"/);
  assert.match(html, /id="paraphrase-quick-btn"/);

  assert.match(css, /\.paraphrase-panel\[data-enabled="off"\]\s+\.paraphrase-controls/);
  assert.match(css, /\.paraphrase-slider/);
  assert.match(css, /\.paraphrase-stops/);
  assert.match(css, /\.paraphrase-quick-btn/);
});
