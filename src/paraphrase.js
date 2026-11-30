// Live subtitle paraphrasing: shared prompt builder, 4-level presets, buffer
// flush rules, and response cleaner used by both the server (which calls
// Gemini Flash-Lite) and the operator dashboard (which renders the controls).
import { countWords, getLanguageName } from './system-setup.js';

// Ordered from fastest latest Flash-Lite to full Flash fallback.
// Gemini 3.5+ / 3.8+ deprecate sampling parameters (temperature, topP, topK),
// so generationConfig intentionally omits them and relies on explicit rules.
export const PARAPHRASE_MODELS = Object.freeze([
  Object.freeze({ id: 'gemini-flash-lite-latest', thinking: Object.freeze({ thinkingLevel: 'minimal' }) }),
  Object.freeze({ id: 'gemini-3.5-flash-lite', thinking: Object.freeze({ thinkingLevel: 'minimal' }) }),
  Object.freeze({ id: 'gemini-3.1-flash-lite', thinking: Object.freeze({ thinkingLevel: 'minimal' }) }),
  Object.freeze({ id: 'gemini-3.8-flash', thinking: Object.freeze({ thinkingLevel: 'low' }) }),
  Object.freeze({ id: 'gemini-flash-latest', thinking: Object.freeze({ thinkingLevel: 'low' }) })
]);

export const PARAPHRASE_TONES = Object.freeze(['church', 'general']);

export const PARAPHRASE_LEVELS = Object.freeze({
  1: Object.freeze({
    level: 1,
    label: 'Light Polish',
    shortLabel: 'Light',
    delayHint: '~1–2 s',
    description: 'Fixes stutters, false starts, broken grammar, and mumble glitches while keeping the speaker’s exact structure.',
    minSentenceWords: 4,
    clauseWords: 10,
    maxWords: 22,
    pauseMs: 1100,
    maxWaitMs: 3500,
    rules: [
      '- Make minimal edits only: fix stutters, false starts, accidental word repetitions, broken grammar, punctuation, and obvious literal-translation or mumble glitches.',
      '- Keep the speaker\'s original sentence structure, phrasing, and full level of detail.',
      '- Do not summarize, condense, or change stylistic choices unless needed for basic readability.'
    ].join('\n')
  }),
  2: Object.freeze({
    level: 2,
    label: 'Natural Flow',
    shortLabel: 'Natural',
    delayHint: '~2–3 s',
    description: 'Smooths tangled or awkward literal phrasing into clear, natural spoken sentences while keeping all details.',
    minSentenceWords: 5,
    clauseWords: 14,
    maxWords: 28,
    pauseMs: 1300,
    maxWaitMs: 4200,
    rules: [
      '- Rewrite tangled, run-on, or awkward literal clauses into smooth, natural spoken sentences in the target language.',
      '- Clean up mid-sentence restarts, verbal clutter, and clunky word-for-word idioms so the audience can read effortlessly on screen.',
      '- Keep all meaningful ideas, emphasis, and details from the speaker without adding or dropping substantive points.'
    ].join('\n')
  }),
  3: Object.freeze({
    level: 3,
    label: 'Clear Meaning',
    shortLabel: 'Clear',
    delayHint: '~3–4 s',
    description: 'Reconstructs mumbled or fragmented thoughts into clear, complete sentences using recent context and original speech.',
    minSentenceWords: 6,
    clauseWords: 18,
    maxWords: 32,
    pauseMs: 1500,
    maxWaitMs: 4800,
    rules: [
      '- Reconstruct heavily mumbled, fragmented, or disjointed speech into clear, complete, easy-to-follow sentences.',
      '- Use already_shown and source_speech to reconnect broken clauses and resolve unclear pronouns or half-finished phrases.',
      '- Trim circular phrasing and verbal filler while keeping every core point the speaker is communicating. Never invent content.'
    ].join('\n')
  }),
  4: Object.freeze({
    level: 4,
    label: 'Simple & Concise',
    shortLabel: 'Simple',
    delayHint: '~3–5 s',
    description: 'Distills rambling or heavily mumbled speech into short, plain, easy-to-read sentences without inventing ideas.',
    minSentenceWords: 7,
    clauseWords: 22,
    maxWords: 38,
    pauseMs: 1700,
    maxWaitMs: 5500,
    rules: [
      '- Distill rambling, heavily mumbled, or poorly structured speech into short, plain, direct sentences optimized for quick reading on a sanctuary or event screen.',
      '- Prefer simple everyday vocabulary and crisp sentence boundaries over long multi-clause sentences.',
      '- Capture the speaker\'s core intended takeaway faithfully—prioritize clarity and readability, but NEVER add ideas, claims, or details the speaker did not express.'
    ].join('\n')
  })
});

