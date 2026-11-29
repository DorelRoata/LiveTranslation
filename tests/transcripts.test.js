import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  DEFAULT_TRANSCRIPT_SETTINGS,
  buildParagraphs,
  createTranscriptStore,
  formatTranscriptMarkdown,
  formatTranscriptText,
  isValidSessionId,
  joinLanePieces,
  normalizeTranscriptSettings,
  parseTranscriptJournal
} from '../server-transcripts.js';
import { attachLocalRelay, getActivityInfo, handleRuntimeApi, setActiveRelay } from '../server-support.js';
import { splitWords } from '../src/caption-stream.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lt-transcripts-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function onceOpen(socket) {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
}

function nextJson(socket) {
  return new Promise((resolve, reject) => {
    const onMessage = raw => {
      socket.off('error', onError);
      resolve(JSON.parse(raw.toString()));
    };
    const onError = error => {
      socket.off('message', onMessage);
      reject(error);
    };
    socket.once('message', onMessage);
    socket.once('error', onError);
  });
}

test('transcript settings default to off and session ID validation rejects invalid or traversal inputs', () => {
  assert.deepEqual(DEFAULT_TRANSCRIPT_SETTINGS, { enabled: false });
  assert.deepEqual(normalizeTranscriptSettings({}), { enabled: false });
  assert.deepEqual(normalizeTranscriptSettings({ enabled: true }), { enabled: true });
  assert.deepEqual(normalizeTranscriptSettings({ enabled: 'nope' }), { enabled: false });

  assert.equal(isValidSessionId('2026-11-29_10-30-00'), true);
  assert.equal(isValidSessionId('2026-11-29_10-30-00-2'), true);
  assert.equal(isValidSessionId('../config.json'), false);
  assert.equal(isValidSessionId('2026-11-29_10-30-00/../secret'), false);
  assert.equal(isValidSessionId('2026-11-29_10-30-00.md'), false);
  assert.equal(isValidSessionId(''), false);
  assert.equal(isValidSessionId(null), false);
});

test('paragraph grouping preserves every word from a real 15-minute sermon in order', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/sermon-2026-10-04-en.json', import.meta.url), 'utf8'));
  const baseMs = Date.UTC(2026, 9, 4, 10, 28, 0);
  const pieces = fixture.pieces.map(piece => ({ t: baseMs + piece.t, text: piece.text }));

  const joined = joinLanePieces(pieces);
  const paragraphs = buildParagraphs(pieces);
  assert.ok(paragraphs.length > 5, 'splits a 15-minute sermon into readable paragraphs');

  const expectedWords = splitWords(joined);
  const paragraphWords = splitWords(paragraphs.map(p => p.text).join(' '));
  assert.deepEqual(paragraphWords, expectedWords, 'every word in exact order is preserved across paragraphs');
});

