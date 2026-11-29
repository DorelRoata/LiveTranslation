import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import {
  attachLocalRelay,
  buildGeminiUpstreamUrl,
  geminiProxyAllowed,
  getActivityInfo,
  getInstanceInfo,
  getReleaseUpdateStatus,
  isLocalClient,
  isNewerReleaseVersion,
  isObsAllowedPath,
  isOperatorClient,
  isPrivateLan,
  isTranslationSessionActive,
  normalizeVersionTag,
  publicApiKeyStatus,
  setActiveRelay,
  trimPreview
} from '../server-support.js';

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

// Runs `body` against a real relay on a random local port. `connect()` opens a
// screen/dashboard socket and resolves with it and the relay's first message.
async function withRelay(body, relayOptions = {}) {
  const server = http.createServer();
  const relay = attachLocalRelay(server, null, {
    transcriptOptions: { configDir: '' },
    ...relayOptions
  });
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve());
  });
  const url = `ws://127.0.0.1:${server.address().port}/local-subtitles-ws`;
  const sockets = [];
  const connect = async () => {
    const socket = new WebSocket(url);
    socket.on('error', () => {});
    sockets.push(socket);
    const hello = nextJson(socket);
    await onceOpen(socket);
    return { socket, hello: await hello };
  };
  try {
    await body({ connect });
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const client of relay.wss.clients) client.terminate();
    await new Promise(resolve => relay.wss.close(() => resolve()));
    await new Promise(resolve => server.close(() => resolve()));
    setActiveRelay(null);
  }
}

test('instance info reports version and commit without secrets', async () => {
  const info = await getInstanceInfo();
  const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
  assert.equal(info.application, 'live-translate');
  assert.equal(info.version, packageVersion);
  assert.match(info.commit, /^[0-9a-f]{7,40}$/);
  assert.equal(info.translationActive, false);
  assert.equal(isTranslationSessionActive(), false);
  assert.equal('apiKey' in info, false);
  assert.equal('geminiApiKey' in info, false);
});

test('API key status never includes the secret', () => {
  const configured = publicApiKeyStatus('A'.repeat(40));
  assert.deepEqual(configured, { configured: true });
  assert.equal('apiKey' in configured, false);

  const missing = publicApiKeyStatus('');
  assert.deepEqual(missing, { configured: false });
  assert.equal('apiKey' in missing, false);

  const warning = publicApiKeyStatus('', 'Enter the key again.');
  assert.equal(warning.configured, false);
  assert.equal(warning.warning, 'Enter the key again.');
  assert.equal('apiKey' in warning, false);
});

test('OBS overlay cannot traverse into the dashboard', () => {
  const distDir = path.resolve('/tmp/live-translate-dist');
  assert.equal(isObsAllowedPath('subtitles.html', distDir), true);
  assert.equal(isObsAllowedPath('assets/main.js', distDir), true);
  assert.equal(isObsAllowedPath('favicon.svg', distDir), true);
  assert.equal(isObsAllowedPath('index.html', distDir), false);
  assert.equal(isObsAllowedPath('assets/../index.html', distDir), false);
  assert.equal(isObsAllowedPath('../index.html', distDir), false);
  assert.equal(isObsAllowedPath('audio-sender.html', distDir), false);
});

test('the relay sends screens each piece with its sequence and the full recent text', async () => {
  await withRelay(async ({ connect }) => {
    const { socket: viewer, hello } = await connect();
    const { socket: dashboard } = await connect();
    assert.equal(hello.type, 'sync');
    assert.deepEqual(hello.state.lang1, { text: '', seq: 0 });

    dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'Amen.' }));
    assert.deepEqual(await nextJson(viewer), { type: 'append', lane: 'lang1', text: 'Amen.', seq: 1, full: 'Amen.' });

    dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: ' I would like to read' }));
    const second = await nextJson(viewer);
    assert.equal(second.seq, 2);
    assert.equal(second.full, 'Amen. I would like to read');

    // A dashboard tab still running the previous release sends 'update'.
    dashboard.send(JSON.stringify({ type: 'update', lane: 'lang1', text: ' the word of God.', isFinal: false }));
    const legacy = await nextJson(viewer);
    assert.equal(legacy.type, 'append');
    assert.equal(legacy.full, 'Amen. I would like to read the word of God.');

    // Bad lanes and oversized text are ignored, not stored.
    dashboard.send(JSON.stringify({ type: 'append', lane: 'targetLanguage1', text: 'x' }));
    dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'x'.repeat(5000) }));
    dashboard.send(JSON.stringify({ type: 'append', lane: 'lang2', text: 'Bună ziua' }));
    const next = await nextJson(viewer);
    assert.equal(next.lane, 'lang2');
    assert.equal(next.seq, 1);
  });
});