// Always off on startup and at the start of each new session.
export const DEFAULT_PARAPHRASE_SETTINGS = Object.freeze({
  enabled: false,
  level: 2,
  tone: 'church'
});

const MAX_ALREADY_SHOWN_CHARS = 280;
const MAX_SOURCE_CHARS = 650;
const MAX_RAW_CHUNK_CHARS = 1200;
const OVERLAP_TAIL_WORDS = 10;

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const CLOSING_PUNCTUATION = /^[,.;:!?…)\]}"'”’»。、，！？；：]/u;
const SENTENCE_END = /[.?!…。？！]["'”’»)\]]*\s*$/u;
const CLAUSE_END = /[,;:—–…，；：、]["'”’»)\]]*\s*$/u;

export function normalizeParaphraseLevel(value, fallback = DEFAULT_PARAPHRASE_SETTINGS.level) {
  const num = Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 4) return num;
  return fallback;
}

export function normalizeParaphraseTone(value, fallback = DEFAULT_PARAPHRASE_SETTINGS.tone) {
  return PARAPHRASE_TONES.includes(value) ? value : fallback;
}

export function normalizeParaphraseSettings(input = {}, base = DEFAULT_PARAPHRASE_SETTINGS) {
  const safeBase = {
    enabled: Boolean(base?.enabled),
    level: normalizeParaphraseLevel(base?.level, DEFAULT_PARAPHRASE_SETTINGS.level),
    tone: normalizeParaphraseTone(base?.tone, DEFAULT_PARAPHRASE_SETTINGS.tone)
  };
  const next = { ...safeBase };
  if (typeof input?.enabled === 'boolean') next.enabled = input.enabled;
  if (input?.level !== undefined) next.level = normalizeParaphraseLevel(input.level, safeBase.level);
  if (input?.tone !== undefined) next.tone = normalizeParaphraseTone(input.tone, safeBase.tone);
  return next;
}

// Saved to disk so the operator keeps their preferred slider stop and style,
// while `enabled` always boots Off.
export function persistedParaphrasePreferences(settings = DEFAULT_PARAPHRASE_SETTINGS) {
  const normalized = normalizeParaphraseSettings(settings);
  return {
    level: normalized.level,
    tone: normalized.tone
  };
}

export function getParaphraseLevelSpec(level) {
  return PARAPHRASE_LEVELS[normalizeParaphraseLevel(level)];
}

export function effectiveWordCount(text) {
  if (typeof text !== 'string') return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const spaced = countWords(trimmed);
  if (!UNSPACED_SCRIPT.test(trimmed)) return spaced;
  const compactChars = trimmed.replace(/\s+/g, '').length;
  return Math.max(spaced, Math.ceil(compactChars / 3));
}

// Decides whether a buffered translation chunk is ready to send to Flash-Lite.
// Returns a flush reason string, or '' to keep accumulating.
export function shouldFlushParaphraseBuffer({
  text = '',
  words,
  ageMs = 0,
  idleMs = 0,
  level = DEFAULT_PARAPHRASE_SETTINGS.level
} = {}) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return '';
  const count = Number.isFinite(words) ? words : effectiveWordCount(trimmed);
  const spec = getParaphraseLevelSpec(level);

  if (count >= spec.maxWords) return 'max-words';
  if (ageMs >= spec.maxWaitMs) return 'max-wait';
  if (SENTENCE_END.test(trimmed) && count >= spec.minSentenceWords) return 'sentence';
  if (CLAUSE_END.test(trimmed) && count >= spec.clauseWords) return 'clause';
  if (idleMs >= spec.pauseMs) return 'pause';
  return '';
}

