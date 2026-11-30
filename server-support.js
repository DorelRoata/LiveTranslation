import { execFile } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';
import { appendLaneText, applyRelaySnapshot, emptyLaneState, laneDisplayText, pieceToAppend } from './src/caption-stream.js';
import {
  buildSystemSetup,
  normalizeSubtitleFont,
  normalizeSubtitleFullScreen,
  normalizeSubtitleLineCount,
  normalizeSubtitlePauseFade,
  normalizeSubtitleTextSize
} from './src/system-setup.js';
import { createMessageNotes } from './server-message-notes.js';
import { createTranscriptStore, isValidSessionId } from './server-transcripts.js';
import { createParaphraser } from './server-paraphrase.js';

const packageVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version;
const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const GEMINI_LIVE_WS_PATH = '/gemini-live-ws';
let geminiProxyClientCount = 0;
let activeRelay = null;
// Audio frames the host could not pass to Google because that connection was
// backed up. Shown in Copy Status and /api/activity; never dropped silently.
let audioDroppedByHost = 0;
let lastDropWarningAt = 0;

function noteDroppedAudio(reason) {
  audioDroppedByHost += 1;
  const now = Date.now();
  if (now - lastDropWarningAt > 10_000) {
    lastDropWarningAt = now;
    console.warn(`Gemini proxy dropped live audio (${reason}); ${audioDroppedByHost} frame(s) so far this run.`);
  }
}

export function getAudioDroppedByHost() {
  return audioDroppedByHost;
}
const GEMINI_UPSTREAM_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const execFileAsync = promisify(execFile);

export function trimPreview(text, maxLength = 240) {
  if (typeof text !== 'string') return '';
  return text.length > maxLength ? text.slice(-maxLength) : text;
}

const GITHUB_REPO = process.env.LIVE_TRANSLATE_GITHUB_REPO || 'DorelRoata/LiveTranslation';

async function runGit(args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=5'
    }
  });
  return stdout.trim();
}

export function normalizeVersionTag(version = '') {
  return String(version).trim().replace(/^v/i, '');
}

export function isNewerReleaseVersion(currentVersion = '', remoteVersion = '') {
  const cleanCurrent = normalizeVersionTag(currentVersion);
  const cleanRemote = normalizeVersionTag(remoteVersion);
  if (!cleanRemote || cleanCurrent === cleanRemote) return false;

  const currentParts = cleanCurrent.split('-')[0].split('.').map(part => Number.parseInt(part, 10));
  const remoteParts = cleanRemote.split('-')[0].split('.').map(part => Number.parseInt(part, 10));
  if (currentParts.every(Number.isFinite) && remoteParts.every(Number.isFinite)) {
    const length = Math.max(currentParts.length, remoteParts.length);
    for (let i = 0; i < length; i++) {
      const curr = currentParts[i] || 0;
      const rem = remoteParts[i] || 0;
      if (rem > curr) return true;
      if (rem < curr) return false;
    }
    return false;
  }
  return cleanCurrent !== cleanRemote;
}