test('a screen that connects mid-sermon receives the recent text at once', async () => {
  await withRelay(async ({ connect }) => {
    const { socket: dashboard } = await connect();
    const { socket: watcher } = await connect();
    for (const text of ['Amen.', ' Please be seated.']) {
      dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text }));
      await nextJson(watcher);
    }
    const { hello } = await connect();
    assert.equal(hello.type, 'sync');
    assert.deepEqual(hello.state.lang1, { text: 'Amen. Please be seated.', seq: 2 });
  });
});

test('replace and clear reach every screen', async () => {
  await withRelay(async ({ connect }) => {
    const { socket: viewer } = await connect();
    const { socket: dashboard } = await connect();

    dashboard.send(JSON.stringify({
      type: 'replace',
      lang1: { text: 'Hello there friends', seq: 7 },
      lang2: { text: 'Bună ziua', seq: 2 }
    }));
    const snapshot = await nextJson(viewer);
    assert.equal(snapshot.type, 'sync');
    assert.deepEqual(snapshot.state.lang1, { text: 'Hello there friends', seq: 7 });
    assert.deepEqual(snapshot.state.lang2, { text: 'Bună ziua', seq: 2 });

    dashboard.send(JSON.stringify({ type: 'clear' }));
    assert.equal((await nextJson(viewer)).type, 'clear');
    const { hello } = await connect();
    assert.deepEqual(hello.state.lang1, { text: '', seq: 0 });
    assert.deepEqual(hello.state.lang2, { text: '', seq: 0 });
  });
});

test('an oversized message from one device does not stop the server', async () => {
  await withRelay(async ({ connect }) => {
    const { socket: viewer } = await connect();
    const { socket: attacker } = await connect();
    const closed = new Promise(resolve => attacker.once('close', code => resolve(code)));
    attacker.send('x'.repeat(3 * 1024 * 1024));
    assert.equal(await closed, 1009);

    // The relay is still serving the other screens.
    const { socket: dashboard } = await connect();
    const update = nextJson(viewer);
    dashboard.send(JSON.stringify({ type: 'append', lane: 'lang1', text: 'Still live.' }));
    assert.equal((await update).full, 'Still live.');
  });
});

test('a verse the preacher names reaches every screen, and a bad command only answers its sender', async () => {
  const bible = {
    async labelFor(ref) {
      return `Ephesians ${ref.chapter}:${ref.verseStart}`;
    },
    async lookupPassage(ref) {
      return { label: `Ephesians ${ref.chapter}:${ref.verseStart}`, version: 'KJV', verses: [{ n: 16, text: 'And that he might reconcile both unto God.' }], truncated: false };
    }
  };
  const notesOptions = { bible, search: null, configDir: '', readApiKey: async () => '', logger: { warn() {} } };
  await withRelay(async ({ connect }) => {
    const { socket: viewer, hello } = await connect();
    assert.equal(hello.messageNotes.settings.verses, true);
    assert.equal(hello.messageNotes.verse, null);
    const { socket: dashboard } = await connect();

    const pending = nextJson(viewer);
    dashboard.send(JSON.stringify({ type: 'source-append', text: ' Și dacă ne vom uita la Efeseni 2 cu 16. Spune' }));
    let update = await pending;
    while (!update.state?.verse) update = await nextJson(viewer);
    assert.equal(update.type, 'message-notes');
    assert.equal(update.state.verse.lanes.lang1.label, 'Ephesians 2:16');
    assert.equal(update.state.verse.lanes.lang1.verses[0].text, 'And that he might reconcile both unto God.');

    const reply = new Promise(resolve => {
      const onMessage = raw => {
        const data = JSON.parse(raw.toString());
        if (data.type === 'message-notes') return;
        dashboard.off('message', onMessage);
        resolve(data);
      };
      dashboard.on('message', onMessage);
    });
    dashboard.send(JSON.stringify({ type: 'notes-command', action: 'show-verse', reference: 'not a verse' }));
    const error = await reply;
    assert.equal(error.type, 'notes-error');
    assert.match(error.error, /not a Bible reference/);

    // A screen that joins now gets the verse with its first message.
    const { hello: late } = await connect();
    assert.equal(late.messageNotes.verse.key, '49.2.16.0');
  }, { notesOptions });
});

