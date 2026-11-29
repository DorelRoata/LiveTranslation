// Host-side local transcript persistence. Keeps every spoken and translated
// piece in a crash-safe append-only .jsonl journal alongside an atomically
// written human-readable .md file under <configDir>/transcripts.
//
// All disk I/O runs asynchronously through a serialized queue so live caption
// broadcasts are never delayed, and disk errors fail open with a status warning.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { endsSentence } from './src/caption-stream.js';
import { countWords, getLanguageName } from './src/system-setup.js';

const SETTINGS_FILE = 'transcript-settings.json';
const TRANSCRIPTS_SUBDIR = 'transcripts';
const SESSION_ID_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;
const NEW_SESSION_AFTER_SILENCE_MS = 30 * 60_000;
const DEFAULT_FLUSH_DELAY_MS = 400;
const DEFAULT_MARKDOWN_DELAY_MS = 4000;
const BROADCAST_THROTTLE_MS = 2000;
const PARAGRAPH_PAUSE_MS = 3500;
const PARAGRAPH_HARD_PAUSE_MS = 8000;
const PARAGRAPH_TARGET_CHARS = 420;
const LANGUAGE_VOTES = 20;
const PREVIEW_MAX_CHARS = 180;

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const CLOSING_PUNCTUATION = /^[,.;:!?…)\]}"'”’»。、，！？；：]/u;
const LANES = ['source', 'lang1', 'lang2'];

export const DEFAULT_TRANSCRIPT_SETTINGS = Object.freeze({
  enabled: false
});

export function normalizeTranscriptSettings(input = {}, base = DEFAULT_TRANSCRIPT_SETTINGS) {
  const settings = { ...DEFAULT_TRANSCRIPT_SETTINGS, ...base };
  if (typeof input?.enabled === 'boolean') settings.enabled = input.enabled;
  return settings;
}

export function isValidSessionId(id) {
  return typeof id === 'string' && SESSION_ID_PATTERN.test(id);
}

