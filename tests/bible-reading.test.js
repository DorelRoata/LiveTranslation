import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildReadingIndex, createReadingFollower, matchWords, readingIndexBuffers, verseAt } from '../src/bible-reading.js';
import { createMessageNotes } from '../server-message-notes.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/readings-2026-10-04.json', import.meta.url), 'utf8'));
const index = buildReadingIndex(fixture.bible);

test('words are compared without accents, punctuation or spelling differences', () => {
  assert.deepEqual(matchWords('Hristos m-a trimis, nu să botez'), ['hristos', 'm', 'a', 'trimis', 'nu', 'sa', 'botez']);
  assert.deepEqual(matchWords('păşuni când cînd ţie ție'), ['pasuni', 'cind', 'cind', 'tie', 'tie']);
  assert.deepEqual(matchWords('Iisus'), matchWords('Isus'));
});

test('the index finds the verse a few words come from', () => {
  const follower = createReadingFollower();
  follower.push('Zidește în mine o inimă curată, Dumnezeule');
  const [best] = follower.candidates(index);
  assert.deepEqual(verseAt(index, best.id), { book: 19, chapter: 51, verse: 10 });
});

// Runs the recorded pieces through the real notes engine and returns the
// verses the screens showed while following, in order.
async function replay(t, reading, customIndex = index) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let clock = 1_000_000;
  const shown = [];
  let lastSnapshot = null;
  const engine = createMessageNotes({
    now: () => clock,
    search: { get: () => customIndex, dispose() {} },
    bible: {
      async labelFor(ref) {
        return `${ref.chapter}:${ref.verseStart}`;
      },
      async lookupPassage(ref) {
        return { label: `${ref.chapter}:${ref.verseStart}`, version: 'TEST', verses: [], truncated: false };
      }
    },
    broadcast: ({ state }) => {
      lastSnapshot = state;
      const label = state.verse?.following ? `${state.verse.ref.chapter}:${state.verse.ref.verseStart}` : '';
      if (label && shown[shown.length - 1] !== label) shown.push(label);
    },
    logger: { warn() {} }
  });
  t.after(() => engine.dispose());
  engine.setLanguages({ targetLanguage1: 'en', targetLanguage2: 'none' });
  let last = reading.pieces[0]?.t ?? 0;
  for (const piece of reading.pieces) {
    clock += Math.max(0, piece.t - last);
    t.mock.timers.tick(Math.max(0, piece.t - last));
    last = piece.t;
    engine.addSource(piece.text, piece.language);
    await new Promise(resolve => setImmediate(resolve));
  }
  return Object.assign(shown, { lastSnapshot });
}

test('a reading announced by name is followed verse by verse (1 Corinthians 11:23-29)', async t => {
  const reading = fixture.readings.find(item => item.name.startsWith('1 Corinthians'));
  assert.deepEqual([...await replay(t, reading)], reading.expected);
});

test('a reading whose chapter was misheard is still followed (Mark 15 heard as "Marcu 13")', async t => {
  const reading = fixture.readings.find(item => item.name.startsWith('Mark'));
  assert.deepEqual([...await replay(t, reading)], reading.expected);
});

test('an unannounced reading is followed after it is confirmed, in order, across chapters (Psalms 50-51)', async t => {
  const reading = fixture.readings.find(item => item.name.startsWith('Psalms'));
  const shown = await replay(t, reading);
  const order = shown.map(label => {
    const [chapter, verse] = label.split(':').map(Number);
    return chapter * 1000 + verse;
  });
  assert.equal(shown.length, 42, `followed all 42 verses (${shown.length})`);
  assert.ok(order.every((value, i) => i === 0 || value > order[i - 1]), `never went back: ${shown.join(' ')}`);
  assert.equal(shown[0], '50:1');
  assert.ok(shown.includes('50:2') && shown.includes('50:14') && shown.includes('50:19') && shown.includes('50:20'));
  assert.equal(shown[shown.length - 1], '51:19');
});

test('preaching that only mentions these chapters does not start a reading', async t => {
  const sermon = JSON.parse(readFileSync(new URL('./fixtures/sermon-2026-10-04-ro.json', import.meta.url), 'utf8'));
  const shown = await replay(t, { pieces: sermon.pieces.map(piece => ({ ...piece, language: 'ro' })) });
  assert.deepEqual([...shown], []);
});