test('saving is off by default, lazy creation avoids empty files, writes durable .jsonl + atomic .md when enabled, and recovers from truncated trailing lines', async () => {
  await withTempDir(async configDir => {
    let clock = new Date(2026, 10, 29, 10, 30, 0).getTime();
    const store = createTranscriptStore({
      configDir,
      now: () => clock,
      flushDelayMs: 20,
      markdownDelayMs: 40,
      logger: { warn() {} }
    });
    await store.loaded;

    const transcriptsDir = path.join(configDir, 'transcripts');
    assert.equal(store.snapshot().enabled, false, 'saving is off by default');
    assert.equal(store.addSource('Private remark before enabling.', 'ro'), false);
    assert.equal(store.addLane('lang1', 'Private remark before enabling.'), false);
    await store.flush();
    assert.equal(existsSync(transcriptsDir), false, 'nothing written to disk while saving is off');

    // Enable saving; still creates no files until real speech arrives.
    store.applySettings({ enabled: true });
    store.setLanguages({ targetLanguage1: 'en', targetLanguage2: 'ru' });
    await store.flush();
    assert.equal(existsSync(transcriptsDir), false, 'no folder or empty files created before speech arrives');

    store.addSource('Amin.', 'ro-RO');
    store.addLane('lang1', 'Amen.');
    clock += 1000;
    store.addSource(' Vă rog să deschideți la Ioan 3 cu 16.', 'ro');
    store.addLane('lang1', ' Please open to John 3:16.');
    store.addLane('lang2', ' Пожалуйста, откройте Иоанна 3:16.');

    store.updateNotes({
      notes: {
        title: { lang1: 'God So Loved the World', lang2: 'Так возлюбил Бог мир', src: 'Atât de mult a iubit Dumnezeu lumea' },
        summary: { lang1: 'A sermon on the grace of God in John 3:16.', lang2: 'Проповедь о благодати Божьей.' },
        points: [{ lang1: 'God gave His Son.', lang2: 'Бог отдал Своего Сына.' }],
        updatedAt: clock
      },
      verses: [{ key: '43.3.16.0', labels: { lang1: 'John 3:16', src: 'Ioan 3:16' }, origin: 'live' }]
    });

    await store.flush();
    const files = readdirSync(transcriptsDir).sort();
    assert.deepEqual(files, ['2026-11-29_10-30-00.jsonl', '2026-11-29_10-30-00.md'], 'no temp files left behind');

    const mdContent = readFileSync(path.join(transcriptsDir, '2026-11-29_10-30-00.md'), 'utf8');
    assert.match(mdContent, /^# God So Loved the World/);
    assert.match(mdContent, /## Message Notes/);
    assert.match(mdContent, /## Bible Verses Read/);
    assert.match(mdContent, /John 3:16 \/ Ioan 3:16/);
    assert.match(mdContent, /## Detected Speech \(Romanian\)/);
    assert.match(mdContent, /## Translation 1 \(English\)/);
    assert.match(mdContent, /## Translation 2 \(Russian\)/);
    assert.match(mdContent, /Please open to John 3:16\./);

    // Simulate a power cut leaving a truncated trailing line in the journal.
    const journalPath = path.join(transcriptsDir, '2026-11-29_10-30-00.jsonl');
    const rawJournal = readFileSync(journalPath, 'utf8');
    const recovered = parseTranscriptJournal(`${rawJournal}{"type":"piece","t":123,"lane":"lang1","text":"trun`, '2026-11-29_10-30-00');
    assert.equal(joinLanePieces(recovered.lanes.lang1), 'Amen. Please open to John 3:16.');
    assert.equal(joinLanePieces(recovered.lanes.source), 'Amin. Vă rog să deschideți la Ioan 3 cu 16.');
    assert.equal(recovered.verses.length, 1);
    assert.equal(recovered.notes.title.lang1, 'God So Loved the World');

    const plainText = formatTranscriptText(recovered);
    assert.match(plainText, /=== Translation 1 \(English\) ===/);
    assert.match(plainText, /Amen\. Please open to John 3:16\./);
    assert.equal(formatTranscriptMarkdown(recovered).includes('## Translation 1 (English)'), true);

    await store.dispose();
  });
});

test('sessions split after 30 minutes of silence, handle same-second new sessions, finalize when turned off, and persist enabled setting', async () => {
  await withTempDir(async configDir => {
    let clock = new Date(2026, 10, 29, 11, 0, 0).getTime();
    const store = createTranscriptStore({
      configDir,
      now: () => clock,
      flushDelayMs: 10,
      markdownDelayMs: 20,
      silenceSplitMs: 30 * 60_000,
      logger: { warn() {} }
    });
    await store.loaded;

    store.applySettings({ enabled: true });
    store.addLane('lang1', 'First service greeting.');
    await store.startNewSession();
    // Same second after explicit new session gets a -2 collision suffix.
    store.addLane('lang1', 'Second message right away.');
    // Jump 31 minutes ahead to trigger automatic silence rotation.
    clock += 31 * 60_000;
    store.addLane('lang1', 'Afternoon Bible study.');
    await store.flush();

    const listed = await store.listSessions();
    assert.equal(listed.sessions.length, 3);
    assert.deepEqual(listed.sessions.map(s => s.id), [
      '2026-11-29_11-31-00',
      '2026-11-29_11-00-00-2',
      '2026-11-29_11-00-00'
    ]);

    // Turning saving off finalizes the active session and stops further capture.
    store.applySettings({ enabled: false });
    assert.equal(store.snapshot().currentSession, null, 'active session finalized when saving turns off');
    assert.equal(store.addLane('lang1', 'Should not be saved.'), false);
    await store.flush();
    assert.equal((await store.listSessions()).sessions.every(s => !s.active), true);

    // Re-enable and verify persistence across restart.
    store.applySettings({ enabled: true });
    await store.dispose();

    const reloaded = createTranscriptStore({ configDir, now: () => clock, logger: { warn() {} } });
    await reloaded.loaded;
    assert.equal(reloaded.snapshot().enabled, true, 'enabled choice persists across restarts');
    const listedAfterReload = await reloaded.listSessions();
    assert.equal(listedAfterReload.sessions.length, 3);
    await reloaded.dispose();
  });
});

test('disk write failures fail open with a status warning instead of throwing', async () => {
  await withTempDir(async tempDir => {
    // Point transcriptsDir at a regular file so mkdir/write fails reliably.
    const blockingFile = path.join(tempDir, 'not-a-directory');
    writeFileSync(blockingFile, 'blocker');
    const warnings = [];
    const store = createTranscriptStore({
      configDir: '',
      transcriptsDir: path.join(blockingFile, 'transcripts'),
      flushDelayMs: 10,
      markdownDelayMs: 20,
      logger: { warn(msg) { warnings.push(msg); } }
    });
    await store.loaded;

    store.applySettings({ enabled: true });
    assert.equal(store.addLane('lang1', 'Caption text must still succeed.'), true);
    await store.flush();
    assert.ok(store.snapshot().lastError.length > 0, 'surfaces disk warning in snapshot');
    assert.ok(warnings.length > 0, 'logs a warning without crashing');
    await store.dispose();
  });
});

test('relay + HTTP API default to off, capture when enabled, preserve on clear/replace, enforce operator access, and support export/delete', async () => {
  await withTempDir(async configDir => {
    const server = http.createServer(async (req, res) => {
      if (await handleRuntimeApi(req, res)) return;
      res.writeHead(404).end('Not found');
    });
    const relay = attachLocalRelay(server, null, {
      notesOptions: {
        bible: {
          async labelFor() { return 'John 3:16'; },
          async lookupPassage() { return { label: 'John 3:16', version: 'KJV', verses: [{ n: 16, text: 'For God so loved the world.' }], truncated: false }; }
        },
        search: null,
        configDir: '',
        readApiKey: async () => '',
        logger: { warn() {} }
      },
      transcriptOptions: {
        configDir,
        flushDelayMs: 15,
        markdownDelayMs: 30,
        logger: { warn() {} }
      }
    });

    await new Promise((resolve, reject) => {
      server.listen(0, '127.0.0.1', error => (error ? reject(error) : resolve()));
    });
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/local-subtitles-ws`;
    const sockets = [];
    const connect = async () => {
      const ws = new WebSocket(wsUrl);
      ws.on('error', () => {});
      sockets.push(ws);
      const hello = nextJson(ws);
      await onceOpen(ws);
      return { ws, hello: await hello };
    };

    try {
      const { ws: viewer, hello: viewerHello } = await connect();
      const { ws: dashboard } = await connect();
      assert.equal(viewerHello.transcriptStorage.enabled, false, 'relay defaults to transcript saving off');

      const viewerMessages = [];
      viewer.on('message', raw => viewerMessages.push(JSON.parse(raw.toString())));

      const dashboardUpdates = [];
      dashboard.on('message', raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'transcript-storage') dashboardUpdates.push(msg.state);
      });
      dashboard.send(JSON.stringify({ type: 'transcript-subscribe', on: true }));
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.ok(dashboardUpdates.length >= 1, 'subscribed dashboard receives transcript-storage status');

      // Speech while saving is off is not stored.
      dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'Off-the-record sound check.' }));
      await new Promise(resolve => setTimeout(resolve, 40));
      await relay.transcripts.flush();
      assert.equal((await (await fetch(`${baseUrl}/api/transcripts`)).json()).sessions.length, 0);

      // Operator enables saving via WebSocket toggle.
      dashboard.send(JSON.stringify({ type: 'transcript-settings', settings: { enabled: true } }));
      await new Promise(resolve => setTimeout(resolve, 30));

      dashboard.send(JSON.stringify({ type: 'setup', targetLanguage1: 'en', targetLanguage2: 'none' }));
      dashboard.send(JSON.stringify({ type: 'source-append', text: 'Bună dimineața, frați și surori.', language: 'ro' }));
      dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'Good morning, brothers and sisters.' }));
      // Clear screens and replace snapshots must not erase or duplicate stored transcript.
      dashboard.send(JSON.stringify({ type: 'clear' }));
      dashboard.send(JSON.stringify({ type: 'replace', lang1: { text: 'Good morning, brothers and sisters.', seq: 1 } }));
      dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: ' Welcome to church.' }));

      await new Promise(resolve => setTimeout(resolve, 80));
      await relay.transcripts.flush();

      // Unsubscribed projector/viewer screens must never receive transcript-storage noise.
      assert.equal(viewerMessages.some(m => m.type === 'transcript-storage'), false);

      // List via HTTP API.
      const listRes = await fetch(`${baseUrl}/api/transcripts`);
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      assert.equal(listed.enabled, true);
      assert.equal(listed.directory, path.join(configDir, 'transcripts'));
      assert.equal(listed.sessions.length, 1);
      const id = listed.sessions[0].id;
      assert.equal(listed.sessions[0].active, true);

      // Activity info includes transcripts summary without leaking secrets.
      const activity = await getActivityInfo(relay);
      assert.equal(activity.transcripts.activeSessionId, id);
      assert.ok(activity.transcripts.words > 0);

      // Download Markdown, Plain Text, JSON, and JSONL.
      const mdRes = await fetch(`${baseUrl}/api/transcripts/${id}?format=md&download=1`);
      assert.equal(mdRes.status, 200);
      assert.equal(mdRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(mdRes.headers.get('cache-control'), 'no-store');
      assert.match(mdRes.headers.get('content-disposition'), new RegExp(`transcript-${id}\\.md`));
      const mdText = await mdRes.text();
      assert.match(mdText, /Good morning, brothers and sisters\. Welcome to church\./);
      assert.doesNotMatch(mdText, /Off-the-record sound check/);
      assert.equal(mdText.split('Good morning, brothers and sisters.').length - 1, 1, 'replace did not duplicate words');

      const txtRes = await fetch(`${baseUrl}/api/transcripts/${id}?format=txt`);
      assert.equal(txtRes.status, 200);
      assert.match(await txtRes.text(), /=== Detected Speech \(Romanian\) ===/);

      const jsonRes = await fetch(`${baseUrl}/api/transcripts/${id}?format=json`);
      assert.equal(jsonRes.status, 200);
      const parsedJson = await jsonRes.json();
      assert.equal(parsedJson.lanes.lang1.text, 'Good morning, brothers and sisters. Welcome to church.');
      assert.equal(parsedJson.lanes.source.text, 'Bună dimineața, frați și surori.');

      const jsonlRes = await fetch(`${baseUrl}/api/transcripts/${id}?format=jsonl`);
      assert.equal(jsonlRes.status, 200);
      assert.ok((await jsonlRes.text()).trim().split('\n').length >= 4);

      // Path traversal and unsupported format are rejected.
      assert.equal((await fetch(`${baseUrl}/api/transcripts/%2e%2e%2fconfig.json`)).status, 400);
      assert.equal((await fetch(`${baseUrl}/api/transcripts/${id}?format=exe`)).status, 400);

      // Any other computer (LAN laptop, external WAN, or missing IP) is blocked with 403 Forbidden.
      async function callApi(url, method, remoteAddress) {
        let status = 0;
        let body = '';
        const fakeReq = { url, method, socket: { remoteAddress } };
        const fakeRes = {
          statusCode: 0,
          setHeader() {},
          end(chunk = '') {
            status = this.statusCode;
            body = String(chunk);
          }
        };
        const handled = await handleRuntimeApi(fakeReq, fakeRes);
        return { handled, status, body };
      }

      for (const remoteIp of ['192.168.1.50', '10.0.0.12', '8.8.8.8', '']) {
        for (const [apiPath, method] of [
          ['/api/transcripts', 'GET'],
          [`/api/transcripts/${id}?format=md&download=1`, 'GET'],
          ['/api/transcripts/settings', 'POST'],
          ['/api/transcripts/new', 'POST'],
          [`/api/transcripts/${id}`, 'DELETE']
        ]) {
          const res = await callApi(apiPath, method, remoteIp);
          assert.equal(res.handled, true);
          assert.equal(res.status, 403, `${method} ${apiPath} from "${remoteIp}" must return 403`);
        }
      }

      // /api/activity hides transcript info from LAN clients while returning it locally.
      const lanActivity = await callApi('/api/activity', 'GET', '192.168.1.50');
      assert.equal(lanActivity.status, 200);
      assert.equal(JSON.parse(lanActivity.body).transcripts, null, 'LAN /api/activity omits transcript details');
      const localActivity = await callApi('/api/activity', 'GET', '127.0.0.1');
      assert.equal(localActivity.status, 200);
      assert.equal(JSON.parse(localActivity.body).transcripts.activeSessionId, id);

      // A non-local WebSocket client never receives transcriptStorage and cannot toggle saving.
      const remoteSent = [];
      const remoteHandlers = {};
      const fakeRemoteWs = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send(msg) { remoteSent.push(JSON.parse(msg)); },
        on(event, fn) { remoteHandlers[event] = fn; },
        terminate() {}
      };
      relay.wss.emit('connection', fakeRemoteWs, { socket: { remoteAddress: '192.168.1.50' } });
      assert.equal(remoteSent[0].type, 'sync');
      assert.equal('transcriptStorage' in remoteSent[0], false, 'remote WS sync omits transcriptStorage');
      remoteHandlers.message(Buffer.from(JSON.stringify({ type: 'transcript-subscribe', on: true })));
      remoteHandlers.message(Buffer.from(JSON.stringify({ type: 'transcript-settings', settings: { enabled: false } })));
      assert.equal(remoteSent.some(m => m.type === 'transcript-storage'), false, 'remote WS cannot subscribe to transcript status');
      assert.equal(relay.transcripts.snapshot().enabled, true, 'remote WS cannot toggle transcript saving');

      // New message rotates to a fresh session.
      dashboard.send(JSON.stringify({ type: 'notes-command', action: 'new-message' }));
      await new Promise(resolve => setTimeout(resolve, 60));
      dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'Second preacher starts here.' }));
      await new Promise(resolve => setTimeout(resolve, 60));
      await relay.transcripts.flush();

      const afterNew = await (await fetch(`${baseUrl}/api/transcripts`)).json();
      assert.equal(afterNew.sessions.length, 2);

      // Delete the first session via HTTP API.
      const delRes = await fetch(`${baseUrl}/api/transcripts/${id}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).deleted, true);
      assert.equal((await fetch(`${baseUrl}/api/transcripts/${id}`)).status, 404);

      // Settings toggle via HTTP API back to off.
      const settingsRes = await fetch(`${baseUrl}/api/transcripts/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false })
      });
      assert.equal(settingsRes.status, 200);
      assert.equal((await settingsRes.json()).state.enabled, false);
    } finally {
      for (const ws of sockets) ws.terminate();
      for (const client of relay.wss.clients) client.terminate();
      await new Promise(resolve => relay.wss.close(() => resolve()));
      await new Promise(resolve => server.close(() => resolve()));
      await relay.transcripts.dispose();
      setActiveRelay(null);
    }
  });
});

test('dashboard markup and main.js wire Saved Transcripts controls with saving off by default', () => {
  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const mainJs = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');

  for (const id of [
    'transcript-save-pill',
    'download-current-transcript-btn',
    'transcript-archive-panel',
    'transcript-autosave-toggle',
    'transcript-new-session-btn',
    'transcript-folder-path',
    'transcript-sessions-list',
    'transcript-preview-box'
  ]) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `index.html contains #${id}`);
  }
  assert.match(indexHtml, /<input type="checkbox" id="transcript-autosave-toggle"\s*\/>/, 'Save locally toggle is unchecked by default');
  assert.match(mainJs, /createTranscriptsPanel/);
  assert.match(mainJs, /transcript-storage/);
});

