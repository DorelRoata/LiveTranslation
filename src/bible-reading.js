// Follows the preacher (or anyone at the pulpit) reading the Bible aloud. The
// words heard, Google's transcript of the spoken language, are compared three
// words at a time with that language's Bible, so the screens can show the
// verse being read now. On the 2026-10-04 service the readers followed
// Cornilescu nearly word for word, and the follower tracked 1 Corinthians
// 11:23-29, Mark 15:22-26 and Psalms 50:1-51:19 verse by verse.

const WINDOW_WORDS = 8;
// Three-word groups a verse must share with the last eight words heard:
// 2 of 6 (four matching words) advances directly to the immediate next verse
// during an active reading; 3 of 6 (five words) starts or jumps within a chapter.
export const NEXT_SCORE = 2;
export const MIN_SCORE = 3;
// Away from what was announced (or nothing announced), nearly all of them.
export const FAR_SCORE = 5;

// Spellings that differ between Google's transcript and the Bible edition.
const SAME_WORD = new Map([
  ['iisus', 'isus'],
  ['sint', 'sunt'],
  ['sintem', 'suntem'],
  ['sinteti', 'sunteti']
]);

// Lowercase words without accents. Romanian â and î are the same sound, and
// Cornilescu 1924 writes "cînd" where Google writes "când".
export function matchWords(text) {
  return String(text || '')
    .replace(/â/g, 'î')
    .replace(/Â/g, 'Î')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(word => SAME_WORD.get(word) || word);
}