export function getTranscriptsDir(configDir = '') {
  if (process.env.LIVE_TRANSLATION_TRANSCRIPTS_DIR) {
    return path.resolve(process.env.LIVE_TRANSLATION_TRANSCRIPTS_DIR);
  }
  return configDir ? path.join(configDir, TRANSCRIPTS_SUBDIR) : '';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatSessionId(timestampMs) {
  const d = new Date(timestampMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
}

function formatLocalDateTime(timestampMs) {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatClock(timestampMs) {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '00:00:00';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function spokenCode(code) {
  const value = String(code || '').trim().toLowerCase();
  if (!value) return '';
  return value.startsWith('zh') ? value : value.split('-')[0];
}

function targetCode(code) {
  const value = String(code || '').trim();
  if (!value || value.toLowerCase() === 'none') return '';
  return value;
}

function joinPieceText(current, addition) {
  if (!current) return addition.trimStart();
  if (/\s$/.test(current) || /^\s/.test(addition) || CLOSING_PUNCTUATION.test(addition)) {
    return current + addition;
  }
  if (UNSPACED_SCRIPT.test(current[current.length - 1]) || UNSPACED_SCRIPT.test(addition[0])) {
    return current + addition;
  }
  return `${current} ${addition}`;
}

// Groups streamed pieces into natural timestamped paragraphs without dropping
// or altering any words.
export function buildParagraphs(pieces = []) {
  const paragraphs = [];
  let current = null;
  let lastT = 0;

  for (const piece of pieces) {
    if (!piece || typeof piece.text !== 'string' || !piece.text.trim()) continue;
    const t = Number.isFinite(piece.t) ? piece.t : lastT;
    const gap = current && lastT ? t - lastT : 0;
    const shouldBreak = Boolean(current) && (
      gap >= PARAGRAPH_HARD_PAUSE_MS
      || (gap >= PARAGRAPH_PAUSE_MS && endsSentence(current.text))
      || (current.text.length >= PARAGRAPH_TARGET_CHARS && endsSentence(current.text))
    );

    if (!current || shouldBreak) {
      if (current) {
        current.text = current.text.trim();
        paragraphs.push(current);
      }
      current = { startedAt: t, endedAt: t, text: piece.text.trimStart() };
    } else {
      current.text = joinPieceText(current.text, piece.text);
      current.endedAt = t;
    }
    lastT = t;
  }

  if (current) {
    current.text = current.text.trim();
    if (current.text) paragraphs.push(current);
  }
  return paragraphs;
}

export function joinLanePieces(pieces = []) {
  let text = '';
  for (const piece of pieces) {
    if (!piece || typeof piece.text !== 'string' || !piece.text.trim()) continue;
    text = joinPieceText(text, piece.text);
  }
  return text.trim();
}

function laneLabel(lane, languages = {}) {
  if (lane === 'source') {
    const code = languages.source;
    return code ? `Detected Speech (${getLanguageName(code, code.toUpperCase())})` : 'Detected Speech';
  }
  if (lane === 'lang1') {
    const code = languages.lang1 || 'en';
    return `Translation 1 (${getLanguageName(code, code.toUpperCase())})`;
  }
  const code = languages.lang2;
  return code ? `Translation 2 (${getLanguageName(code, code.toUpperCase())})` : 'Translation 2';
}

function languageSummary(languages = {}, words = {}) {
  const parts = [];
  if (languages.source || words.source > 0) {
    parts.push(`Spoken: ${languages.source ? getLanguageName(languages.source, languages.source.toUpperCase()) : 'Auto-detected'}`);
  }
  if (languages.lang1 || words.lang1 > 0) {
    const code = languages.lang1 || 'en';
    parts.push(`Translation 1: ${getLanguageName(code, code.toUpperCase())}`);
  }
  if (languages.lang2 && words.lang2 > 0) {
    parts.push(`Translation 2: ${getLanguageName(languages.lang2, languages.lang2.toUpperCase())}`);
  }
  return parts.join(' | ') || 'Not specified';
}

function wordsSummary(words = {}) {
  const parts = [];
  if (words.source > 0) parts.push(`Detected Speech: ${words.source}`);
  if (words.lang1 > 0) parts.push(`Translation 1: ${words.lang1}`);
  if (words.lang2 > 0) parts.push(`Translation 2: ${words.lang2}`);
  return parts.join(', ') || '0';
}

function extractNoteLanguages(notes) {
  const keys = new Set();
  for (const key of Object.keys(notes?.title || {})) keys.add(key);
  for (const key of Object.keys(notes?.summary || {})) keys.add(key);
  for (const point of notes?.points || []) {
    for (const key of Object.keys(point || {})) keys.add(key);
  }
  return ['lang1', 'lang2', 'src'].filter(key => keys.has(key));
}

function noteLaneHeading(key, languages = {}) {
  if (key === 'lang1') return getLanguageName(languages.lang1 || 'en', (languages.lang1 || 'en').toUpperCase());
  if (key === 'lang2') return getLanguageName(languages.lang2 || '', (languages.lang2 || 'lang2').toUpperCase());
  return languages.source ? getLanguageName(languages.source, languages.source.toUpperCase()) : 'Spoken language';
}

function formatVerseEntry(item) {
  const labels = item?.labels || {};
  const ordered = [labels.lang1, labels.lang2, labels.src].filter(Boolean);
  const unique = [...new Set(ordered)];
  return unique.join(' / ') || item?.key || '';
}

function sessionDisplayTitle(session) {
  const notesTitle = session?.notes?.title?.lang1?.trim();
  if (notesTitle) return notesTitle;
  const dateLabel = formatLocalDateTime(session?.startedAtMs);
  return dateLabel ? `Live Transcript — ${dateLabel}` : `Live Transcript — ${session?.id || ''}`;
}

export function formatTranscriptMarkdown(session) {
  const lines = [];
  lines.push(`# ${sessionDisplayTitle(session)}`);
  lines.push('');
  lines.push(`- **Session ID:** \`${session.id}\``);
  if (session.startedAtMs) lines.push(`- **Started:** ${formatLocalDateTime(session.startedAtMs)}`);
  if (session.updatedAtMs) lines.push(`- **Updated:** ${formatLocalDateTime(session.updatedAtMs)}`);
  lines.push(`- **Languages:** ${languageSummary(session.languages, session.words)}`);
  lines.push(`- **Words:** ${wordsSummary(session.words)}`);

  const noteKeys = extractNoteLanguages(session.notes);
  if (noteKeys.length > 0) {
    lines.push('');
    lines.push('## Message Notes');
    for (const key of noteKeys) {
      const title = session.notes?.title?.[key]?.trim() || '';
      const summary = session.notes?.summary?.[key]?.trim() || '';
      const points = (session.notes?.points || []).map(p => p?.[key]?.trim()).filter(Boolean);
      if (!title && !summary && points.length === 0) continue;
      if (noteKeys.length > 1) {
        lines.push('');
        lines.push(`### ${noteLaneHeading(key, session.languages)}`);
      }
      if (title) {
        lines.push('');
        lines.push(`**${title}**`);
      }
      if (summary) {
        lines.push('');
        lines.push(summary);
      }
      if (points.length > 0) {
        lines.push('');
        points.forEach((point, idx) => lines.push(`${idx + 1}. ${point}`));
      }
    }
  }

  if (Array.isArray(session.verses) && session.verses.length > 0) {
    const formatted = session.verses.map(formatVerseEntry).filter(Boolean);
    if (formatted.length > 0) {
      lines.push('');
      lines.push('## Bible Verses Read');
      lines.push('');
      for (const label of formatted) lines.push(`- ${label}`);
    }
  }

  for (const lane of LANES) {
    const paragraphs = buildParagraphs(session.lanes?.[lane] || []);
    if (paragraphs.length === 0) continue;
    lines.push('');
    lines.push(`## ${laneLabel(lane, session.languages)}`);
    for (const paragraph of paragraphs) {
      lines.push('');
      lines.push(`[${formatClock(paragraph.startedAt)}] ${paragraph.text}`);
    }
  }

  lines.push('');
  return `${lines.join('\n')}`;
}

export function formatTranscriptText(session) {
  const lines = [];
  lines.push(sessionDisplayTitle(session));
  lines.push(`Session ID: ${session.id}`);
  if (session.startedAtMs) lines.push(`Started: ${formatLocalDateTime(session.startedAtMs)}`);
  if (session.updatedAtMs) lines.push(`Updated: ${formatLocalDateTime(session.updatedAtMs)}`);
  lines.push(`Languages: ${languageSummary(session.languages, session.words)}`);
  lines.push(`Words: ${wordsSummary(session.words)}`);

  const noteKeys = extractNoteLanguages(session.notes);
  if (noteKeys.length > 0) {
    lines.push('');
    lines.push('=== Message Notes ===');
    for (const key of noteKeys) {
      const title = session.notes?.title?.[key]?.trim() || '';
      const summary = session.notes?.summary?.[key]?.trim() || '';
      const points = (session.notes?.points || []).map(p => p?.[key]?.trim()).filter(Boolean);
      if (!title && !summary && points.length === 0) continue;
      if (noteKeys.length > 1) lines.push(`[${noteLaneHeading(key, session.languages)}]`);
      if (title) lines.push(title);
      if (summary) lines.push(summary);
      points.forEach((point, idx) => lines.push(`${idx + 1}. ${point}`));
      lines.push('');
    }
  }

  if (Array.isArray(session.verses) && session.verses.length > 0) {
    const formatted = session.verses.map(formatVerseEntry).filter(Boolean);
    if (formatted.length > 0) {
      lines.push('');
      lines.push('=== Bible Verses Read ===');
      for (const label of formatted) lines.push(`- ${label}`);
    }
  }

  for (const lane of LANES) {
    const paragraphs = buildParagraphs(session.lanes?.[lane] || []);
    if (paragraphs.length === 0) continue;
    lines.push('');
    lines.push(`=== ${laneLabel(lane, session.languages)} ===`);
    for (const paragraph of paragraphs) {
      lines.push('');
      lines.push(`[${formatClock(paragraph.startedAt)}] ${paragraph.text}`);
    }
  }

  lines.push('');
  return `${lines.join('\n')}`;
}

export function buildStructuredTranscriptJson(session) {
  const lanes = {};
  for (const lane of LANES) {
    const pieces = session.lanes?.[lane] || [];
    lanes[lane] = {
      text: joinLanePieces(pieces),
      words: session.words?.[lane] || 0,
      paragraphs: buildParagraphs(pieces).map(p => ({
        startedAt: new Date(p.startedAt).toISOString(),
        endedAt: new Date(p.endedAt).toISOString(),
        clock: formatClock(p.startedAt),
        text: p.text
      }))
    };
  }
  return {
    version: 1,
    id: session.id,
    title: session.notes?.title?.lang1?.trim() || '',
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    languages: { ...session.languages },
    words: {
      source: session.words?.source || 0,
      lang1: session.words?.lang1 || 0,
      lang2: session.words?.lang2 || 0,
      total: (session.words?.source || 0) + (session.words?.lang1 || 0) + (session.words?.lang2 || 0)
    },
    notes: session.notes || null,
    verses: session.verses || [],
    lanes,
    entries: session.entries || []
  };
}

function makePreview(lanes) {
  const raw = joinLanePieces(lanes?.lang1 || []) || joinLanePieces(lanes?.source || []) || joinLanePieces(lanes?.lang2 || []);
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (compact.length <= PREVIEW_MAX_CHARS) return compact;
  return `${compact.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…`;
}

function parseSessionIdTimestamp(id) {
  const match = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(id || '');
  if (!match) return 0;
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6])
  ).getTime();
}

// Reconstructs a session from its append-only .jsonl journal. Tolerates a
// truncated final line after an abrupt crash or power loss.
export function parseTranscriptJournal(content, fallbackId = '') {
  const session = {
    id: fallbackId,
    startedAtMs: 0,
    startedAt: '',
    updatedAtMs: 0,
    updatedAt: '',
    languages: { source: '', lang1: 'en', lang2: '' },
    words: { source: 0, lang1: 0, lang2: 0 },
    notes: null,
    verses: [],
    lanes: { source: [], lang1: [], lang2: [] },
    entries: []
  };

  const lines = String(content || '').split(/\r?\n/);
  const heard = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Ignore a partially written trailing line after a hard crash.
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'session') {
      if (isValidSessionId(entry.id)) session.id = entry.id;
      const ms = Date.parse(entry.startedAt);
      if (Number.isFinite(ms)) {
        session.startedAtMs = ms;
        session.startedAt = new Date(ms).toISOString();
      }
      if (entry.languages && typeof entry.languages === 'object') {
        if (typeof entry.languages.source === 'string') session.languages.source = spokenCode(entry.languages.source);
        if (typeof entry.languages.lang1 === 'string') session.languages.lang1 = targetCode(entry.languages.lang1) || session.languages.lang1;
        if (typeof entry.languages.lang2 === 'string') session.languages.lang2 = targetCode(entry.languages.lang2);
      }
    } else if (entry.type === 'setup') {
      if (entry.languages && typeof entry.languages === 'object') {
        if (typeof entry.languages.lang1 === 'string') session.languages.lang1 = targetCode(entry.languages.lang1) || session.languages.lang1;
        if (typeof entry.languages.lang2 === 'string') session.languages.lang2 = targetCode(entry.languages.lang2);
        if (typeof entry.languages.source === 'string' && entry.languages.source) {
          session.languages.source = spokenCode(entry.languages.source);
        }
      }
      if (Number.isFinite(entry.t) && entry.t > session.updatedAtMs) session.updatedAtMs = entry.t;
    } else if (entry.type === 'piece') {
      const lane = entry.lane;
      if (!LANES.includes(lane) || typeof entry.text !== 'string' || !entry.text.trim()) continue;
      const t = Number.isFinite(entry.t) ? entry.t : (session.updatedAtMs || session.startedAtMs || Date.now());
      if (!session.startedAtMs) {
        session.startedAtMs = t;
        session.startedAt = new Date(t).toISOString();
      }
      if (t > session.updatedAtMs) session.updatedAtMs = t;
      const record = { t, lane, text: entry.text };
      if (typeof entry.language === 'string' && entry.language) {
        record.language = entry.language;
        const code = spokenCode(entry.language);
        if (code) heard.push(code);
      }
      session.lanes[lane].push({ t, text: entry.text });
      session.entries.push(record);
      session.words[lane] += countWords(entry.text);
    } else if (entry.type === 'notes') {
      if (entry.notes && typeof entry.notes === 'object') session.notes = entry.notes;
      if (Array.isArray(entry.verses)) session.verses = entry.verses;
      if (Number.isFinite(entry.t) && entry.t > session.updatedAtMs) session.updatedAtMs = entry.t;
    }
  }

  if (!session.languages.source && heard.length > 0) {
    const votes = new Map();
    for (const code of heard.slice(-LANGUAGE_VOTES)) votes.set(code, (votes.get(code) || 0) + 1);
    session.languages.source = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }

  if (!session.startedAtMs) {
    session.startedAtMs = parseSessionIdTimestamp(session.id) || 0;
    session.startedAt = session.startedAtMs ? new Date(session.startedAtMs).toISOString() : '';
  }
  if (!session.updatedAtMs) session.updatedAtMs = session.startedAtMs;
  session.updatedAt = session.updatedAtMs ? new Date(session.updatedAtMs).toISOString() : '';
  return session;
}

