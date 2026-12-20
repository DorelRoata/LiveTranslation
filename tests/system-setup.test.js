import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSystemSetup,
  countWords,
  getLanguageName,
  normalizeSubtitleFont,
  normalizeSubtitleFullScreen,
  normalizeSubtitleLineCount,
  normalizeSubtitlePauseFade,
  normalizeSubtitleTextSize
} from '../src/system-setup.js';

test('maps language codes to operator-facing names', () => {
  assert.equal(getLanguageName('en'), 'English');
  assert.equal(getLanguageName('zh-Hans'), 'Chinese (Simplified)');
  assert.equal(getLanguageName('none', 'Disabled'), 'Disabled');
});

test('setup payload is the source of truth for projector, OBS, and dashboard', () => {
  const setup = buildSystemSetup({
    targetLanguage1: 'en',
    targetLanguage2: 'ro',
    subtitlePacing: 'live',
    obsLanguage: 'lang1'
  });

  assert.equal(setup.isDual, true);
  assert.equal(setup.targetLanguageName1, 'English');
  assert.equal(setup.targetLanguageName2, 'Romanian');
  assert.equal(setup.subtitlePacing, 'live');
  assert.equal(setup.obsLanguage, 'lang1');
  assert.equal(setup.subtitleLineCount, 3);
  assert.equal(setup.subtitleTextSize, 'lg');
  assert.equal(setup.subtitleFont, 'outfit');
  assert.equal(setup.subtitleFullScreen, false);
  assert.equal(setup.subtitlePauseFade, 'off');
});

test('subtitle line count, text size, font, full-screen, and pause-fade keep valid values and normalize invalid ones', () => {
  for (const lines of [2, 3, 4, 5]) {
    assert.equal(normalizeSubtitleLineCount(lines), lines);
    assert.equal(buildSystemSetup({ subtitleLineCount: lines }).subtitleLineCount, lines);
  }
  for (const invalid of [1, 6, 0, null, 'abc']) {
    assert.equal(normalizeSubtitleLineCount(invalid), 3);
  }

  for (const size of ['sm', 'md', 'lg', 'xl', '2xl']) {
    assert.equal(normalizeSubtitleTextSize(size), size);
    assert.equal(buildSystemSetup({ subtitleTextSize: size }).subtitleTextSize, size);
  }
  for (const invalid of ['xs', '3xl', 'xxl', '', null]) {
    assert.equal(normalizeSubtitleTextSize(invalid), 'lg');
  }

  for (const font of ['outfit', 'arial', 'hyperlegible', 'condensed', 'sans', 'serif']) {
    assert.equal(normalizeSubtitleFont(font), font);
    assert.equal(buildSystemSetup({ subtitleFont: font }).subtitleFont, font);
  }
  for (const invalid of ['comic', '', null]) {
    assert.equal(normalizeSubtitleFont(invalid), 'outfit');
  }

  assert.equal(normalizeSubtitleFullScreen(true), true);
  assert.equal(normalizeSubtitleFullScreen(false), false);
  assert.equal(buildSystemSetup({ subtitleFullScreen: true }).subtitleFullScreen, true);
  assert.equal(buildSystemSetup({ subtitleFullScreen: 'no' }).subtitleFullScreen, false);

  for (const fade of ['off', 'fast', 'normal', 'slow']) {
    assert.equal(normalizeSubtitlePauseFade(fade), fade);
    assert.equal(buildSystemSetup({ subtitlePauseFade: fade }).subtitlePauseFade, fade);
  }
  for (const invalid of ['instant', '', null, 10]) {
    assert.equal(normalizeSubtitlePauseFade(invalid), 'off');
  }
});

test('disabling language 2 clears dual layout for every client', () => {
  const setup = buildSystemSetup({
    targetLanguage1: 'en',
    targetLanguage2: 'none',
    isDual: true,
    obsLanguage: '2'
  });

  assert.equal(setup.isDual, false);
  assert.equal(setup.targetLanguage2, 'none');
  assert.equal(setup.targetLanguageName2, '');
  assert.equal(setup.obsLanguage, 'lang2');
});

test('counts words for the dashboard word counter', () => {
  assert.equal(countWords(' frați și surori.'), 3);
  assert.equal(countWords(''), 0);
  assert.equal(countWords(null), 0);
});