// 32-bit FNV-1a of a contiguous slice of normalized words.
function hashWords(words, start = 0, length = words.length) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < length; i++) {
    if (i > 0) {
      hash ^= 32;
      hash = Math.imul(hash, 0x01000193);
    }
    const word = words[start + i];
    for (let j = 0; j < word.length; j++) {
      hash ^= word.charCodeAt(j);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return hash >>> 0;
}

function gramHashes(words) {
  const hashes = [];
  for (let i = 0; i + 2 < words.length; i++) hashes.push(hashWords(words, i, 3));
  return hashes;
}

function latestPhraseEnd(recent, len, targetHash) {
  if (!len || len > recent.length) return -1;
  for (let i = recent.length - len; i >= 0; i--) {
    if (hashWords(recent, i, len) === targetHash) return i + len;
  }
  return -1;
}

// A compact index of verses ({ book, chapter, verse, text }, in Bible order),
// grouped by the top 16 bits of each hash. The whole Romanian Bible is about
// 6 MB this way. Built off the main thread for the full Bible.
export function buildReadingIndex(entries) {
  const count = entries.length;
  const books = new Uint8Array(count);
  const chapters = new Uint8Array(count);
  const verses = new Uint8Array(count);
  const shortHashes = new Uint32Array(count);
  const shortLens = new Uint8Array(count);
  const pairHashes = [];
  const pairIds = [];
  entries.forEach((entry, id) => {
    books[id] = entry.book;
    chapters[id] = entry.chapter;
    verses[id] = entry.verse;
    const words = matchWords(entry.text);
    if (words.length >= 2 && words.length <= 4) {
      shortHashes[id] = hashWords(words, 0, words.length);
      shortLens[id] = words.length;
    }
    for (const hash of new Set(gramHashes(words))) {
      pairHashes.push(hash);
      pairIds.push(id);
    }
  });
  const offsets = new Uint32Array(65537);
  for (const hash of pairHashes) offsets[(hash >>> 16) + 1]++;
  for (let i = 1; i < offsets.length; i++) offsets[i] += offsets[i - 1];
  const fill = offsets.slice(0, 65536);
  const hashes = new Uint32Array(pairHashes.length);
  const ids = new Uint32Array(pairHashes.length);
  pairHashes.forEach((hash, i) => {
    const slot = fill[hash >>> 16]++;
    hashes[slot] = hash;
    ids[slot] = pairIds[i];
  });
  return { count, books, chapters, verses, shortHashes, shortLens, offsets, hashes, ids };
}

export function readingIndexBuffers(index) {
  return [index.books, index.chapters, index.verses, index.shortHashes, index.shortLens, index.offsets, index.hashes, index.ids]
    .filter(Boolean)
    .map(array => array.buffer);
}

export function verseAt(index, id) {
  return { book: index.books[id], chapter: index.chapters[id], verse: index.verses[id] };
}

// Keeps the last few words heard and scores the verses they could come from.
export function createReadingFollower() {
  let recent = [];

  return {
    push(text) {
      recent = recent.concat(matchWords(text)).slice(-WINDOW_WORDS);
    },
    reset() {
      recent = [];
    },
    // Verses sharing at least MIN_SCORE groups with the words just heard,
    // best first: [{ id, score }]. When continuing an active reading (or
    // reading consecutive short verses in an announced chapter), 2–4 word
    // verses that cannot yield 3 trigrams are matched by exact phrase.
    candidates(index, { current = -1, inMentionedChapter = null } = {}) {
      const scores = new Map();
      for (const hash of new Set(gramHashes(recent))) {
        const bucket = hash >>> 16;
        for (let i = index.offsets[bucket]; i < index.offsets[bucket + 1]; i++) {
          if (index.hashes[i] === hash) scores.set(index.ids[i], (scores.get(index.ids[i]) || 0) + 1);
        }
      }
      if (index.shortLens && index.shortHashes) {
        if (current >= 0) {
          const currentScore = scores.get(current) || 0;
          for (const offset of [1, 2]) {
            const id = current + offset;
            if (id >= index.count || index.books[id] !== index.books[current]) continue;
            const len = index.shortLens[id];
            if (!len) continue;
            const end = latestPhraseEnd(recent, len, index.shortHashes[id]);
            if (end < 0) continue;
            // If this short next verse was just spoken at the tail of the buffer,
            // let it advance cleanly ahead of lingering trigrams from `current`.
            const boost = offset === 1 && end >= recent.length - 1 ? Math.max(MIN_SCORE, currentScore + 1) : MIN_SCORE;
            if ((scores.get(id) || 0) < boost) scores.set(id, boost);
          }
        } else if (typeof inMentionedChapter === 'function' && recent.length >= 5) {
          for (let id = 0; id + 1 < index.count; id++) {
            const len1 = index.shortLens[id];
            const len2 = index.shortLens[id + 1];
            if (!len1 || !len2 || len1 + len2 < 5 || len1 + len2 > recent.length) continue;
            if (index.books[id] !== index.books[id + 1] || index.chapters[id] !== index.chapters[id + 1]) continue;
            if (!inMentionedChapter(id)) continue;
            for (let i = 0; i <= recent.length - (len1 + len2); i++) {
              if (hashWords(recent, i, len1) === index.shortHashes[id]
                && hashWords(recent, i + len1, len2) === index.shortHashes[id + 1]) {
                if ((scores.get(id + 1) || 0) < MIN_SCORE) scores.set(id + 1, MIN_SCORE);
                break;
              }
            }
          }
        }
      }
      const nextId = current >= 0 && current + 1 < index.count && index.books[current + 1] === index.books[current]
        ? current + 1
        : -1;
      const result = [];
      for (const [id, score] of scores) {
        const min = id === nextId ? NEXT_SCORE : MIN_SCORE;
        if (score >= min) result.push({ id, score });
      }
      return result.sort((a, b) => b.score - a.score || a.id - b.id);
    }
  };
}

// Picks the verse being read. need(id) gives { score, tier }: the score that
// verse needs, and how expected it is (0 continues the reading or lies in a
// chapter just named, 1 is elsewhere in a book just named, 2 is anywhere).
// A more expected verse wins over a better-scoring one: the Gospels and
// 1 Corinthians 11 tell the Lord's Supper in nearly the same words, and the
// passage announced is the one being read. On a tie the reader has most
// likely moved on to the next verse.
export function chooseReadingVerse(candidates, { need = () => ({ score: MIN_SCORE, tier: 0 }), current = -1 } = {}) {
  let best = null;
  for (const candidate of candidates) {
    const { score, tier } = need(candidate.id);
    if (candidate.score < score) continue;
    const entry = { ...candidate, tier };
    if (!best || entry.tier < best.tier || (entry.tier === best.tier && (entry.score > best.score
      || (entry.score === best.score && rank(entry.id, current) < rank(best.id, current))))) {
      best = entry;
    }
  }
  return best;
}

function rank(id, current) {
  if (current < 0) return id;
  if (id === current + 1) return -2;
  if (id === current) return -1;
  return Math.abs(id - current);
}