function summarizeSession(session, { active = false, sizeBytes = 0, hasMarkdown = true, hasJournal = true } = {}) {
  const words = {
    source: session.words?.source || 0,
    lang1: session.words?.lang1 || 0,
    lang2: session.words?.lang2 || 0
  };
  return {
    id: session.id,
    title: session.notes?.title?.lang1?.trim() || '',
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    active: Boolean(active),
    languages: { ...session.languages },
    words: { ...words, total: words.source + words.lang1 + words.lang2 },
    versesCount: Array.isArray(session.verses) ? session.verses.length : 0,
    preview: makePreview(session.lanes),
    files: {
      markdown: hasMarkdown ? `${session.id}.md` : '',
      jsonl: hasJournal ? `${session.id}.jsonl` : ''
    },
    sizeBytes
  };
}

function normalizeNotesSnapshot(state) {
  if (!state || typeof state !== 'object') return null;
  const rawNotes = state.notes && typeof state.notes === 'object'
    ? {
      title: state.notes.title && typeof state.notes.title === 'object' ? state.notes.title : {},
      summary: state.notes.summary && typeof state.notes.summary === 'object' ? state.notes.summary : {},
      points: Array.isArray(state.notes.points) ? state.notes.points : [],
      updatedAt: Number.isFinite(state.notes.updatedAt) ? state.notes.updatedAt : 0
    }
    : null;
  const rawVerses = Array.isArray(state.verses)
    ? state.verses.map(({ key, labels, origin }) => ({
      key: String(key || ''),
      labels: labels && typeof labels === 'object' ? labels : {},
      origin: String(origin || '')
    })).filter(item => item.key)
    : [];
  const hasNotes = Boolean(rawNotes && extractNoteLanguages(rawNotes).length > 0);
  if (!hasNotes && rawVerses.length === 0) return null;
  return {
    notes: hasNotes ? rawNotes : null,
    verses: rawVerses
  };
}