test("the preacher's own words reach only the screens showing them", async () => {
  const notesOptions = { bible: { async labelFor() { return ''; }, async lookupPassage() { return { label: '', version: '', verses: [], truncated: false }; } }, search: null, configDir: '', readApiKey: async () => '', logger: { warn() {} } };
  await withRelay(async ({ connect }) => {
    const { socket: phone } = await connect();
    const { socket: projector } = await connect();
    const { socket: dashboard } = await connect();
    const received = { phone: [], projector: [] };
    phone.on('message', raw => received.phone.push(JSON.parse(raw.toString())));
    projector.on('message', raw => received.projector.push(JSON.parse(raw.toString())));

    phone.send(JSON.stringify({ type: 'source-subscribe', on: true }));
    await new Promise(resolve => setTimeout(resolve, 50));
    dashboard.send(JSON.stringify({ type: 'source-append', text: 'Amin.', language: 'ro' }));
    dashboard.send(JSON.stringify({ type: 'source-append', text: ' Vă rog să luați loc.', language: 'ro' }));
    await new Promise(resolve => setTimeout(resolve, 100));

    const sources = received.phone.filter(message => message.type === 'source');
    assert.deepEqual(sources.map(message => message.seq), [0, 1, 2]);
    assert.equal(sources[2].full, 'Amin. Vă rog să luați loc.');
    assert.equal(received.projector.some(message => message.type === 'source'), false);
  }, { notesOptions });
});