test('dashboard and projector markup/CSS wire S-2XL text range, Arial font, dual-language Bible sizing, full-screen, pause-fade, and side-to-side verses', async () => {
  const { readFileSync } = await import('node:fs');
  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const subtitlesHtml = readFileSync(new URL('../subtitles.html', import.meta.url), 'utf8');

  for (const size of ['sm', 'md', 'lg', 'xl', '2xl']) {
    assert.match(indexHtml, new RegExp(`projector-size-btn[^>]*data-size="${size}"`));
    assert.match(indexHtml, new RegExp(`font-size-btn[^>]*data-size="${size}"`));
    assert.match(indexHtml, new RegExp(`<option value="${size}"`));
    assert.match(subtitlesHtml, new RegExp(`subtitle-size-btn[^>]*data-size="${size}"`));
    assert.match(subtitlesHtml, new RegExp(`body\\[data-subtitle-size="${size}"\\]`));
    assert.match(subtitlesHtml, new RegExp(`\\.message-panel\\[data-bible-size="${size}"\\],\\s*\\.verse-float\\[data-bible-size="${size}"\\]`));
  }

  // .verse-float must not reset --bible-scale, sits below subtitles (order: 1), and spans side to side.
  const verseFloatBlock = subtitlesHtml.match(/\.verse-float\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(verseFloatBlock.length > 0, '.verse-float rule exists');
  assert.doesNotMatch(verseFloatBlock, /--bible-scale\s*:/, '.verse-float must not override --bible-scale');
  assert.match(verseFloatBlock, /order:\s*1\b/);
  assert.match(verseFloatBlock, /border-left:\s*4px solid var\(--scripture\)/);
  assert.match(verseFloatBlock, /width:\s*100%/);
  assert.match(verseFloatBlock, /max-width:\s*none/);

  // Dual-language subtitles stay top-anchored and never shrink --subtitle-budget-vh when a Bible verse appears.
  assert.match(subtitlesHtml, /body:not\(\.single-language-layout\):not\(\.obs-mode\)\s+\.section\s*\{[^}]*justify-content:\s*flex-start/);
  assert.match(subtitlesHtml, /body:not\(\.single-language-layout\):not\(\.obs-mode\)\s+\.text\s*\{[^}]*justify-content:\s*flex-start/);
  assert.doesNotMatch(subtitlesHtml, /\.section:has\(\.verse-float[^)]*\)\s*\{[^}]*--subtitle-budget-vh/);

  // .mp-scripture spans side to side while QR clearance remains intact.
  const mpScriptureBlock = subtitlesHtml.match(/\.mp-scripture\s*\{[^}]*\}/)?.[0] || '';
  assert.match(mpScriptureBlock, /width:\s*100%/);
  assert.match(mpScriptureBlock, /max-width:\s*none/);
  assert.match(subtitlesHtml, /body\.qr-on\s+\.message-panel\s*\{[^}]*padding-right:/);

  // Full-screen and pause-fade controls default off in both dashboard and projector.
  assert.match(indexHtml, /id="projector-fullscreen-btn"[^>]*aria-pressed="false"/);
  assert.match(indexHtml, /id="projector-fade-select"/);
  assert.match(subtitlesHtml, /<body[^>]*data-subtitle-fullscreen="false"[^>]*data-subtitle-fade="off"/);
  assert.match(subtitlesHtml, /id="btn-fullscreen-toggle"[^>]*aria-pressed="false"/);
  assert.match(subtitlesHtml, /id="subtitle-fade-select"/);
  assert.match(subtitlesHtml, /body\.single-language-layout\[data-subtitle-fullscreen="true"\]:not\(\.obs-mode\):not\(:has\(#message-panel:not\(\[hidden\]\)\)\)/);

  assert.match(indexHtml, /<option value="arial">Arial<\/option>/);
  assert.match(subtitlesHtml, /<option value="arial">Arial<\/option>/);
  assert.match(subtitlesHtml, /body\[data-subtitle-font="arial"\]\s*\{[^}]*Arial[^}]*--subtitle-font-weight:\s*700/);
  assert.match(subtitlesHtml, /\.sub-line,\s*\.sub-line-active\s*\{[^}]*font-weight:\s*var\(--subtitle-font-weight,\s*800\)/);

  // Sanctuary projector readability: bold selected projector font + readable dimmed next verse.
  const verseTextBlock = subtitlesHtml.match(/\.mp-verse-text,\s*\.vf-text\s*\{[^}]*\}/)?.[0] || '';
  assert.match(verseTextBlock, /font-family:\s*var\(--subtitle-font-family\)/);
  assert.match(verseTextBlock, /font-weight:\s*700/);
  assert.match(verseTextBlock, /color:\s*#ffffff/i);

  const verseNextOpacity = Number(subtitlesHtml.match(/\.verse-next\s*\{[^}]*opacity:\s*([0-9.]+)/)?.[1]);
  assert.ok(verseNextOpacity >= 0.7, `.verse-next opacity (${verseNextOpacity}) must stay readable on bright projectors`);

  const verseNumBlock = subtitlesHtml.match(/\.verse-num\s*\{[^}]*\}/)?.[0] || '';
  assert.match(verseNumBlock, /line-height:\s*0/);
  assert.match(subtitlesHtml, /\.verse-part\s*\+\s*\.verse-part\s+\.verse-num/);
});