test('short 2–4 word verses are followed during an active reading and after announcing the chapter, without triggering unannounced', async t => {
  const shortIndex = buildReadingIndex([
    { book: 52, chapter: 5, verse: 15, text: 'Luați seama ca nimeni să nu întoarcă altuia rău pentru rău.' },
    { book: 52, chapter: 5, verse: 16, text: 'Bucurați-vă întotdeauna.' },
    { book: 52, chapter: 5, verse: 17, text: 'Rugați-vă neîncetat.' },
    { book: 52, chapter: 5, verse: 18, text: 'Mulțumiți lui Dumnezeu pentru toate lucrurile căci aceasta este voia lui Dumnezeu.' },
    { book: 52, chapter: 5, verse: 19, text: 'Nu stingeți Duhul.' },
    { book: 52, chapter: 5, verse: 20, text: 'Nu disprețuiți prorociile.' },
    { book: 43, chapter: 11, verse: 34, text: 'Și a zis unde l-ați pus Doamne vino și vezi i-au răspuns ei.' },
    { book: 43, chapter: 11, verse: 35, text: 'Isus plângea.' }
  ]);
  const buffers = readingIndexBuffers(shortIndex);
  assert.equal(buffers.length, 8, 'all typed arrays including shortHashes and shortLens transfer from worker');
  assert.ok(buffers.includes(shortIndex.shortHashes.buffer));
  assert.ok(buffers.includes(shortIndex.shortLens.buffer));

  // Continuing through short verses (3 words, 2 words) during an active reading.
  await t.test('continues through short verses during an active reading and highlights listKey', async st => {
    const activeRun = await replay(st, {
      pieces: [
        { t: 0, text: '1 Tesaloniceni capitolul 5 ', language: 'ro' },
        { t: 1000, text: 'Luați seama ca nimeni să nu întoarcă altuia rău pentru rău. ', language: 'ro' },
        { t: 2500, text: 'Bucurați-vă întotdeauna. ', language: 'ro' },
        { t: 4000, text: 'Rugați-vă neîncetat. ', language: 'ro' },
        { t: 5500, text: 'Mulțumiți lui Dumnezeu pentru toate lucrurile căci aceasta este voia lui Dumnezeu. ', language: 'ro' },
        { t: 7500, text: 'Nu stingeți Duhul. ', language: 'ro' },
        { t: 9000, text: 'Nu disprețuiți prorociile. ', language: 'ro' }
      ]
    }, shortIndex);
    assert.deepEqual([...activeRun], ['5:15', '5:16', '5:17', '5:18', '5:19', '5:20']);
    const listedKeys = activeRun.lastSnapshot.verses.map(item => item.key);
    assert.ok(listedKeys.includes(activeRun.lastSnapshot.verse.listKey), 'listKey highlights the reading range chip');
  });

  // 2-word verse ("Isus plângea.") advances immediately after v34 even while v34 trigrams remain in buffer.
  await t.test('advances onto a 2-word verse during an active reading', async st => {
    const johnRun = await replay(st, {
      pieces: [
        { t: 0, text: 'Ioan capitolul 11 ', language: 'ro' },
        { t: 1000, text: 'Și a zis unde l-ați pus Doamne vino și vezi i-au răspuns ei. ', language: 'ro' },
        { t: 2500, text: 'Isus plângea. ', language: 'ro' }
      ]
    }, shortIndex);
    assert.deepEqual([...johnRun], ['11:34', '11:35']);
  });

  // Starting directly on two consecutive short verses after announcing the chapter works.
  await t.test('starts on consecutive short verses in an announced chapter', async st => {
    const startShort = await replay(st, {
      pieces: [
        { t: 0, text: '1 Tesaloniceni capitolul 5 ', language: 'ro' },
        { t: 1000, text: 'Bucurați-vă întotdeauna. Rugați-vă neîncetat. ', language: 'ro' }
      ]
    }, shortIndex);
    assert.deepEqual([...startShort], ['5:17']);
  });

  // Unannounced short phrases during normal preaching never trigger a false reading.
  await t.test('does not trigger on unannounced short phrases during preaching', async st => {
    const unannounced = await replay(st, {
      pieces: [
        { t: 0, text: 'Fraților, bucurați-vă întotdeauna în Domnul și Isus plângea cu noi. ', language: 'ro' },
        { t: 2000, text: 'Rugați-vă neîncetat și nu stingeți Duhul în biserică. ', language: 'ro' }
      ]
    }, shortIndex);
    assert.deepEqual([...unannounced], []);
  });
});

test('read-along pre-fetches announced and upcoming chapters and throttles same-verse broadcasts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let clock = 1_000_000;
  const lookups = [];
  let broadcasts = 0;
  const engine = createMessageNotes({
    now: () => clock,
    search: { get: () => index, dispose() {} },
    bible: {
      async labelFor(ref) {
        return `${ref.chapter}:${ref.verseStart}`;
      },
      async lookupPassage(ref, code) {
        lookups.push(`${code}:${ref.book}.${ref.chapter}.${ref.verseStart}`);
        return { label: `${ref.chapter}:${ref.verseStart}`, version: 'TEST', verses: [], truncated: false };
      }
    },
    broadcast: () => {
      broadcasts += 1;
    },
    logger: { warn() {} }
  });
  t.after(() => engine.dispose());
  engine.setLanguages({ targetLanguage1: 'en', targetLanguage2: 'none' });

  // Announcing a bare chapter pre-fetches it before reading begins.
  engine.addSource('Deschideți la Psalmul 50 ', 'ro');
  clock += 2000;
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(lookups.includes('en:19.50.1'), 'announced chapter 50 is pre-fetched in background');

  // Nearing the end of Psalm 50 (verse 21 of 23) pre-fetches Psalm 51 ahead of the chapter boundary.
  engine.addSource('Iată ce ai făcut și eu am tăcut ți ai închipuit că eu sunt ca tine ', 'ro');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(lookups.includes('en:19.51.1'), 'next chapter 51 is pre-fetched near the end of chapter 50');

  // Staying on the same verse across rapid 1 s chunks does not spam broadcasts.
  const broadcastsBefore = broadcasts;
  for (let i = 0; i < 4; i++) {
    clock += 900;
    t.mock.timers.tick(900);
    engine.addSource('și eu am tăcut ți ai închipuit ', 'ro');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(broadcasts, broadcastsBefore, 'same-verse pieces within 5 s throttle window avoid redundant broadcasts');

  // Once 5 s elapses on the same verse, extendVerse refreshes the countdown.
  clock += 2000;
  t.mock.timers.tick(2000);
  engine.addSource('și eu am tăcut ți ai închipuit ', 'ro');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(broadcasts, broadcastsBefore + 1, 'same-verse timer extends after 5 s');
});