function tailWindow(text, maxChars) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const cut = trimmed.slice(trimmed.length - maxChars);
  const boundary = cut.search(/\s/);
  return (boundary === -1 ? cut : cut.slice(boundary + 1)).trim();
}

function domainInstruction(tone, targetName) {
  if (tone === 'general') {
    return `Maintain a clear, natural spoken tone that matches the speaker's level of formality in ${targetName}.`;
  }
  return `Maintain a warm, respectful, reverent tone suitable for a church service. Use natural, standard biblical and theological terminology in ${targetName}.`;
}

export function buildParaphraseSystemInstruction({
  targetLanguageCode = 'en',
  level = DEFAULT_PARAPHRASE_SETTINGS.level,
  tone = DEFAULT_PARAPHRASE_SETTINGS.tone
} = {}) {
  const spec = getParaphraseLevelSpec(level);
  const safeTone = normalizeParaphraseTone(tone);
  const targetName = getLanguageName(targetLanguageCode, targetLanguageCode || 'English');

  return `You are a live subtitle editor for real-time speech translation.
Your task is to transform a raw, literal machine-translated speech segment into clean, readable subtitles in ${targetName} when the speaker is mumbling, speaking unclearly, restarting sentences, or lacking clear structure.

You receive three fields:
- already_shown: The last 1–2 sentences ALREADY displayed on screen. Read-only context for continuity, pronouns, tense, and topic.
- source_speech: Recent automatic speech recognition in the speaker's original language (may contain mumbled or misheard words).
- raw_translation: The new machine-translated segment to edit and output now.

HARD RULES (NEVER VIOLATE):
1. Strict grounding: Express ONLY ideas supported by raw_translation and source_speech. Never invent facts, stories, names, numbers, dates, Scripture references, or doctrine.
2. Seamless continuation only: Never repeat words or clauses already present at the end of already_shown. Output ONLY the new continuation text.
3. Preserve meaning and polarity: Never flip negations ("not", "never"), conditions ("if", "unless"), or turn a question into a statement (or vice versa).
4. Handle mumbling honestly: Use source_speech and already_shown to resolve garbled or mistranslated words when the intended meaning is clearly supported. If a fragment is genuinely unintelligible and cannot be safely inferred, omit only the unintelligible noise and preserve the clear parts—never guess or fabricate.
5. Protect Scripture, names, and numbers: Keep Bible book/chapter/verse references, quoted Scripture, proper nouns, and numbers accurate. Do not loosely paraphrase direct Bible quotes.
6. Tone & domain: ${domainInstruction(safeTone, targetName)}
7. Subtitle text only: Write strictly in ${targetName}. Output no commentary, no framing ("The speaker says…"), no brackets like [inaudible], and no wrapping quotes. If raw_translation contains only hesitation fillers or repeats already_shown with no new meaning, return "".

PARAPHRASING LEVEL: ${spec.label} (Level ${spec.level} of 4)
${spec.rules}`;
}

export function buildParaphraseRequest({
  targetLanguageCode = 'en',
  sourceLanguageCode = '',
  alreadyShown = '',
  sourceSpeech = '',
  rawTranslation = '',
  level = DEFAULT_PARAPHRASE_SETTINGS.level,
  tone = DEFAULT_PARAPHRASE_SETTINGS.tone
} = {}) {
  const targetCode = String(targetLanguageCode || 'en').trim() || 'en';
  const targetName = getLanguageName(targetCode, targetCode);
  const sourceCode = String(sourceLanguageCode || '').trim();
  const sourceName = sourceCode && sourceCode !== 'auto'
    ? `${getLanguageName(sourceCode, sourceCode)} (${sourceCode})`
    : 'Auto-detected';

  const sections = [
    `Target language: ${targetName} (${targetCode})\nSource language: ${sourceName}`
  ];
  const shown = tailWindow(alreadyShown, MAX_ALREADY_SHOWN_CHARS);
  if (shown) sections.push(`already_shown (DO NOT REPEAT):\n${shown}`);
  const source = tailWindow(sourceSpeech, MAX_SOURCE_CHARS);
  if (source) sections.push(`source_speech (recent original-language transcript):\n${source}`);
  const raw = tailWindow(rawTranslation, MAX_RAW_CHUNK_CHARS);
  sections.push(`raw_translation (rewrite ONLY this segment):\n${raw}`);

  return {
    systemInstruction: {
      parts: [{ text: buildParaphraseSystemInstruction({ targetLanguageCode: targetCode, level, tone }) }]
    },
    contents: [{ role: 'user', parts: [{ text: sections.join('\n\n') }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' }
        },
        required: ['text']
      }
    }
  };
}