async function readReleaseInfo(rootDir = process.cwd()) {
  try {
    const raw = await fs.readFile(path.join(rootDir, 'release-info.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function getReleaseUpdateStatus({
  fetchImpl = fetch,
  currentVersion = packageVersion,
  releaseInfo = null,
  repo = GITHUB_REPO
} = {}) {
  const info = releaseInfo || await readReleaseInfo();
  const localVersion = info?.version || currentVersion;
  const localCommit = typeof info?.commit === 'string' ? info.commit.slice(0, 7) : '';
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `LiveTranslate/${localVersion}`
  };

  const releaseRes = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers,
    signal: AbortSignal.timeout(10_000)
  });

  if (releaseRes.ok) {
    const release = await releaseRes.json();
    const remoteTag = String(release.tag_name || release.name || '').trim();
    const remoteCommitMatch = typeof release.target_commitish === 'string' && /^[0-9a-f]{7,40}$/i.test(release.target_commitish)
      ? release.target_commitish.slice(0, 7)
      : '';
    const versionNewer = isNewerReleaseVersion(localVersion, remoteTag);
    const commitDiffers = Boolean(localCommit && remoteCommitMatch && localCommit !== remoteCommitMatch);
    const updateAvailable = versionNewer || (!isNewerReleaseVersion(remoteTag, localVersion) && commitDiffers);

    return {
      mode: 'release',
      branch: 'release',
      supportedBranch: true,
      currentCommit: localCommit ? `v${normalizeVersionTag(localVersion)} (${localCommit})` : `v${normalizeVersionTag(localVersion)}`,
      remoteCommit: remoteTag || (remoteCommitMatch ? `v${normalizeVersionTag(localVersion)} (${remoteCommitMatch})` : `v${normalizeVersionTag(localVersion)}`),
      dirty: false,
      updateAvailable,
      diverged: false
    };
  }

  if (releaseRes.status !== 404) {
    throw new Error(`GitHub release check returned status ${releaseRes.status}.`);
  }

  for (const branch of ['release', 'main']) {
    const pkgRes = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${branch}/package.json`, {
      headers: { 'User-Agent': `LiveTranslate/${localVersion}` },
      signal: AbortSignal.timeout(10_000)
    });
    if (pkgRes.ok) {
      const remotePkg = await pkgRes.json();
      const remoteVersion = String(remotePkg.version || '').trim();
      return {
        mode: 'release',
        branch,
        supportedBranch: true,
        currentCommit: `v${normalizeVersionTag(localVersion)}`,
        remoteCommit: remoteVersion ? `v${normalizeVersionTag(remoteVersion)}` : `v${normalizeVersionTag(localVersion)}`,
        dirty: false,
        updateAvailable: isNewerReleaseVersion(localVersion, remoteVersion),
        diverged: false
      };
    }
  }

  throw new Error('Could not reach GitHub Releases.');
}

async function getUpdateStatus() {
  let insideWorktree = 'false';
  try {
    insideWorktree = await runGit(['rev-parse', '--is-inside-work-tree']);
  } catch {
    insideWorktree = 'false';
  }
  if (insideWorktree !== 'true') {
    return getReleaseUpdateStatus();
  }

  let branch = 'detached';
  try {
    branch = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  } catch (error) {
    branch = 'detached';
  }

  const supportedBranch = branch === 'main' || branch === 'release';
  const targetBranch = branch === 'release' ? 'release' : 'main';
  await runGit(['fetch', '--quiet', 'origin', targetBranch]);
  const [currentCommit, remoteCommit, worktreeStatus] = await Promise.all([
    runGit(['rev-parse', 'HEAD']),
    runGit(['rev-parse', `origin/${targetBranch}`]),
    runGit(['status', '--porcelain'])
  ]);

  let canFastForward = false;
  if (supportedBranch && currentCommit !== remoteCommit) {
    try {
      await runGit(['merge-base', '--is-ancestor', 'HEAD', `origin/${targetBranch}`]);
      canFastForward = true;
    } catch (error) {
      canFastForward = false;
    }
  }

  return {
    mode: 'git',
    branch,
    supportedBranch,
    currentCommit: currentCommit.slice(0, 7),
    remoteCommit: remoteCommit.slice(0, 7),
    dirty: Boolean(worktreeStatus),
    updateAvailable: supportedBranch && currentCommit !== remoteCommit && canFastForward,
    diverged: supportedBranch && currentCommit !== remoteCommit && !canFastForward
  };
}

export function getNetworkIP() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const iface of addresses ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;

      const virtualAdapter = /docker|bridge|veth|vmnet|virtualbox|utun|tailscale|vethernet|wsl/i.test(name);
      const physicalAdapter = /^(en\d+|eth\d+|wlan\d+)$|wi-?fi|ethernet/i.test(name);
      let score = 0;
      if (iface.address.startsWith('192.168.')) score += 100;
      else if (iface.address.startsWith('10.')) score += 60;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(iface.address)) score += 30;
      if (physicalAdapter) score += 40;
      if (virtualAdapter) score -= 100;
      candidates.push({ address: iface.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || 'localhost';
}

export function getConfigDir() {
  if (process.env.LIVE_TRANSLATION_CONFIG_DIR) {
    return path.resolve(process.env.LIVE_TRANSLATION_CONFIG_DIR);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'LiveTranslation');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LiveTranslation');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'LiveTranslation');
}

export function isLoopback(address = '') {
  return address === '::1' || address === '127.0.0.1' || address.startsWith('127.') || address === '::ffff:127.0.0.1';
}

export function normalizeIp(address = '') {
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}

export function isLocalClient(address = '') {
  if (isLoopback(address)) return true;
  const ip = normalizeIp(address);
  if (!ip || isLoopback(ip)) return true;
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const iface of addresses ?? []) {
      if (iface.address === ip) return true;
    }
  }
  return false;
}

export function isPrivateLan(address = '') {
  const ip = normalizeIp(address);
  if (!ip) return false;
  if (ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('169.254.')) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

export function isOperatorClient(address = '') {
  return isLocalClient(address) || isPrivateLan(address);
}


export function publicApiKeyStatus(apiKey, warning) {
  const body = { configured: Boolean(apiKey) };
  if (warning) body.warning = warning;
  return body;
}

export function isObsAllowedPath(requestedPath, distDir) {
  const filePath = path.resolve(distDir, requestedPath);
  if (filePath !== distDir && !filePath.startsWith(`${distDir}${path.sep}`)) return false;
  const relative = path.relative(distDir, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const normalized = relative.split(path.sep).join('/');
  return normalized === 'subtitles.html' ||
    normalized === 'favicon.svg' ||
    normalized === 'icons.svg' ||
    normalized.startsWith('assets/');
}

export function buildGeminiUpstreamUrl(apiKey) {
  return `${GEMINI_UPSTREAM_URL}?key=${encodeURIComponent(apiKey)}`;
}

export function geminiProxyAllowed(remoteAddress, apiKey) {
  if (!isOperatorClient(remoteAddress)) {
    return { ok: false, reason: 'Gemini translation is only available on this computer or another device on the same local network.' };
  }
  if (!apiKey) {
    return { ok: false, reason: 'API key is not configured.' };
  }
  return { ok: true };
}

function sendJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readRequestJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      throw new Error('Request is too large.');
    }
  }
  return body ? JSON.parse(body) : {};
}

async function readStoredApiKey() {
  const environmentKey = process.env.GEMINI_API_KEY?.trim();
  if (environmentKey) return environmentKey;

  try {
    const contents = await fs.readFile(path.join(getConfigDir(), 'config.json'), 'utf8');
    const config = JSON.parse(contents);
    return typeof config.geminiApiKey === 'string' ? config.geminiApiKey.trim() : '';
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function storeApiKey(apiKey) {
  const configDir = getConfigDir();
  const configPath = path.join(configDir, 'config.json');
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(configPath, `${JSON.stringify({ geminiApiKey: apiKey }, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(configPath, 0o600).catch(() => {});
  process.env.GEMINI_API_KEY = apiKey;
}

export function isTranslationSessionActive() {
  return geminiProxyClientCount > 0;
}

export async function getInstanceInfo() {
  let commit = '';
  try {
    commit = await runGit(['rev-parse', 'HEAD']);
  } catch (error) {
    const releaseInfo = await readReleaseInfo();
    commit = typeof releaseInfo?.commit === 'string' ? releaseInfo.commit : '';
  }
  return {
    application: 'live-translate',
    repositoryPath: await fs.realpath(process.cwd()).catch(() => path.resolve(process.cwd())),
    version: packageVersion,
    commit,
    translationActive: isTranslationSessionActive()
  };
}

function isStrictLocalAddress(address = '') {
  return Boolean(address) && isLocalClient(address);
}

export async function getActivityInfo(relay = activeRelay, { includeLocalTranscripts = true } = {}) {
  const instance = await getInstanceInfo();
  let apiKey = '';
  try {
    apiKey = await readStoredApiKey();
  } catch {
    apiKey = '';
  }
  const obsPortRaw = Number.parseInt(process.env.LIVE_TRANSLATE_OBS_PORT || '', 10);
  const obsPort = Number.isInteger(obsPortRaw) && obsPortRaw > 0 ? obsPortRaw : null;
  const dashboardPort = Number.parseInt(process.env.PORT || '5173', 10);

  const snapshot = relay?.getSnapshot?.();

  return {
    application: 'live-translate',
    version: instance.version,
    commit: (instance.commit || '').slice(0, 7),
    translationActive: Boolean(instance.translationActive),
    geminiConnections: geminiProxyClientCount,
    audioDroppedByHost,
    apiKeyConfigured: Boolean(apiKey),
    network: {
      ip: getNetworkIP(),
      dashboardPort,
      obsPort
    },
    relay: snapshot?.relay || {
      clients: 0,
      audioSenders: 0,
      audioStreaming: false
    },
    setup: snapshot?.setup || buildSystemSetup(),
    previews: snapshot?.previews || {
      lang1: '',
      lang2: ''
    },
    messageNotes: snapshot?.messageNotes || null,
    transcripts: includeLocalTranscripts ? (snapshot?.transcripts || null) : null,
    paraphrase: snapshot?.paraphrase || null
  };
}

async function handleTranscriptsApi(req, res, url) {
  if (!isStrictLocalAddress(req.socket?.remoteAddress)) {
    sendJson(res, 403, { error: 'Saved transcripts are only available on the computer running Live Translate.' });
    return true;
  }

  const store = activeRelay?.transcripts;
  if (!store) {
    sendJson(res, 503, { error: 'Transcript storage is not ready yet.' });
    return true;
  }

  if (url.pathname === '/api/transcripts') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return true;
    }
    try {
      sendJson(res, 200, await store.listSessions());
    } catch (error) {
      console.error('Unable to list saved transcripts:', error.message);
      sendJson(res, 500, { error: 'Unable to list saved transcripts.' });
    }
    return true;
  }

  if (url.pathname === '/api/transcripts/new') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return true;
    }
    try {
      await store.startNewSession();
      sendJson(res, 200, { ok: true, state: store.snapshot() });
    } catch (error) {
      console.error('Unable to start a new transcript session:', error.message);
      sendJson(res, 500, { error: 'Unable to start a new transcript session.' });
    }
    return true;
  }

  if (url.pathname === '/api/transcripts/settings') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return true;
    }
    try {
      const body = await readRequestJson(req);
      if (typeof body.enabled !== 'boolean') {
        sendJson(res, 400, { error: 'Provide a boolean "enabled" setting.' });
        return true;
      }
      store.applySettings({ enabled: body.enabled });
      sendJson(res, 200, { ok: true, state: store.snapshot() });
    } catch (error) {
      sendJson(res, 400, { error: error.message || 'Unable to update transcript settings.' });
    }
    return true;
  }

  const rawId = url.pathname.slice('/api/transcripts/'.length);
  let sessionId = '';
  try {
    sessionId = decodeURIComponent(rawId);
  } catch {
    sendJson(res, 400, { error: 'Invalid transcript session ID.' });
    return true;
  }

  if (!isValidSessionId(sessionId)) {
    sendJson(res, 400, { error: 'Invalid transcript session ID.' });
    return true;
  }

  if (req.method === 'GET') {
    try {
      const format = url.searchParams.get('format') || 'json';
      const result = await store.getSession(sessionId, format);
      if (result.error) {
        sendJson(res, result.status || 400, { error: result.error });
        return true;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (url.searchParams.get('download') === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="transcript-${sessionId}.${result.ext}"`);
      }
      res.end(result.body);
    } catch (error) {
      console.error(`Unable to read transcript ${sessionId}:`, error.message);
      sendJson(res, 500, { error: 'Unable to read transcript.' });
    }
    return true;
  }

  if (req.method === 'DELETE') {
    try {
      const result = await store.deleteSession(sessionId);
      if (result.error) {
        sendJson(res, result.status || 400, { error: result.error });
        return true;
      }
      sendJson(res, 200, result);
    } catch (error) {
      console.error(`Unable to delete transcript ${sessionId}:`, error.message);
      sendJson(res, 500, { error: 'Unable to delete transcript.' });
    }
    return true;
  }

  sendJson(res, 405, { error: 'Method not allowed.' });
  return true;
}

export async function handleRuntimeApi(req, res) {
  const url = new URL(req.url, 'https://localhost');

  if (url.pathname === '/api/activity' && req.method === 'GET') {
    if (!isOperatorClient(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'Activity details are only available on this computer or the local network.' });
      return true;
    }
    sendJson(res, 200, await getActivityInfo(activeRelay, {
      includeLocalTranscripts: isStrictLocalAddress(req.socket?.remoteAddress)
    }));
    return true;
  }

  if (url.pathname === '/api/network-ip' && req.method === 'GET') {
    const obsPort = Number.parseInt(process.env.LIVE_TRANSLATE_OBS_PORT || '', 10);
    sendJson(res, 200, {
      ip: getNetworkIP(),
      obsPort: Number.isInteger(obsPort) && obsPort > 0 ? obsPort : null
    });
    return true;
  }

  if (url.pathname === '/api/instance' && req.method === 'GET') {
    if (!isOperatorClient(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'Instance details are only available on this computer or the local network.' });
      return true;
    }
    sendJson(res, 200, await getInstanceInfo());
    return true;
  }

  if (url.pathname === '/api/shutdown' && req.method === 'POST') {
    if (!isLocalClient(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'The server can only be stopped from this computer.' });
      return true;
    }
    await activeRelay?.transcripts?.flush?.().catch(() => {});
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 50);
    return true;
  }

  if (url.pathname === '/api/update/status') {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'Update checks are only available on this computer.' });
      return true;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return true;
    }
    try {
      sendJson(res, 200, await getUpdateStatus());
    } catch (error) {
      console.error('Unable to check for Live Translate updates:', error.message);
      sendJson(res, 503, { error: 'Could not reach the Git repository. Try again when the network is available.' });
    }
    return true;
  }

  if (url.pathname === '/api/transcripts' || url.pathname.startsWith('/api/transcripts/')) {
    return handleTranscriptsApi(req, res, url);
  }

  if (url.pathname !== '/api/config/api-key') return false;

  if (req.method === 'GET') {
    if (!isOperatorClient(req.socket.remoteAddress)) {
      sendJson(res, 403, { error: 'API key status is only available on this computer or the local network.' });
      return true;
    }
    try {
      const apiKey = await readStoredApiKey();
      sendJson(res, 200, publicApiKeyStatus(apiKey));
    } catch (error) {
      console.error('Unable to read LiveTranslation configuration:', error.message);
      sendJson(res, 200, publicApiKeyStatus('', 'The saved API key settings could not be read. Enter the key again to replace them.'));
    }
    return true;
  }

  if (!isLocalClient(req.socket.remoteAddress)) {
    sendJson(res, 403, { error: 'API key can only be saved on the host computer. Open https://localhost:5173/ on the Mac.' });
    return true;
  }

  if (req.method === 'POST') {
    try {
      const body = await readRequestJson(req);
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (apiKey.length < 20 || apiKey.length > 500) {
        sendJson(res, 400, { error: 'Enter a valid Gemini API key.' });
        return true;
      }
      await storeApiKey(apiKey);
      sendJson(res, 200, { configured: true });
    } catch (error) {
      console.error('Unable to save LiveTranslation configuration:', error.message);
      sendJson(res, 400, { error: error.message || 'Unable to save the API key.' });
    }
    return true;
  }

  sendJson(res, 405, { error: 'Method not allowed.' });
  return true;
}

export function setActiveRelay(relay) {
  activeRelay = relay;
}

export function getActiveRelay() {
  return activeRelay;
}

// notesOptions, transcriptOptions, & paraphraseOptions: overrides for tests.
export function attachLocalRelay(httpServer, existingRelay = null, { notesOptions = {}, transcriptOptions = {}, paraphraseOptions = {} } = {}) {
  if (existingRelay) {
    if (httpServer) existingRelay.attach(httpServer);
    activeRelay = existingRelay;
    return existingRelay;
  }

  const subtitleState = {
    lang1: emptyLaneState(),
    lang2: emptyLaneState(),
    ...buildSystemSetup(),
    audioSenderStreaming: false
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES, perMessageDeflate: false });
  const attachedServers = new Set();

  function broadcastTranscriptStatus(message) {
    const serialized = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.wantsTranscriptStatus && client.isLocalClient) send(client, serialized);
    }
  }

  const transcripts = createTranscriptStore({
    configDir: getConfigDir(),
    broadcast: broadcastTranscriptStatus,
    ...transcriptOptions
  });
  transcripts.setLanguages(subtitleState);

  const notes = createMessageNotes({
    broadcast: message => {
      broadcast(JSON.stringify(message));
      if (message?.type === 'message-notes' && message.state) {
        transcripts.updateNotes(message.state);
      }
    },
    readApiKey: readStoredApiKey,
    configDir: getConfigDir(),
    ...notesOptions
  });
  notes.setLanguages(subtitleState);
  const paraphraser = createParaphraser({
    emitLane: (lane, addition, meta) => emitToLane(lane, addition, null, meta),
    broadcast: message => broadcast(JSON.stringify(message)),
    readApiKey: readStoredApiKey,
    configDir: getConfigDir(),
    isReadingActive: () => notes.isFollowingReading(),
    ...paraphraseOptions
  });
  paraphraser.setLanguages(subtitleState);
  // The preacher's own words, for screens that chose the spoken language.
  // Sent only to those screens, so the others carry no extra traffic.
  let sourceLane = emptyLaneState();

  function sendSource(client, addition = '') {
    send(client, JSON.stringify({ type: 'source', text: addition, seq: sourceLane.seq, full: sourceLane.text }), true);
  }

  function syncMessage(includeLocal = false) {
    const payload = {
      type: 'sync',
      state: subtitleState,
      messageNotes: notes.snapshot(),
      paraphrase: paraphraser.snapshot()
    };
    if (includeLocal) payload.transcriptStorage = transcripts.snapshot();
    return JSON.stringify(payload);
  }

  function broadcastSync() {
    let localMessage = '';
    let remoteMessage = '';
    for (const client of wss.clients) {
      if (client.isLocalClient) {
        if (!localMessage) localMessage = syncMessage(true);
        send(client, localMessage);
      } else {
        if (!remoteMessage) remoteMessage = syncMessage(false);
        send(client, remoteMessage);
      }
    }
  }

  function send(client, message, lossy = false) {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > MAX_BUFFERED_BYTES) {
      if (lossy) return;
      client.terminate();
      return;
    }
    client.send(message);
  }

  function broadcast(message, excludedClient = null, lossy = false) {
    for (const client of wss.clients) {
      if (client !== excludedClient) send(client, message, lossy);
    }
  }

  function updateAudioSenderStatus() {
    subtitleState.audioSenderStreaming = Array.from(wss.clients).some(client =>
      client.readyState === WebSocket.OPEN && client.isAudioSender && client.isStreaming
    );
    broadcast(JSON.stringify({
      type: 'audio-sender-status',
      streaming: subtitleState.audioSenderStreaming
    }));
  }

  function attach(server) {
    if (attachedServers.has(server)) return;
    attachedServers.add(server);
    server.on('upgrade', (request, socket, head) => {
      const { pathname } = new URL(request.url, 'https://localhost');
      if (pathname !== '/local-subtitles-ws') return;
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });
    server.on('close', () => {
      attachedServers.delete(server);
      if (attachedServers.size === 0) {
        clearInterval(heartbeat);
        notes.dispose();
        paraphraser.dispose();
        void transcripts.dispose();
        if (activeRelay === relay) activeRelay = null;
      }
    });
  }

  function emitToLane(lane, addition, excludedClient = null, meta = null) {
    if (!addition) return;
    subtitleState[lane] = appendLaneText(subtitleState[lane], addition);
    const payload = {
      type: 'append',
      lane,
      text: addition,
      seq: subtitleState[lane].seq,
      full: subtitleState[lane].text
    };
    if (meta) {
      payload.paraphrased = Boolean(meta.paraphrased);
    }
    broadcast(JSON.stringify(payload), excludedClient);
    transcripts.addLane(lane, addition);
  }

  function appendToLane(lane, addition, sender) {
    if (!addition) return;
    // Raw text always drives Bible reference detection and message notes first.
    notes.addLane(lane, addition);
    if (paraphraser.isEnabled()) {
      const targetLanguage = lane === 'lang1' ? subtitleState.targetLanguage1 : subtitleState.targetLanguage2;
      if (paraphraser.pushLane(lane, addition, { targetLanguage })) return;
    } else {
      paraphraser.notePassThrough(lane, addition);
    }
    emitToLane(lane, addition, sender);
  }

  wss.on('connection', (ws, request) => {
    ws.isAlive = true;
    ws.isLocalClient = isStrictLocalAddress(request?.socket?.remoteAddress);
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    // Without a listener, one malformed or oversized frame from any device on
    // the network throws and stops the whole server.
    ws.on('error', error => {
      console.error('Local relay client error:', error.message);
    });
    send(ws, syncMessage(ws.isLocalClient));

    ws.on('message', (message) => {
      try {
        const data = JSON.parse(message.toString());
        const validLane = data.lane === 'lang1' || data.lane === 'lang2';

        if (data.type === 'append') {
          if (!validLane || typeof data.text !== 'string' || data.text.length > 4000) return;
          appendToLane(data.lane, data.text, ws);
        } else if (data.type === 'update') {
          // A dashboard tab still running the previous release sends each
          // Google piece as an 'update'; append it so screens keep working.
          if (!validLane || typeof data.text !== 'string' || data.text.length > 4000) return;
          appendToLane(data.lane, pieceToAppend(subtitleState[data.lane].text, data.text), ws);
        } else if (data.type === 'replace') {
          Object.assign(subtitleState, applyRelaySnapshot(subtitleState, data));
          broadcastSync();
        } else if (data.type === 'setup') {
          Object.assign(subtitleState, buildSystemSetup(data));
          notes.setLanguages(subtitleState);
          transcripts.setLanguages(subtitleState);
          paraphraser.setLanguages({
            ...subtitleState,
            sourceLanguage: typeof data.sourceLanguage === 'string' ? data.sourceLanguage.slice(0, 16) : undefined
          });
          broadcastSync();
        } else if (data.type === 'projector-display') {
          subtitleState.subtitleLineCount = normalizeSubtitleLineCount(
            data.subtitleLineCount ?? data.lineCount ?? subtitleState.subtitleLineCount
          );
          subtitleState.subtitleTextSize = normalizeSubtitleTextSize(
            data.subtitleTextSize ?? data.textSize ?? subtitleState.subtitleTextSize
          );
          subtitleState.subtitleFont = normalizeSubtitleFont(
            data.subtitleFont ?? data.font ?? subtitleState.subtitleFont
          );
          subtitleState.subtitleFullScreen = normalizeSubtitleFullScreen(
            data.subtitleFullScreen ?? data.fullScreen ?? subtitleState.subtitleFullScreen
          );
          subtitleState.subtitlePauseFade = normalizeSubtitlePauseFade(
            data.subtitlePauseFade ?? data.pauseFade ?? subtitleState.subtitlePauseFade
          );
          broadcast(JSON.stringify({
            type: 'projector-display',
            subtitleLineCount: subtitleState.subtitleLineCount,
            subtitleTextSize: subtitleState.subtitleTextSize,
            subtitleFont: subtitleState.subtitleFont,
            subtitleFullScreen: subtitleState.subtitleFullScreen,
            subtitlePauseFade: subtitleState.subtitlePauseFade
          }), ws);
        } else if (data.type === 'source-append') {
          // The preacher's own words, for Bible references and message notes.
          if (typeof data.text !== 'string' || data.text.length > 4000) return;
          const spokenLang = typeof data.language === 'string' ? data.language.slice(0, 16) : '';
          const before = sourceLane.seq;
          sourceLane = appendLaneText(sourceLane, data.text);
          if (sourceLane.seq !== before) {
            for (const client of wss.clients) if (client.wantsSource && client !== ws) sendSource(client, data.text);
          }
          notes.addSource(data.text, spokenLang);
          transcripts.addSource(data.text, spokenLang);
          paraphraser.addSource(data.text, spokenLang);
        } else if (data.type === 'source-subscribe') {
          ws.wantsSource = Boolean(data.on);
          if (ws.wantsSource) sendSource(ws);
        } else if (data.type === 'transcript-subscribe') {
          if (!ws.isLocalClient) return;
          ws.wantsTranscriptStatus = Boolean(data.on);
          if (ws.wantsTranscriptStatus) send(ws, JSON.stringify({ type: 'transcript-storage', state: transcripts.snapshot() }));
        } else if (data.type === 'transcript-settings') {
          if (!ws.isLocalClient) return;
          if (data.settings && typeof data.settings === 'object') transcripts.applySettings(data.settings);
        } else if (data.type === 'transcript-command') {
          if (!ws.isLocalClient) return;
          const action = String(data.action || '');
          if (action === 'new-session') {
            void transcripts.startNewSession();
          } else if (action === 'flush') {
            void transcripts.flush();
          } else {
            send(ws, JSON.stringify({ type: 'transcript-error', action, error: 'Unknown transcript command.' }));
          }
        } else if (data.type === 'notes-settings') {
          if (data.settings && typeof data.settings === 'object') notes.applySettings(data.settings);
        } else if (data.type === 'notes-command') {
          const error = notes.command(String(data.action || ''), {
            reference: typeof data.reference === 'string' ? data.reference.slice(0, 80) : '',
            key: typeof data.key === 'string' ? data.key.slice(0, 40) : ''
          });
          if (error) send(ws, JSON.stringify({ type: 'notes-error', action: data.action, error }));
          else if (data.action === 'new-message') void transcripts.startNewSession();
        } else if (data.type === 'paraphrase-settings') {
          if (data.settings && typeof data.settings === 'object') paraphraser.applySettings(data.settings);
        } else if (data.type === 'paraphrase-reset') {
          paraphraser.resetToDefaults();
        } else if (data.type === 'paraphrase-session-end') {
          paraphraser.endSession();
        } else if (data.type === 'clear') {
          subtitleState.lang1 = emptyLaneState();
          subtitleState.lang2 = emptyLaneState();
          sourceLane = emptyLaneState();
          paraphraser.clear();
          broadcast(JSON.stringify({ type: 'clear' }));
          notes.clearScreens();
        } else if (data.type === 'audio' || data.type === 'input-audio') {
          broadcast(message.toString(), ws, true);
        } else if (data.type === 'audio-sender-hello') {
          ws.isAudioSender = true;
          updateAudioSenderStatus();
        } else if (data.type === 'audio-sender-streaming' && ws.isAudioSender) {
          ws.isStreaming = Boolean(data.streaming);
          updateAudioSenderStatus();
        }
      } catch (error) {
        console.error('Error handling local WebSocket message:', error.message);
      }
    });

    ws.on('close', () => {
      if (ws.isAudioSender) {
        updateAudioSenderStatus();
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!client.isAlive) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 15_000);
  heartbeat.unref();
  wss.on('close', () => {
    clearInterval(heartbeat);
    notes.dispose();
    paraphraser.dispose();
    void transcripts.dispose();
  });

  function getSnapshot() {
    let clients = 0;
    let audioSenders = 0;
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        clients += 1;
        if (client.isAudioSender) {
          audioSenders += 1;
        }
      }
    }
    const audioStreaming = Array.from(wss.clients).some(client =>
      client.readyState === WebSocket.OPEN && client.isAudioSender && client.isStreaming
    );

    const relayInfo = {
      clients,
      audioSenders,
      audioStreaming
    };

    return {
      clients,
      audioSenders,
      audioStreaming,
      relay: relayInfo,
      setup: {
        targetLanguage1: typeof subtitleState.targetLanguage1 === 'string' ? subtitleState.targetLanguage1 : '',
        targetLanguage2: typeof subtitleState.targetLanguage2 === 'string' ? subtitleState.targetLanguage2 : 'none',
        targetLanguageName1: typeof subtitleState.targetLanguageName1 === 'string' ? subtitleState.targetLanguageName1 : '',
        targetLanguageName2: typeof subtitleState.targetLanguageName2 === 'string' ? subtitleState.targetLanguageName2 : '',
        isDual: Boolean(subtitleState.isDual),
        subtitlePacing: typeof subtitleState.subtitlePacing === 'string' ? subtitleState.subtitlePacing : 'smooth',
        subtitleLineCount: normalizeSubtitleLineCount(subtitleState.subtitleLineCount),
        subtitleTextSize: normalizeSubtitleTextSize(subtitleState.subtitleTextSize),
        subtitleFont: normalizeSubtitleFont(subtitleState.subtitleFont),
        obsLanguage: typeof subtitleState.obsLanguage === 'string' ? subtitleState.obsLanguage : 'both'
      },
      previews: {
        lang1: trimPreview(laneDisplayText(subtitleState.lang1)),
        lang2: trimPreview(laneDisplayText(subtitleState.lang2))
      },
      messageNotes: notes.summary(),
      transcripts: transcripts.summary(),
      paraphrase: paraphraser.summary()
    };
  }

  const relay = { attach, wss, getSnapshot, notes, transcripts, paraphraser };
  activeRelay = relay;
  if (httpServer) attach(httpServer);
  return relay;
}

function safeCloseSocket(socket, code, reason) {
  if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING)) return;
  const valid = code === 1000 || (code >= 3000 && code <= 4999);
  try {
    socket.close(valid ? code : 1011, String(reason || '').slice(0, 120));
  } catch (error) {
    socket.terminate();
  }
}

function toTextPayload(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return String(data);
}

// Returns false when the frame could not be sent.
function sendOrDrop(socket, data, isBinary) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return false;
  if (isBinary) {
    socket.send(data, { binary: true });
    return true;
  }
  socket.send(toTextPayload(data), { binary: false });
  return true;
}

function sendAlways(socket, data, isBinary) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  if (isBinary) {
    socket.send(data, { binary: true });
    return;
  }
  socket.send(toTextPayload(data), { binary: false });
}

function forwardSocket(from, to) {
  from.on('message', (data, isBinary) => {
    sendAlways(to, data, isBinary);
  });
  from.on('close', (code, reason) => {
    safeCloseSocket(to, code, reason);
  });
  from.on('error', () => {
    safeCloseSocket(to, 1011, 'Connection error');
  });
}

export function attachGeminiProxy(httpServer) {
  if (!httpServer || httpServer.__liveTranslateGeminiProxy) return;
  httpServer.__liveTranslateGeminiProxy = true;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES, perMessageDeflate: false });

  httpServer.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url, 'https://localhost');
    if (pathname !== GEMINI_LIVE_WS_PATH) return;

    if (!isOperatorClient(request.socket.remoteAddress)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, client => {
      wss.emit('connection', client, request);
    });
  });

  wss.on('connection', (client, request) => {
    geminiProxyClientCount += 1;
    client.once('close', () => {
      geminiProxyClientCount = Math.max(0, geminiProxyClientCount - 1);
    });

    const pending = [];
    const session = { upstream: null, ready: false };

    const sendUpstream = (data, isBinary) => {
      const text = toTextPayload(data);
      const audio = text.includes('"audio"') || text.includes('mediaChunks');
      if (audio) {
        if (!sendOrDrop(session.upstream, text, false)) noteDroppedAudio('Google connection backed up');
        return;
      }
      sendAlways(session.upstream, text, false);
    };

    client.on('message', (data, isBinary) => {
      if (session.ready) {
        sendUpstream(data, isBinary);
        return;
      }
      if (pending.length < 32) pending.push([data, isBinary]);
      else noteDroppedAudio('Google connection still opening');
    });
    client.on('close', () => safeCloseSocket(session.upstream, 1000, ''));
    client.on('error', () => safeCloseSocket(session.upstream, 1011, 'Client error'));

    void connectGeminiUpstream(client, request, session, pending, sendUpstream);
  });
}

async function connectGeminiUpstream(client, request, session, pending, sendUpstream) {
  let apiKey = '';
  try {
    apiKey = await readStoredApiKey();
  } catch (error) {
    console.error('Gemini proxy could not read the saved API key:', error.message);
    safeCloseSocket(client, 1011, 'Unable to read API key');
    return;
  }

  const allowed = geminiProxyAllowed(request.socket.remoteAddress, apiKey);
  if (!allowed.ok) {
    console.error('Gemini proxy rejected a connection:', allowed.reason);
    safeCloseSocket(client, 1008, allowed.reason);
    return;
  }

  const upstream = new WebSocket(buildGeminiUpstreamUrl(apiKey), { perMessageDeflate: false });
  session.upstream = upstream;

  upstream.on('open', () => {
    session.ready = true;
    for (const [data, isBinary] of pending) sendUpstream(data, isBinary);
    pending.length = 0;
  });
  upstream.on('error', error => {
    console.error('Gemini proxy upstream error:', error.message);
  });
  forwardSocket(upstream, client);
}