export function createTranscriptStore({
  configDir = '',
  transcriptsDir: explicitDir,
  broadcast = () => {},
  now = Date.now,
  logger = console,
  flushDelayMs = DEFAULT_FLUSH_DELAY_MS,
  markdownDelayMs = DEFAULT_MARKDOWN_DELAY_MS,
  silenceSplitMs = NEW_SESSION_AFTER_SILENCE_MS
} = {}) {
  const dir = explicitDir !== undefined ? explicitDir : getTranscriptsDir(configDir);
  const settingsPath = configDir ? path.join(configDir, SETTINGS_FILE) : '';
  let settings = { ...DEFAULT_TRANSCRIPT_SETTINGS };
  let settingsChanged = false;
  let setupLanguages = { source: '', lang1: 'en', lang2: '' };
  let heard = [];
  let active = null;
  let pendingLines = [];
  let pendingSessionId = '';
  let markdownDirty = false;
  let flushTimer = null;
  let markdownTimer = null;
  let writeChain = Promise.resolve();
  let dirReady = false;
  let tmpCounter = 0;
  let lastError = '';
  let lastBroadcastAt = 0;
  let disposed = false;
  const usedIds = new Set();
  const metadataCache = new Map();

  const loaded = (async () => {
    if (settingsPath) {
      try {
        const saved = normalizeTranscriptSettings(JSON.parse(await fs.readFile(settingsPath, 'utf8')));
        if (!settingsChanged) settings = saved;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn?.(`Transcript settings could not be read: ${error.message}`);
        }
      }
    }
    if (dir) {
      try {
        for (const name of await fs.readdir(dir)) {
          const id = name.endsWith('.jsonl')
            ? name.slice(0, -'.jsonl'.length)
            : name.endsWith('.md')
              ? name.slice(0, -'.md'.length)
              : '';
          if (isValidSessionId(id)) usedIds.add(id);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn?.(`Transcript folder could not be scanned: ${error.message}`);
        }
      }
    }
  })();

  function enqueueWrite(task) {
    const next = writeChain.then(task);
    writeChain = next.catch(() => {});
    return next;
  }

  function recordError(context, error) {
    const message = error?.message || String(error);
    lastError = message;
    logger.warn?.(`Local transcript ${context}: ${message}`);
    publish(true);
  }

  function clearError() {
    if (!lastError) return;
    lastError = '';
    publish(true);
  }

  function snapshot() {
    const current = active ? summarizeSession(active, { active: true }) : null;
    return {
      enabled: Boolean(settings.enabled),
      available: Boolean(dir),
      directory: dir,
      currentSession: current,
      lastError
    };
  }

  function publish(force = false) {
    if (disposed) return;
    const t = now();
    if (!force && t - lastBroadcastAt < BROADCAST_THROTTLE_MS) return;
    lastBroadcastAt = t;
    broadcast({ type: 'transcript-storage', state: snapshot() });
  }

  function saveSettings() {
    if (!settingsPath) return Promise.resolve();
    const payload = `${JSON.stringify(settings, null, 2)}\n`;
    return enqueueWrite(async () => {
      try {
        await fs.mkdir(path.dirname(settingsPath), { recursive: true });
        await fs.writeFile(settingsPath, payload, 'utf8');
      } catch (error) {
        logger.warn?.(`Transcript settings could not be saved: ${error.message}`);
      }
    });
  }

  function resolveInsideDir(filename) {
    if (!dir) return '';
    const resolvedDir = path.resolve(dir);
    const resolved = path.resolve(resolvedDir, filename);
    if (!resolved.startsWith(`${resolvedDir}${path.sep}`)) return '';
    return resolved;
  }

  async function ensureDir() {
    if (!dir || dirReady) return Boolean(dir);
    await fs.mkdir(dir, { recursive: true });
    dirReady = true;
    return true;
  }

  function allocateSessionId(timestampMs) {
    const base = formatSessionId(timestampMs);
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  }

  function queueJournalRecord(sessionId, record) {
    if (!dir) return;
    if (pendingSessionId && pendingSessionId !== sessionId && pendingLines.length > 0) {
      scheduleJournalFlush(true);
    }
    pendingSessionId = sessionId;
    pendingLines.push(JSON.stringify(record));
    scheduleJournalFlush(false);
  }

  function scheduleJournalFlush(immediate = false) {
    if (!dir || pendingLines.length === 0) return;
    if (immediate) {
      clearTimeout(flushTimer);
      flushTimer = null;
      drainPendingLines();
      return;
    }
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      drainPendingLines();
    }, flushDelayMs);
    flushTimer.unref?.();
  }

  function drainPendingLines() {
    if (!dir || pendingLines.length === 0 || !pendingSessionId) return Promise.resolve();
    const sessionId = pendingSessionId;
    const chunk = `${pendingLines.join('\n')}\n`;
    pendingLines = [];
    const journalPath = resolveInsideDir(`${sessionId}.jsonl`);
    if (!journalPath) return Promise.resolve();

    return enqueueWrite(async () => {
      try {
        await ensureDir();
        await fs.appendFile(journalPath, chunk, 'utf8');
        clearError();
      } catch (error) {
        recordError('write failed', error);
      }
    });
  }

  function cloneSessionForMarkdown(session) {
    return {
      id: session.id,
      startedAtMs: session.startedAtMs,
      startedAt: session.startedAt,
      updatedAtMs: session.updatedAtMs,
      updatedAt: session.updatedAt,
      languages: { ...session.languages },
      words: { ...session.words },
      notes: session.notes ? structuredClone(session.notes) : null,
      verses: session.verses ? structuredClone(session.verses) : [],
      lanes: {
        source: session.lanes.source.slice(),
        lang1: session.lanes.lang1.slice(),
        lang2: session.lanes.lang2.slice()
      }
    };
  }

  function writeMarkdownSnapshot(sessionCopy) {
    if (!dir || !sessionCopy?.id) return Promise.resolve();
    const mdPath = resolveInsideDir(`${sessionCopy.id}.md`);
    if (!mdPath) return Promise.resolve();
    const markdown = formatTranscriptMarkdown(sessionCopy);
    const tmpPath = `${mdPath}.tmp.${process.pid}.${++tmpCounter}`;

    return enqueueWrite(async () => {
      try {
        await ensureDir();
        await fs.writeFile(tmpPath, markdown, 'utf8');
        await fs.rename(tmpPath, mdPath);
        clearError();
      } catch (error) {
        await fs.unlink(tmpPath).catch(() => {});
        recordError('Markdown export failed', error);
      }
    });
  }

  function scheduleMarkdownWrite(immediate = false) {
    if (!dir || !active || !markdownDirty) return Promise.resolve();
    if (immediate) {
      clearTimeout(markdownTimer);
      markdownTimer = null;
      markdownDirty = false;
      return writeMarkdownSnapshot(cloneSessionForMarkdown(active));
    }
    if (markdownTimer) return Promise.resolve();
    markdownTimer = setTimeout(() => {
      markdownTimer = null;
      if (!active || !markdownDirty) return;
      markdownDirty = false;
      void writeMarkdownSnapshot(cloneSessionForMarkdown(active));
    }, markdownDelayMs);
    markdownTimer.unref?.();
    return Promise.resolve();
  }

  function ensureActiveSession(timestampMs) {
    if (active && active.lastPieceAt && timestampMs - active.lastPieceAt > silenceSplitMs) {
      finalizeActiveSession();
    }
    if (active) return active;

    const id = allocateSessionId(timestampMs);
    active = {
      id,
      startedAtMs: timestampMs,
      startedAt: new Date(timestampMs).toISOString(),
      updatedAtMs: timestampMs,
      updatedAt: new Date(timestampMs).toISOString(),
      lastPieceAt: timestampMs,
      languages: { ...setupLanguages },
      words: { source: 0, lang1: 0, lang2: 0 },
      notes: null,
      verses: [],
      notesDigest: '',
      lanes: { source: [], lang1: [], lang2: [] },
      entries: []
    };
    queueJournalRecord(id, {
      type: 'session',
      version: 1,
      id,
      startedAt: active.startedAt,
      languages: { ...active.languages }
    });
    publish(true);
    return active;
  }

  function finalizeActiveSession() {
    if (!active) return Promise.resolve();
    clearTimeout(flushTimer);
    flushTimer = null;
    clearTimeout(markdownTimer);
    markdownTimer = null;
    const finishing = cloneSessionForMarkdown(active);
    const shouldWriteMd = markdownDirty || finishing.lanes.source.length > 0 || finishing.lanes.lang1.length > 0 || finishing.lanes.lang2.length > 0;
    markdownDirty = false;
    active = null;
    const p1 = drainPendingLines();
    const p2 = shouldWriteMd ? writeMarkdownSnapshot(finishing) : Promise.resolve();
    publish(true);
    return Promise.all([p1, p2]).then(() => {});
  }

  function noteSpokenLanguage(language) {
    const code = spokenCode(language);
    if (!code) return;
    heard = [...heard, code].slice(-LANGUAGE_VOTES);
    const votes = new Map();
    for (const item of heard) votes.set(item, (votes.get(item) || 0) + 1);
    const [leader] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
    if (leader === setupLanguages.source) return;
    setupLanguages.source = leader;
    if (active && active.languages.source !== leader) {
      active.languages.source = leader;
      markdownDirty = true;
      queueJournalRecord(active.id, { type: 'setup', t: now(), languages: { ...active.languages } });
      scheduleMarkdownWrite(false);
    }
  }

  function recordPiece(lane, text, language = '') {
    if (disposed || !settings.enabled) return false;
    if (!LANES.includes(lane) || typeof text !== 'string' || !text.trim()) return false;
    const t = now();
    const cleanLang = lane === 'source' && typeof language === 'string' ? language.trim().slice(0, 16) : '';
    if (cleanLang) noteSpokenLanguage(cleanLang);
    const session = ensureActiveSession(t);

    const record = { type: 'piece', t, lane, text };
    if (cleanLang) record.language = cleanLang;
    session.lanes[lane].push({ t, text });
    session.entries.push(cleanLang ? { t, lane, text, language: cleanLang } : { t, lane, text });
    session.words[lane] += countWords(text);
    session.updatedAtMs = t;
    session.updatedAt = new Date(t).toISOString();
    session.lastPieceAt = t;
    markdownDirty = true;

    queueJournalRecord(session.id, record);
    scheduleMarkdownWrite(false);
    publish(false);
    return true;
  }

  function addSource(text, language = '') {
    return recordPiece('source', text, language);
  }

  function addLane(lane, text) {
    if (lane !== 'lang1' && lane !== 'lang2') return false;
    return recordPiece(lane, text);
  }

  function setLanguages(nextSetup = {}) {
    const lang1 = targetCode(nextSetup.targetLanguage1) || setupLanguages.lang1 || 'en';
    const lang2 = targetCode(nextSetup.targetLanguage2);
    const changed = lang1 !== setupLanguages.lang1 || lang2 !== setupLanguages.lang2;
    setupLanguages = { ...setupLanguages, lang1, lang2 };
    if (!changed || !active) return;
    active.languages = { ...active.languages, lang1, lang2 };
    markdownDirty = true;
    queueJournalRecord(active.id, { type: 'setup', t: now(), languages: { ...active.languages } });
    scheduleMarkdownWrite(false);
    publish(true);
  }

  function updateNotes(notesState) {
    if (disposed || !settings.enabled || !active) return;
    const normalized = normalizeNotesSnapshot(notesState);
    if (!normalized) return;
    const digest = JSON.stringify(normalized);
    if (digest === active.notesDigest) return;
    active.notesDigest = digest;
    active.notes = normalized.notes;
    active.verses = normalized.verses;
    const t = now();
    active.updatedAtMs = t;
    active.updatedAt = new Date(t).toISOString();
    markdownDirty = true;
    queueJournalRecord(active.id, {
      type: 'notes',
      t,
      notes: normalized.notes,
      verses: normalized.verses
    });
    scheduleMarkdownWrite(false);
    publish(true);
  }

  function applySettings(input = {}) {
    settingsChanged = true;
    const previous = settings;
    settings = normalizeTranscriptSettings(input, settings);
    void saveSettings();
    if (previous.enabled && !settings.enabled && active) {
      void finalizeActiveSession();
    } else {
      publish(true);
    }
    return settings;
  }

  function startNewSession() {
    if (disposed) return Promise.resolve();
    const hadActive = Boolean(active);
    const done = finalizeActiveSession();
    if (!hadActive) publish(true);
    return done;
  }

  async function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    clearTimeout(markdownTimer);
    markdownTimer = null;
    const p1 = drainPendingLines();
    let p2 = Promise.resolve();
    if (active && markdownDirty) {
      markdownDirty = false;
      p2 = writeMarkdownSnapshot(cloneSessionForMarkdown(active));
    }
    await Promise.all([p1, p2]);
    await writeChain;
  }

  async function readSessionSummaryFromDisk(id, info) {
    const journalPath = info.jsonl ? resolveInsideDir(info.jsonl) : '';
    const mdPath = info.md ? resolveInsideDir(info.md) : '';
    let sizeBytes = 0;
    let mtimeMs = 0;

    if (journalPath) {
      const st = await fs.stat(journalPath).catch(() => null);
      if (st?.isFile()) {
        sizeBytes += st.size;
        mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      }
    }
    if (mdPath) {
      const st = await fs.stat(mdPath).catch(() => null);
      if (st?.isFile()) {
        sizeBytes += st.size;
        mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      }
    }

    const cacheKey = `${id}:${mtimeMs}:${sizeBytes}`;
    const cached = metadataCache.get(id);
    if (cached && cached.cacheKey === cacheKey) return cached.summary;

    let summary;
    if (journalPath) {
      const raw = await fs.readFile(journalPath, 'utf8');
      const parsed = parseTranscriptJournal(raw, id);
      summary = summarizeSession(parsed, {
        active: false,
        sizeBytes,
        hasMarkdown: Boolean(info.md),
        hasJournal: true
      });
    } else if (mdPath) {
      const raw = await fs.readFile(mdPath, 'utf8');
      const titleLine = raw.split(/\r?\n/).find(line => line.startsWith('# '));
      const startedMs = parseSessionIdTimestamp(id) || mtimeMs;
      const bodyLines = raw.split(/\r?\n/).filter(line => line.trim() && !line.startsWith('#') && !line.startsWith('- **'));
      const previewRaw = bodyLines.join(' ').replace(/\s+/g, ' ').trim();
      summary = {
        id,
        title: titleLine ? titleLine.slice(2).trim() : '',
        startedAt: startedMs ? new Date(startedMs).toISOString() : '',
        updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : '',
        active: false,
        languages: { source: '', lang1: '', lang2: '' },
        words: { source: 0, lang1: 0, lang2: 0, total: countWords(bodyLines.join(' ')) },
        versesCount: 0,
        preview: previewRaw.length > PREVIEW_MAX_CHARS ? `${previewRaw.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…` : previewRaw,
        files: { markdown: info.md, jsonl: '' },
        sizeBytes
      };
    } else {
      return null;
    }

    metadataCache.set(id, { cacheKey, summary });
    return summary;
  }

  async function listSessions() {
    await loaded;
    await writeChain;
    const byId = new Map();

    if (dir) {
      let entries = [];
      try {
        entries = await fs.readdir(dir);
      } catch (error) {
        if (error.code !== 'ENOENT') recordError('directory listing failed', error);
      }
      for (const name of entries) {
        if (name.includes('.tmp.')) continue;
        if (name.endsWith('.jsonl')) {
          const id = name.slice(0, -'.jsonl'.length);
          if (!isValidSessionId(id)) continue;
          const slot = byId.get(id) || { jsonl: '', md: '' };
          slot.jsonl = name;
          byId.set(id, slot);
        } else if (name.endsWith('.md')) {
          const id = name.slice(0, -'.md'.length);
          if (!isValidSessionId(id)) continue;
          const slot = byId.get(id) || { jsonl: '', md: '' };
          slot.md = name;
          byId.set(id, slot);
        }
      }
    }

    const sessions = [];
    for (const [id, info] of byId.entries()) {
      if (active && id === active.id) continue;
      try {
        const summary = await readSessionSummaryFromDisk(id, info);
        if (summary) sessions.push(summary);
      } catch (error) {
        logger.warn?.(`Could not read transcript ${id}: ${error.message}`);
      }
    }

    if (active) {
      let sizeBytes = 0;
      if (dir) {
        for (const ext of ['.jsonl', '.md']) {
          const filePath = resolveInsideDir(`${active.id}${ext}`);
          const st = filePath ? await fs.stat(filePath).catch(() => null) : null;
          if (st?.isFile()) sizeBytes += st.size;
        }
      }
      sessions.push(summarizeSession(active, {
        active: true,
        sizeBytes,
        hasMarkdown: Boolean(dir),
        hasJournal: Boolean(dir)
      }));
    }

    sessions.sort((a, b) => {
      const ta = Date.parse(a.startedAt) || parseSessionIdTimestamp(a.id);
      const tb = Date.parse(b.startedAt) || parseSessionIdTimestamp(b.id);
      if (tb !== ta) return tb - ta;
      return b.id.localeCompare(a.id);
    });

    return {
      enabled: Boolean(settings.enabled),
      available: Boolean(dir),
      directory: dir,
      currentSessionId: active?.id || '',
      lastError,
      sessions
    };
  }

  async function getSession(id, format = 'json') {
    await loaded;
    if (!isValidSessionId(id)) return { error: 'Invalid transcript session ID.', status: 400 };
    const normalizedFormat = String(format || 'json').toLowerCase();
    if (!['json', 'md', 'txt', 'jsonl'].includes(normalizedFormat)) {
      return { error: 'Unsupported transcript format. Use md, txt, json, or jsonl.', status: 400 };
    }

    if (active && active.id === id) {
      await flush();
      if (active && active.id === id) {
        const session = {
          ...cloneSessionForMarkdown(active),
          entries: active.entries.slice()
        };
        if (normalizedFormat === 'md') {
          return { contentType: 'text/markdown; charset=utf-8', ext: 'md', body: formatTranscriptMarkdown(session) };
        }
        if (normalizedFormat === 'txt') {
          return { contentType: 'text/plain; charset=utf-8', ext: 'txt', body: formatTranscriptText(session) };
        }
        if (normalizedFormat === 'jsonl') {
          const journalPath = resolveInsideDir(`${id}.jsonl`);
          if (journalPath) {
            const raw = await fs.readFile(journalPath, 'utf8').catch(() => '');
            return { contentType: 'application/x-ndjson; charset=utf-8', ext: 'jsonl', body: raw };
          }
          const lines = [
            JSON.stringify({ type: 'session', version: 1, id: session.id, startedAt: session.startedAt, languages: session.languages }),
            ...session.entries.map(entry => JSON.stringify({ type: 'piece', ...entry }))
          ];
          return { contentType: 'application/x-ndjson; charset=utf-8', ext: 'jsonl', body: `${lines.join('\n')}\n` };
        }
        return {
          contentType: 'application/json; charset=utf-8',
          ext: 'json',
          body: `${JSON.stringify(buildStructuredTranscriptJson(session), null, 2)}\n`
        };
      }
    }

    await writeChain;
    if (!dir) return { error: 'Transcript not found.', status: 404 };

    const journalPath = resolveInsideDir(`${id}.jsonl`);
    const mdPath = resolveInsideDir(`${id}.md`);
    const rawJournal = journalPath ? await fs.readFile(journalPath, 'utf8').catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err))) : null;

    if (rawJournal !== null) {
      if (normalizedFormat === 'jsonl') {
        return { contentType: 'application/x-ndjson; charset=utf-8', ext: 'jsonl', body: rawJournal };
      }
      const parsed = parseTranscriptJournal(rawJournal, id);
      if (normalizedFormat === 'md') {
        return { contentType: 'text/markdown; charset=utf-8', ext: 'md', body: formatTranscriptMarkdown(parsed) };
      }
      if (normalizedFormat === 'txt') {
        return { contentType: 'text/plain; charset=utf-8', ext: 'txt', body: formatTranscriptText(parsed) };
      }
      return {
        contentType: 'application/json; charset=utf-8',
        ext: 'json',
        body: `${JSON.stringify(buildStructuredTranscriptJson(parsed), null, 2)}\n`
      };
    }

    const rawMd = mdPath ? await fs.readFile(mdPath, 'utf8').catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err))) : null;
    if (rawMd !== null) {
      if (normalizedFormat === 'md') return { contentType: 'text/markdown; charset=utf-8', ext: 'md', body: rawMd };
      if (normalizedFormat === 'txt') return { contentType: 'text/plain; charset=utf-8', ext: 'txt', body: rawMd };
      if (normalizedFormat === 'json') {
        return {
          contentType: 'application/json; charset=utf-8',
          ext: 'json',
          body: `${JSON.stringify({ version: 1, id, markdown: rawMd }, null, 2)}\n`
        };
      }
      return { error: 'Raw journal is not available for this transcript.', status: 404 };
    }

    return { error: 'Transcript not found.', status: 404 };
  }

  async function deleteSession(id) {
    await loaded;
    if (!isValidSessionId(id)) return { error: 'Invalid transcript session ID.', status: 400 };

    let wasActive = false;
    if (active && active.id === id) {
      wasActive = true;
      clearTimeout(flushTimer);
      flushTimer = null;
      clearTimeout(markdownTimer);
      markdownTimer = null;
      if (pendingSessionId === id) {
        pendingLines = [];
        pendingSessionId = '';
      }
      markdownDirty = false;
      active = null;
      publish(true);
    }

    metadataCache.delete(id);
    if (!dir) {
      return wasActive ? { deleted: true, id } : { error: 'Transcript not found.', status: 404 };
    }

    const journalPath = resolveInsideDir(`${id}.jsonl`);
    const mdPath = resolveInsideDir(`${id}.md`);

    let removed = false;
    await enqueueWrite(async () => {
      for (const target of [journalPath, mdPath]) {
        if (!target) continue;
        try {
          await fs.unlink(target);
          removed = true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    });

    if (!removed && !wasActive) return { error: 'Transcript not found.', status: 404 };
    publish(true);
    return { deleted: true, id };
  }

  function summary() {
    return {
      enabled: Boolean(settings.enabled),
      directory: dir,
      activeSessionId: active?.id || '',
      words: active ? (active.words.source + active.words.lang1 + active.words.lang2) : 0,
      lastError
    };
  }

  function dispose() {
    if (disposed) return Promise.resolve();
    disposed = true;
    return flush();
  }

  return {
    loaded,
    addSource,
    addLane,
    setLanguages,
    updateNotes,
    applySettings,
    startNewSession,
    flush,
    listSessions,
    getSession,
    deleteSession,
    snapshot,
    summary,
    dispose
  };
}