export function parseParaphraseResponse(raw) {
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') return raw.text;
  if (typeof raw !== 'string') throw new Error('Paraphrase response was empty.');
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed.text !== 'string') {
    throw new Error('Paraphrase JSON did not contain a text string.');
  }
  return parsed.text;
}

function bareWord(word) {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

function needsJoinSpace(previousText, nextText) {
  if (!previousText || /\s$/.test(previousText) || !nextText) return false;
  if (CLOSING_PUNCTUATION.test(nextText)) return false;
  if (UNSPACED_SCRIPT.test(previousText[previousText.length - 1]) || UNSPACED_SCRIPT.test(nextText[0])) return false;
  return true;
}

// Drops accidental echo if the model repeats the tail of `alreadyShown`.
function stripLeadingEcho(alreadyShown, body) {
  if (!alreadyShown || !body) return body;
  if (UNSPACED_SCRIPT.test(body)) return body;
  const tailWords = alreadyShown.trim().split(/\s+/).slice(-OVERLAP_TAIL_WORDS).map(bareWord).filter(Boolean);
  const words = body.split(/\s+/);
  const bare = words.map(bareWord);
  if (!tailWords.length || !bare.length) return body;

  // Match the longest suffix of tailWords equal to a prefix of bare.
  const maxOverlap = Math.min(tailWords.length, bare.length);
  for (let len = maxOverlap; len >= 1; len--) {
    let matches = true;
    for (let i = 0; i < len; i++) {
      if (!bare[i] || tailWords[tailWords.length - len + i] !== bare[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      // Never strip a single short function word ("the", "and", "God").
      if (len === 1 && bare[0].length < 6) return body;
      return words.slice(len).join(' ').trim();
    }
  }
  return body;
}

export function formatParaphrasedAddition(alreadyShown = '', rewritten = '', rawChunk = '') {
  if (typeof rewritten !== 'string') return '';
  let body = rewritten.replace(/\s+/g, ' ').trim();
  if (!body) return '';

  // Strip accidental wrapping quotes added by the model unless the raw text itself was quoted.
  const rawTrimmed = typeof rawChunk === 'string' ? rawChunk.trim() : '';
  const rawWasQuoted = /^["“].*["”]$/.test(rawTrimmed);
  if (!rawWasQuoted && body.length >= 2 && ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith('“') && body.endsWith('”')))) {
    body = body.slice(1, -1).trim();
  }
  if (!body) return '';

  const previous = typeof alreadyShown === 'string' ? alreadyShown : '';
  body = stripLeadingEcho(previous, body);
  if (!body) return '';
  if (!previous.trim()) return body;

  return `${needsJoinSpace(previous, body) ? ' ' : ''}${body}`;
}

// Rejects runaway/hallucinated expansions (e.g. a paragraph invented from a
// few mumbled words) while leaving generous headroom for clarifying short lines.
export function isParaphraseLengthSafe(rawChunk = '', rewritten = '') {
  const cleanOut = typeof rewritten === 'string' ? rewritten.replace(/\s+/g, ' ').trim() : '';
  if (!cleanOut) return true;
  const cleanRaw = typeof rawChunk === 'string' ? rawChunk.replace(/\s+/g, ' ').trim() : '';
  if (!cleanRaw) return false;
  const maxAllowed = Math.max(Math.ceil(cleanRaw.length * 2.5), 160);
  return cleanOut.length <= maxAllowed;
}