test('Gemini proxy allows this computer and private LAN clients, and hides the key from the dashboard URL', () => {
  const url = buildGeminiUpstreamUrl('secret-key');
  assert.match(url, /^wss:\/\/generativelanguage\.googleapis\.com\//);
  assert.match(url, /v1beta/);
  assert.equal(url.includes('v1alpha'), false);
  assert.match(url, /key=secret-key/);

  assert.equal(isLocalClient('127.0.0.1'), true);
  assert.equal(isLocalClient('::1'), true);
  assert.equal(isLocalClient('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateLan('192.168.1.50'), true);
  assert.equal(isPrivateLan('10.0.0.12'), true);
  assert.equal(isPrivateLan('172.16.0.8'), true);
  assert.equal(isPrivateLan('::ffff:192.168.0.20'), true);
  assert.equal(isPrivateLan('169.254.1.1'), true);
  assert.equal(isPrivateLan('172.15.0.1'), false);
  assert.equal(isPrivateLan('8.8.8.8'), false);
  assert.equal(isOperatorClient('127.0.0.1'), true);
  assert.equal(isOperatorClient('192.168.1.50'), true);
  assert.equal(isOperatorClient('8.8.8.8'), false);
  assert.equal(geminiProxyAllowed('127.0.0.1', 'secret-key').ok, true);
  assert.equal(geminiProxyAllowed('::1', 'secret-key').ok, true);
  assert.equal(geminiProxyAllowed('192.168.1.50', 'secret-key').ok, true);
  assert.equal(geminiProxyAllowed('10.8.0.2', 'secret-key').ok, true);
  assert.equal(geminiProxyAllowed('8.8.8.8', 'secret-key').ok, false);
  assert.equal(geminiProxyAllowed('127.0.0.1', '').ok, false);
});

test('trimPreview preserves short text and keeps the last 240 characters of long text', () => {
  assert.equal(trimPreview(''), '');
  assert.equal(trimPreview(null), '');
  assert.equal(trimPreview('Live sermon captions'), 'Live sermon captions');
  const longText = 'x'.repeat(300);
  const trimmed = trimPreview(longText);
  assert.equal(trimmed.length, 240);
  assert.equal(trimmed, 'x'.repeat(240));

  const textWithMarker = 'OLD_PREFIX_' + 'y'.repeat(230) + '_NEW_SUFFIX';
  const trimmedMarker = trimPreview(textWithMarker);
  assert.equal(trimmedMarker.length, 240);
  assert.equal(trimmedMarker.endsWith('_NEW_SUFFIX'), true);
  assert.equal(trimmedMarker.includes('OLD_PREFIX_'), false);
});

test('getActivityInfo returns zeros and empty previews without listening on a port', async () => {
  const info = await getActivityInfo(null);
  assert.equal(info.application, 'live-translate');
  assert.match(info.version, /^\d+\.\d+\.\d+/);
  assert.equal(typeof info.commit, 'string');
  assert.equal(info.commit.length <= 7, true);
  assert.equal(info.translationActive, false);
  assert.equal(typeof info.geminiConnections, 'number');
  assert.equal(typeof info.apiKeyConfigured, 'boolean');
  assert.deepEqual(info.relay, { clients: 0, audioSenders: 0, audioStreaming: false });
  assert.deepEqual(info.previews, { lang1: '', lang2: '' });
  assert.equal(info.setup.subtitlePacing, 'smooth');
  assert.equal(info.setup.obsLanguage, 'both');
  assert.equal('apiKey' in info, false);
  assert.equal('geminiApiKey' in info, false);

  const dummyServer = http.createServer();
  const relay = attachLocalRelay(dummyServer);
  try {
    const snapshot = relay.getSnapshot();
    assert.deepEqual(snapshot.relay, { clients: 0, audioSenders: 0, audioStreaming: false });
    assert.deepEqual(snapshot.previews, { lang1: '', lang2: '' });
    assert.equal(snapshot.setup.subtitlePacing, 'smooth');
  } finally {
    relay.wss.close();
    dummyServer.close();
    setActiveRelay(null);
  }
});

test('release update check compares semantic versions and works without a Git worktree', async () => {
  assert.equal(normalizeVersionTag('v1.5.2'), '1.5.2');
  assert.equal(isNewerReleaseVersion('1.5.1', 'v1.5.2'), true);
  assert.equal(isNewerReleaseVersion('1.5.1', 'v1.5.1'), false);
  assert.equal(isNewerReleaseVersion('1.6.0', 'v1.5.9'), false);
  assert.equal(isNewerReleaseVersion('1.5.1', 'v2.0.0'), true);

  const newerStatus = await getReleaseUpdateStatus({
    currentVersion: '1.5.1',
    releaseInfo: { version: '1.5.1', commit: '1111111' },
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async json() {
          return { tag_name: 'v1.6.0', target_commitish: '2222222abcdef' };
        }
      };
    }
  });
  assert.equal(newerStatus.mode, 'release');
  assert.equal(newerStatus.supportedBranch, true);
  assert.equal(newerStatus.updateAvailable, true);
  assert.equal(newerStatus.remoteCommit, 'v1.6.0');

  const currentStatus = await getReleaseUpdateStatus({
    currentVersion: '1.5.1',
    releaseInfo: { version: '1.5.1', commit: '1111111' },
    async fetchImpl() {
      return {
        ok: true,
        status: 200,
        async json() {
          return { tag_name: 'v1.5.1', target_commitish: '1111111' };
        }
      };
    }
  });
  assert.equal(currentStatus.updateAvailable, false);
});

test('projector display updates broadcast S-2XL text size, Arial font, full-screen, and pause-fade live and sync to late screens', async () => {
  await withRelay(async ({ connect }) => {
    const { socket: viewer } = await connect();
    const { socket: dashboard } = await connect();

    dashboard.send(JSON.stringify({
      type: 'projector-display',
      subtitleLineCount: 4,
      subtitleTextSize: '2xl',
      subtitleFont: 'arial',
      subtitleFullScreen: true,
      subtitlePauseFade: 'normal'
    }));
    const broadcast = await nextJson(viewer);
    assert.deepEqual(broadcast, {
      type: 'projector-display',
      subtitleLineCount: 4,
      subtitleTextSize: '2xl',
      subtitleFont: 'arial',
      subtitleFullScreen: true,
      subtitlePauseFade: 'normal'
    });

    // Legacy payloads omitting new fields preserve existing values cleanly.
    dashboard.send(JSON.stringify({
      type: 'projector-display',
      subtitleLineCount: 3,
      subtitleTextSize: 'lg',
      subtitleFont: 'arial'
    }));
    const legacyBroadcast = await nextJson(viewer);
    assert.deepEqual(legacyBroadcast, {
      type: 'projector-display',
      subtitleLineCount: 3,
      subtitleTextSize: 'lg',
      subtitleFont: 'arial',
      subtitleFullScreen: true,
      subtitlePauseFade: 'normal'
    });

    const { hello } = await connect();
    assert.equal(hello.state.subtitleLineCount, 3);
    assert.equal(hello.state.subtitleTextSize, 'lg');
    assert.equal(hello.state.subtitleFont, 'arial');
    assert.equal(hello.state.subtitleFullScreen, true);
    assert.equal(hello.state.subtitlePauseFade, 'normal');
  });
});


