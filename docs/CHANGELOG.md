# Changelog

This file is the operator-facing record of Live Translate releases: what changed, and why. Newest first.

## v1.7.2 — Smooth dual-language Bible transitions below locked-size subtitles

**Why:** On dual-language (`Both`) projector screens, displaying each language's Bible verse *above* its subtitles pushed both subtitle lanes downward when verses appeared and snapped them back up when verses cleared, while shrinking `--subtitle-budget-vh` caused the subtitle text to jump in size and re-wrap mid-sentence.

**What changed:**
- **Bible verses positioned below top-anchored dual-language subtitles.** Moved `.verse-float` below `.text` (`order: 1`) with the same `4 px` gold left accent bar as single-language cards and pinned both dual-language halves to `justify-content: flex-start`, so subtitles stay completely still when verses enter or leave.
- **Locked subtitle font size with flicker-free line fitting.** Removed the `.section:has(.verse-float)` `--subtitle-budget-vh` shrink rules (`23vh–19vh`) and locked the Full-Screen dual-language budget across verse show/hide transitions. Added `syncLaneAfterVerseChange` in `src/subtitles.js` and bounded line-capacity fitting so subtitles keep their exact font size and never re-wrap or flicker—only trimming excess top lines cleanly if tall text (`XL`/`2XL`, 4–5 lines, or Full Screen) needs space above a verse.
- **Quick fade-in and fade-out transitions.** Updated `renderFloats()` in `src/message-notes-view.js` to fade dual-language Bible cards smoothly upward on entry (`200 ms`) and downward on exit (`180 ms`) before hiding, safely canceling if a new verse arrives mid-fade and hiding immediately on layout changes, OBS mode, or reduced-motion settings.

## v1.7.1 — Faster Bible read-along tracking, background chapter pre-fetching, and smoother relay updates

**Why:** During live Scripture readings, advancing from verse `N` to `N+1` previously required 5 exact consecutive words (`MIN_SCORE = 3`), so a single speech-recognition variation could lag verse transitions by 1–3 seconds or skip verses (missing 4 of 42 verses in the recorded Psalms 50–51 reading). Crossing into uncached chapters also waited on live Bible API requests, and staying on one verse re-broadcast the full notes state on every ~1-second transcript piece.

**What changed:**
- **Faster sequential verse tracking (`NEXT_SCORE = 2` in `src/bible-reading.js` & `server-message-notes.js`).** During an active reading, advancing to the immediate next verse (`current + 1` in the same book) now triggers on 2 matching trigrams (4 matching words) while keeping `MIN_SCORE = 3` for chapter starts/jumps and `FAR_SCORE = 5` (confirmed twice) for unannounced readings. On the recorded 2026-10-04 service, Psalms 50–51 tracking improved from 38/42 to **42/42 (100%)**, verse transitions sped up by up to **1.07 s**, and the 15-minute preaching sermon remained at **0 false triggers**.
- **Background chapter pre-fetching (`server-message-notes.js`).** Bare announced chapters (e.g., *"Psalmul 50"*) and the upcoming chapter when nearing the end of a chapter (`at.verse >= chapterVerses - 2`) now pre-fetch across all active screen Bibles in the background so chapter transitions render with zero network wait.
- **Throttled same-verse timer extensions (`READING_EXTEND_THROTTLE_MS = 5000`).** Reduced redundant WebSocket `message-notes` broadcasts during live readings by **~70%** (e.g., 217 → 62 during Psalms 50–51) while still broadcasting every new verse immediately.
- **Hardened temp-directory test cleanup.** Added `rmSync` retries in `tests/message-notes.test.js` to eliminate rare Linux CI `ENOTEMPTY` races against async Bible cache writes.

## v1.7.0 — Gemini 4 Live Translate, Gemini 4 Hydrogen notes, and 120s inactivity timeout resilience

**Why:** Google released **Gemini 4 Live Translate** (`gemini-4-live-translate`, GA) as the drop-in successor to `gemini-3.5-live-translate-preview`, cutting initial translation latency nearly in half (under 2 s), extending continuous sessions up to 60 minutes, and adding native speaker echo handling at the same pricing. Meanwhile, Message Notes still pointed at `gemini-flash-latest` with a deprecated `temperature: 0.3` parameter, and Live API's 120-second inactivity timeout (`WS 1008`) could previously halt an entire session during long worship songs or mic mutes.

**What changed:**
- **Upgraded to `models/gemini-4-live-translate`.** Roughly 2× faster translation start (< 2 s), up to 60-minute continuous sessions with transparent server-side connection refreshes (eliminating forced 9-minute mid-sermon rotations), stronger cross-language fidelity across 70+ languages, and built-in speaker echo handling.
- **Upgraded Message Notes to `gemini-4-hydrogen` (fallback `gemini-3.5-flash-lite`).** Switched `NOTES_MODEL` in `src/message-notes.js` to `gemini-4-hydrogen` and removed deprecated `temperature: 0.3`, sharply reducing fabricated claims in live sermon summaries while preserving strict JSON schema grounding.
- **Worship-song & mute 120s inactivity timeout resilience.** Pausing audio during songs or mic mute now immediately flushes buffered speech (`audioStreamEnd`), cleanly closes idle Gemini sockets at 90 seconds (ahead of Google's 120-second `1008` cutoff), and auto-reconnects seamlessly when speech resumes using the 1.5 s pre-roll buffer. Unexpected `1008` inactivity closes now recover automatically instead of triggering a fatal configuration alert, while real auth/policy errors still stop fast.

## v1.6.0 — Optional 4-level live subtitle paraphrasing for unclear or mumbled speakers

**Why:** When a speaker mumbles, restarts mid-sentence, or lacks clear sentence structure, literal word-for-word translation can become hard for audiences to follow on projector and phone screens. Operators needed an optional, off-by-default paraphrasing control with selectable strength that cleans up subtitles live without disturbing clear speakers, Bible readings, or low-latency translated voice audio.

**What changed:**
- **Opt-in live subtitle paraphrasing (Off by default).** Added a **Paraphrase unclear speech** card in **Setup → 02 Translation** plus a one-click **Paraphrase** quick toggle in the **Live Transcripts** bar and clickable `Paraphrased · L#` lane badges. Always boots **Off** and automatically resets to **Off** when a session stops, after 30 minutes of silence, or on **Reset Settings to Defaults**, while remembering your preferred slider level and style (`paraphrase.json`) across dashboards.
- **4-level strength slider & style preset (`src/paraphrase.js`).** Supports four discrete stops — **1 Light Polish** (`~1–2 s`), **2 Natural Flow** (`~2–3 s`, default when enabled), **3 Clear Meaning** (`~3–4 s`), and **4 Simple & Concise** (`~3–5 s`) — alongside a **Church / General** style toggle. Applies to projector, phone, OBS, and saved/dashboard subtitles while keeping translated voice audio direct.
- **Fast latest Flash-Lite relay pipeline & safety rails (`server-paraphrase.js`).** Runs as a separate host-side post-processing pass on buffered thought-units using both the raw translation and original-language speech (`source-append`) plus recent on-screen continuity (`already_shown`), powered by `gemini-flash-lite-latest` (`thinkingLevel: 'minimal'`) with failover across `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.8-flash`, and `gemini-flash-latest`. Raw text still feeds Bible verse detection first, live Bible readings automatically keep exact wording, oversized outputs are rejected by a runaway-length guard, and timeouts (> 2.2 s) or API errors fall back cleanly to raw text with short error cooldowns.
- **Updated Message Notes fallback model.** Replaced deprecated `gemini-2.5-flash` fallback in `src/message-notes.js` with `gemini-3.5-flash-lite`.

## v1.5.11 — Opt-in local transcript storage and host-only dashboard archive

**Why:** Live transcripts previously existed only in memory (capped in the browser DOM and host message-notes buffer) and were lost when cleared, reloaded, or restarted. Churches that want an offline record of sermons needed durable, crash-safe local transcript files stored strictly on the host computer, off by default unless explicitly enabled.

**What changed:**
- **Opt-in local transcript storage (Off by default).** Added a **Save locally** switch right next to **Live Transcripts** (off by default; persisted on the host in `transcript-settings.json` beside `config.json` and reset to off by **Reset Settings to Defaults** without deleting existing files). Turning it off mid-session flushes and finalizes the current file cleanly and stops recording further words.
- **Crash-safe dual-file persistence (`server-transcripts.js`).** When enabled, live speech, translations, Bible verses read, and generated message notes are saved outside the repository under `<configDir>/transcripts` (`~/Library/Application Support/LiveTranslation/transcripts/` on macOS, `%APPDATA%\LiveTranslation\transcripts\` on Windows, `~/.config/LiveTranslation/transcripts/` on Linux; overridable with `LIVE_TRANSLATION_TRANSCRIPTS_DIR`). Each session writes an incremental append-only `.jsonl` journal and an atomically updated `.md` Markdown transcript with `[HH:MM:SS]` paragraphs, without delaying live captions or losing words across **Clear screens** or 9-minute Gemini rotations. A new file starts on **New file**, **New message**, or after 30 minutes of silence, and pending writes flush cleanly on shutdown (`SIGTERM`/`SIGINT` and `/api/shutdown`).
- **Host-computer-only archive & downloads.** Added a collapsible **Saved Transcripts** drawer on the host dashboard showing the exact folder path, inline preview (`Markdown` / `Plain text` / `JSON`), one-click downloads (`.md`, `.txt`, `.json`), **New file**, and delete controls. All transcript API endpoints (`/api/transcripts*`), WebSocket status/commands, and `/api/activity` transcript metadata are strictly locked to the local computer running the server (`403` and hidden on other computers, laptops, phones, and OBS).

## v1.5.10 — Selectable Full-Screen translation, Pause Fade upward clearing, and side-to-side Bible verses

**Why:** Operators requested an optional Full-Screen translation layout that uses the whole screen when no Bible verse is shown (and automatically yields when a verse appears), a way to gently fade subtitle lines upward when the speaker pauses instead of leaving text frozen on screen, and wider side-to-side Bible verse cards that use the full projection width.

**What changed:**
- **Selectable Full-Screen translation mode (Off by default).** Added a **Full Screen** toggle in both the dashboard **Projector Display** controls and the projector floating control bar (synced live via `projector-display`). When enabled and no Bible verse or notes panel is showing, translation expands to fill the screen height at the selected `S–2XL` text size with dynamically computed line capacity—and smoothly yields back to split layout whenever a Bible verse appears (OBS overlay mode remains unaffected).
- **Selectable Pause Fade upward clearing (Off by default).** Added a **Pause Fade** selector (`Off`, `6s`, `10s`, `15s`) synced between dashboard and projector. Once speaking pauses for the selected delay, lines progressively fade and glide upward one by one until the screen rests cleanly blank (including in `Original` and OBS views), canceling immediately when speech resumes without redrawing old faded text.
- **Side-to-side Bible references & verses.** Removed the `92rem` / `86rem` width caps and tightened horizontal padding on `.mp-scripture`, `.message-panel`, and dual-language `.verse-float` so scripture references, verses, timer bars, and verse chips span cleanly across the full projector width while preserving bottom-right QR clearance and mobile scrolling.

## v1.5.9 — Multi-verse and short-verse reading-follow, spacing, and chip-highlight fixes

**Why:** Short 2–4 word Bible verses (such as *1 Thessalonians 5:16–20* or *John 11:35*) had fewer than 3 word trigrams so live reading-follow skipped them, multi-verse cards had uneven line spacing around superscript verse numbers and ran the upcoming reading-follow verse onto the same line, short multi-verse ranges were cut off at 6 verses before reaching the character limit, and the active "Verses read" chip did not stay highlighted while following a live reading range.

**What changed:**
- **Short-verse reading-follow.** Indexed normalized exact phrases for 2–4 word verses (`shortHashes` / `shortLens`, transferred from the background search worker) so live reading-follow advances reliably through short verses during an active reading or across consecutive short verses in an announced chapter, without adding false triggers during normal preaching.
- **Even superscript rhythm & cleaner multi-verse layout.** Stabilized `.verse-num` superscripts with `line-height: 0` and top clearance so line heights stay consistent and line-1 verse numbers never clip, added clear spacing between consecutive inline verses (`.verse-part + .verse-part .verse-num`), and placed the upcoming reading-follow verse (`.verse-next`) on its own line whenever space permits (collapsing inline only on 2-line-clamped desktop cards).
- **Higher verse count cap for short ranges.** Raised `MAX_VERSES_SHOWN` from `6` to `12` (keeping `MAX_TEXT_CHARS = 900`) so short passages like *1 Thessalonians 5:16–22* display completely while long passages still truncate cleanly.
- **Active chip highlight during reading-follow.** Exposed `listKey` on the active verse snapshot so both projector (`.mp-verse-list`) and dashboard (`#notes-verse-chips`) highlight the live reading range chip as it grows.

## v1.5.8 — True Arial Bold (700) projector rendering

**Why:** When **Arial** was selected, requesting `font-weight: 800` caused Windows and macOS browsers to match **Arial Black (`900`)** instead of **Arial Bold (`700`)**, making subtitles and Bible references much heavier and wider than standard church song projection Arial (and different from the Bible verse text underneath).

**What changed:**
- **True Arial Bold (`700`) weight.** Added `--subtitle-font-weight` (`800` default for Outfit and other fonts, `700` for `Arial`) across subtitles, spoken-language captions, Bible references, version badges, verse numbers, and notes headings so selecting **Arial** renders true **Arial Bold** consistently everywhere on the projector, matching standard song projection and fitting more words cleanly per line.
- **Verse number spacing.** Slightly widened superscript verse-number spacing (`0.24em`) so verse numbers sit cleanly beside bold scripture text.

## v1.5.7 — High-contrast sanctuary projector Bible typography and tighter vertical spacing

**Why:** On bright sanctuary projectors washed out by ambient daylight, regular-weight Georgia serif Bible text looked faint and small compared to the bold subtitles above it, the dimmed preview next verse (`42%` opacity) nearly disappeared during live reading-follow, and centering scripture inside the lower half left a large blank gap between subtitles and the verse card.

**What changed:**
- **Projector-matched bold Bible typography.** Switched `.mp-verse-text`, `.vf-text`, and `.verse-num` to inherit the selected projector font (`var(--subtitle-font-family)`) with bold `700` weight and pure `#ffffff` text so scripture stays crisp alongside Arial, Outfit, Hyperlegible, Condensed, Clean Sans, or Serif subtitles.
- **Bright-room sanctuary contrast & readable reading-follow preview.** Raised `.verse-next` visibility from `0.42` to `0.78` (`#dce4ea`), brightened the gold accent (`#ffd166`) and left bar (`4px`), boosted Bible version badge contrast (`#d5e0e6`), and strengthened timer/divider contrast for both primary and spoken-language verses.
- **Larger Bible base size & tighter vertical sightlines.** Increased base scripture size (`clamp(1.4rem, min(2.35vw, 4.15vh), 3.25rem)` for single-language and `clamp(1.1rem, min(1.9vw, 3.3vh), 2.5rem)` for dual-language) and aligned single-language scripture directly under the subtitle region with tighter per-line-count section sizing so verses sit high and clear above the pulpit and piano.

## v1.5.6 — Dual-language Bible sizing fix, Arial font, and expanded S–2XL text range

**Why:** On dual-language (`Both`) projector and phone screens, changing the **Bible text** size on the dashboard did not resize the floating verse cards because `.verse-float` overrode `--bible-scale`; operators also asked for a true **Arial** subtitle font option and a wider **S–2XL** text range for both smaller monitors/phones and very large sanctuary screens.

**What changed:**
- **Fixed dual-language Bible sizing.** Gave `.message-panel[data-bible-size]` and `.verse-float[data-bible-size]` matching specificity and removed the conflicting `--bible-scale: 1` reset on `.verse-float`, adjusted dual-language subtitle height budgets per Bible text size, reflowed visible subtitle lanes cleanly when dual-language Bible cards appear or resize, and added `safe center` alignment so tall stacked spoken-language Bible passages never clip at the top.
- **Added dedicated Arial font.** Added `arial` (`Arial, 'Liberation Sans', 'Helvetica Neue', Helvetica, sans-serif`) alongside `Modern`, `Hyperlegible`, `Condensed`, `Clean Sans`, and `Serif` in both the dashboard **Projector Display** picker and the projector control bar.
- **Expanded S–2XL text range.** Expanded projector subtitle text sizes, **Bible text** sizes, and dashboard **Live Transcripts** text sizes to the full **`S / M / L / XL / 2XL`** range (keeping **Large (`L`)** as the default for projectors and Bible text, and **Medium (`M`)** for dashboard transcripts).

## v1.5.5 — Uniform Bible scripture sizing, NIV/ESV/NKJV text cleanup, and smooth projector transitions

**Why:** On live projector screens, multi-verse or dual-language Bible passages shrank dynamically compared to single-verse passages even when the same Bible text size was selected; raw NIV/ESV/NKJV verse data contained backtick apostrophes, editorial manuscript notes, or blank omitted verses; and incoming Bible cards caused layout shifts and opacity flashes—especially with two languages on screen.

**What changed:**
- **Uniform Bible text size across all passages.** Locked projector and mobile Bible scripture typography strictly to the selected **Bible text** size (`Medium`, `Large`, `Extra Large`), removing dynamic panel scale-down so short verses, multi-verse passages, live reading-follow, and stacked spoken-language verses always render at the exact same font size.
- **NIV, ESV, and NKJV verse cleanup + omitted-verse fallback.** Normalized NIV backtick apostrophes (`` ` `` → `’`), stripped ESV editorial manuscript brackets and NKJV empty Psalm superscription spacers (including on cached chapters), and automatically falls back to **KJV** when NIV or ESV omits one of the 16 critical-text New Testament verses (such as *Acts 8:37*, *Matthew 18:11*, or *John 5:4*) so screens never show a blank reference card.
- **Zero-stutter projector & dual-language Bible transitions.** Removed layout-thrashing `all` transitions and forced DOM reflows, placed dual-language (`Both`) verse cards in clean top flex flow above each language's subtitles, deduplicated WebSocket verse broadcasts and countdown timers, and switched to smooth compositor-only animations without full-card opacity flashes.

## v1.5.4 — Sanctuary readability, projector fonts, NKJV/NIV/ESV Bibles, and mobile dashboard polish

**Why:** Longer sanctuaries needed larger default projector subtitles, an Extra Large option with up to 5 visible lines, selectable subtitle fonts, larger scripture text, additional English Bible translations (NKJV, NIV, ESV), and Bible verse pop-ups enabled by default without AI message summaries crowding the screen unless turned on.

**What changed:**
- **Projector typography & sizing (`L` / `XL`, `2–5` lines, and Font selector).** Projector subtitles now default to **Large (`L`)**, offer **Extra Large (`XL`)** and **4–5 visible lines** for long sanctuaries, remove unused Small/Medium projector options, and include a live **Font** selector (`Modern`, `Hyperlegible`, `Condensed`, `Clean Sans`, `Serif`) synced between the dashboard and projector control bar with offline bundled fonts.
- **Top-floating single-language subtitles.** When one language is selected on projectors and phones, subtitles float near the top of the screen so congregation heads do not block line 1, while allowing 4–5 large lines to extend further downward cleanly above scripture cards.
- **NKJV, NIV, and ESV English Bibles + larger Bible text.** Added **NKJV**, **NIV**, and **ESV** alongside KJV, WEB, and ASV in `server-bible.js` (cached locally in `bible-cache/` for offline reuse), and added a **Bible text** size control (**Medium**, **Large** default, **Extra Large**).
- **Cleaner defaults & mobile-friendly dashboard.** **Bible verse pop-ups** is **on** by default and **Summary & points on screens** is **off** by default. Reorganized the dashboard **Bible & message notes** card into clear rows with touch-friendly mobile controls (`40px` tap targets and `16px` mobile inputs to prevent iOS auto-zoom).

## v1.5.3 — Turnkey Windows church installer, release auto-updater, and First-Time Setup Wizard

**Why:** Sharing Live Translate with other churches (especially on Windows sound-booth PCs) required manually installing Node.js, Git, and running terminal commands, and new volunteers had no guided setup when opening the dashboard for the first time.

**What changed:**
- **Zero-prerequisite Windows installer (`install-windows.bat`) and launcher (`start-windows.bat`).** Copies the app to `%LOCALAPPDATA%\LiveTranslation-App`, places a **Live Translate** shortcut on the Windows Desktop and Start Menu, and uses a bundled or automatically downloaded portable Node.js runtime so church computers do not need Node.js or Git pre-installed.
- **Pre-built GitHub Releases on the `release` branch (`.github/workflows/release.yml`).** Pushing to `release` or a version tag runs all tests, builds the production `dist/` assets, bundles portable `node.exe` for Windows, and publishes `LiveTranslate-Windows.zip` to GitHub Releases.
- **Automatic release updates (`update-windows.bat` and `/api/update/status`).** Checking for updates now works both inside Git repositories and on Release ZIP installations without Git, preserving the saved Gemini API key, Bible cache, and operator settings.
- **First-Time Setup Wizard in the dashboard.** Automatically opens when no Gemini API key is configured (or when clicking **Setup Wizard** in the operator bar) to guide operators through creating and saving a Gemini API key, choosing church language presets (such as Romanian → English), testing the pulpit microphone with a live signal meter, and connecting projectors, phones, and OBS.

## v1.5.2 — Spoken Bible reference forms, filler stripping, stacked notes layout, and larger verse text

**Why:** During the 2026-10-18 service, several spoken Bible references ("1 Corinteni 15 la 19", "2 Petru 2 la 19", "Deuteronom 6 la 5", "Galateni 2 20") showed only the book/chapter or reference chip without verse text; hesitation fillers ("uh", "ă", "эм") appeared in the live captions; and the side-by-side summary/Bible layout crowded the projector screen while Romanian verses rendered smaller than English.

**What changed:**
- **Spoken reference recognition:** `src/bible-references.js` now recognizes Romanian and English chapter-verse separators using `la`, `at`, and `to` ("1 Corinteni 15 la 19", "1 Corinthians 15 at 19", "Deuteronomy 6 to 5"), space-separated chapter and verse ("Galateni 2 20", "Galatians 2 20"), and "începând cu versetul" / "starting with verse".
- **No empty verse cards & AI verse display:** Bare chapters (`verseStart === 0`) no longer pop up a verse card without text, and upgrade in-place when a specific verse in that chapter is named. If Gemini's message notes extract a specific verse that was not yet shown, the verse card now displays its full text automatically.
- **Hesitation fillers stripped:** Standalone fillers (`uh`, `um`, `erm`, Romanian `ă`/`î`, Russian `э`/`эм`/`э-э`) are stripped from live captions and transcripts, and missing spaces after sentence/quote punctuation are restored.
- **Stacked layout & larger verse text:** On one-language screens, the summary and Bible references now stack vertically instead of side by side, with a larger Bible reference and verse font size and the Romanian (spoken-language) verse rendered at the exact same size as the primary language.

## v1.5.1 — Summary and Bible verses toggled separately on each screen

**Why:** A screen could hide the notes only all together, so a projector could not show the verses without the summary, or the summary without the verses.

**What changed:**
- The projector and phone control bar has **Summary On/Off** and **Bible On/Off** under **Notes** instead of one **On/Off**. **Summary** covers the title, summary, points, verses read and the recap; **Bible** covers the verse pop-ups. Each screen remembers its choice; a screen that had notes off keeps both off.
- When the verse service does not answer, a chapter is read from the whole book kept on the host for following readings, so Romanian verses still show. On 2026-10-14 api.getbible.net stopped answering while this release was tested; English and Russian verses never shown before appeared without text.
- The subtitles and the dashboard are unchanged.

## v1.5.0 — Following the Bible reading, and Romanian on screen

**Why:** When a passage is read aloud, the congregation should see the verse being read, from a real Bible, not only the machine translation of it. Ranges such as "Psalms 1 through 4" showed only the first chapter, and the Romanian-speaking majority could not read the verse in their own Bible.

**What changed:**
- **Follow the reading.** While a passage is read, the verse card shows the verse being read now and, dimmed, the next one, moving on as the reader does. The app compares the Romanian it hears with Cornilescu, three words at a time, across the whole Bible. On the 2026-10-04 service it followed 1 Corinthians 11:23–29 and Mark 15:22–26 verse by verse, and the Romanian school's unannounced reading of Psalms 50 and 51 from the first verse to the last (42 verses, 5 minutes). It found Mark 15 although Google heard the announcement as "Marcu 13", and kept to 1 Corinthians 11 although Luke 22 and Matthew 26 use nearly the same words. During 15 minutes of preaching it showed nothing that was not read, except John 3:16 when the preacher quoted it.
- **More ways to name passages:** "Psalm 5, 1 through 6", "Psalms 1 through 4" and "Psalmii 1 până la 4" (whole chapters), "Matthew chapters 5 to 7", "Romans 8:28, 31 and 38", "John 3:16 and 4:1", and the book after the chapter: "capitolul 3 din Ioan", "chapter 3 of the Gospel of John".
- **Romanian on screen.** Screens showing one language also show the verse from Cornilescu under the English (or Russian) one; **Verses also in Romanian** turns this off. Projectors and phones have a new **Română** layout button: the preacher's own words as captions, with the verse and the notes in Romanian, for hard-of-hearing members and anyone reading along.
- The subtitles, their pacing and the Live Translate connection are unchanged. Measured on a real-time replay, subtitle pieces reached the screens in 0.5 ms with these features on or off, and the projector never paused. The Bible is indexed in a separate thread (about 0.4 s, 6 MB) so the relay never waits for it.

## v1.4.0 — Bible verses on screen and message notes

**Why:** When the preacher names a verse, the congregation should be able to read it, and people following on one language should be able to see where the message is going.

**What changed:**
- **Verse pop-ups.** When the preacher names a passage ("Efeseni 2 cu 16", "1 John chapter 2 and verse 1"), the screens show it with its text for a minute: the reference in each language's own Bible and numbering (Psalm 23 is Псалом 22 in Russian), and the verse from KJV, Cornilescu, the Russian Synodal, or the Bible for that language. On the recorded 2026-10-04 sermon all 9 references were found, about a second after they were said, and nothing else was.
- **Message notes.** Every screen that shows one language uses its empty bottom half for the message's title, a short summary, the main points, and the verses read so far. Gemini writes them from the sermon transcript about a minute into the sermon and updates them every minute and a half.
- **Two languages on screen.** The verse appears at the top of each language's half instead. **Show recap** puts the whole message over both languages for up to two minutes.
- **Operator control.** A new Message notes card on the dashboard turns the summary and the verse pop-ups on or off for every screen, sets how long a verse stays (30 s to 3 min), picks the English Bible (KJV, WEB, ASV), starts notes for the next preacher (**New message**), shows any verse by typing it, and shows a preview of what the screens show. Each projector or phone can also hide notes for itself only (**Notes: On/Off** in its control bar).
- OBS is unchanged: the live-stream overlay never shows notes or verses.
- The subtitles are untouched: same pieces, same order, same pacing.

## v1.3.36 — Accuracy audit: safe glossary, no silent audio loss

**Why:** A review of the whole translation path on real sermon audio. Google's translation was accurate, but the app's glossary could replace correct English with wrong words ("we, the Romanians" became "we, Romans"; "stuck in a rut" became "Ruth"), and audio could be lost in three places without anyone being told.

**What changed:**
- The glossary only changes a Bible reference it is sure about, such as an untranslated "Romani 8" → "Romans 8". It never changes ordinary English, and its Romanian entries with ă, â, î, ș, ț now work. On a real 15-minute sermon it changes nothing, because Google already gets these right.
- The dashboard checks that audio is reaching Google at full speed. If it falls behind, the operator sees a warning in the status bar and the Audio light.
- Copy Status now reports how much audio, if any, did not reach Google, and why.
- The server logs any audio it could not pass to Google instead of dropping it silently.
- Measured and left unchanged: browser audio cleanup on vs off, and Spoken language auto-detect vs Romanian, made no difference to accuracy. The Mac audio page keeps full speed as a background tab in Chrome.

## v1.3.35 — Captions show exactly what Google sends; redesigned dashboard

**Why:** A recording of 15 minutes of the 2026-10-04 sermon showed that Google sends each translated piece once and never corrects it, and never sends a "finished" signal. The duplicate and correction rules added in v1.3.29–v1.3.34 were deleting real words: replayed against that sermon, v1.3.33 removed 20% of the translation and v1.3.34 dropped 39 words. Screens that refreshed or joined late showed only the last few words. Every 9 minutes Google rotates the connection, and the app dropped speech and lost the sermon's context each time.

**What changed:**
- Projector, phones, and OBS show Google's translation word for word, in order. No words are guessed, merged, or removed.
- A screen that refreshes or connects mid-sermon shows the recent text immediately.
- The dashboard's translation and Detected Speech panels show whole sentences.
- When Google rotates the connection, the new connection resumes the same session and takes over with no gap. Speech is no longer lost, including from the Mac audio window.
- One malformed or oversized message from any device on the network can no longer stop the server.
- The dashboard is redesigned as an operator console: a LIVE light beside the session timer, a signal-path row (Audio → Gemini → Relay), sentence cards for transcripts, and clearer buttons. The sentence still being spoken is shown at full strength with a live cursor, because Google's words are already final.
- The whole dashboard scales with the window, from a laptop to a large monitor or TV, and stacks cleanly on a phone.
- Fonts are bundled with the app, so the dashboard no longer loads anything from the internet to display.

## v1.3.34 — Robust word-level subtitle streaming and turn finalization deduplication

**Why:** Subtitles could duplicate and repeat words on screen due to screen history truncation mismatches, and race conditions between output transcription and turn completion created duplicate dashboard bubbles.

**What changed:**
- Replaced fragile character/prefix synchronization with normalized word-level diffing (`getAppendedWords`) supporting left-truncated scrollback and longest-common-prefix fallbacks.
- Eliminated artificial settling delay and screen-clearing resets so captions stream continuously without re-enqueueing historical words.
- Handled `outputTranscription` before `turnComplete` and tracked finalized output IDs to prevent trailing duplicate bubbles.

## v1.3.33 — Block a repeated word at the screen

**Why:** A repeated word could still be added when the whole line was sent again.

**What changed:** The line shown on the projector is checked before it is painted. A content word already in the last 20 words is removed. The same word cannot be added beside itself.

## v1.3.32 — Drop a word that is already on the screen

**Why:** A later correction still added words that were already in the line, so the same words showed twice.

**What changed:** A content word already in the last 20 words is not added again. A new sentence that uses different words is still added.

## v1.3.31 — Keep the corrected phrase and the next sentence

**Why:** v1.3.30 still let a shared word erase real translation, and the first wording could remain beside the correction.

**What changed:** A correction replaces only the phrase it restates. The next sentence is kept. Repeated words are not added again.

## v1.3.30 — Show the settled phrase once

**Why:** The first wording was still reaching the screen, and the correction was added beside it.

**What changed:** The first wording stays off the screen. A correction replaces it while the phrase is still open. The screen gets that phrase once, when Google moves on or the phrase settles.

## v1.3.29 — Replace a restated phrase instead of doubling it

**Why:** Google sends a phrase and then a correction. The projector kept the first wording and added the correction after it, so the same words appeared twice.

**What changed:** A correction replaces the words it restates. New words are still added. The shared opening of the line stays.

## v1.3.28 — Show the translation phrases Google is sending

**Why:** A live session was connected and receiving audio, and the projector was blank. Google was sending the English and Russian lines in `outputTranscription`, with `text` and `languageCode` only. None of those messages had a finished flag, so v1.3.27 threw every line away.

**What changed:** A caption is shown from that translation text as soon as it arrives. When Google does send `finished` or `final`, that phrase is locked.

## v1.3.27 — Show only the finished phrase

**Why:** v1.3.26 kept the early guess and attached it to the finished phrase. The screens then showed the guess and the correction in the same line. A turn ending could also dump that guess onto the screen.

**What changed:** A caption is shown only when Google marks the phrase finished. The text on screen is that finished phrase alone. The early guess is dropped.

## v1.3.26 — Captions wait for Google's finished wording

**Why:** The early translation was a guess. It reached the dashboard and the house screens while Google was still revising the phrase, so a wrong opening could stay on screen next to the correction.

**What changed:** Translated captions stay off the dashboard, projector, phones, and OBS until Google marks the phrase finished. The finished phrase is then sent once. Spoken translation audio is unchanged. Detected Speech on the dashboard still updates while the preacher is talking.

## v1.3.25 — Activity screen in the terminal

**Why:** The operator needed a terminal view of the running host, the same way a system monitor watches processes it does not own.

**What changed:** `npm run tui` opens an Activity screen. It can watch this Mac or another Mac on the network (`node scripts/dashboard-tui.js 192.168.4.146`). The screen shows whether Gemini is connected, whether an audio sender is streaming, the dashboard, projector, microphone, and OBS links, and the live caption text for both languages. Keys select and copy a link. The host serves this through `GET /api/activity`. Start, stop, and audio stay in the browser. Closing the screen does not stop translation.

## v1.3.24 — Projector QR stays in the corner

**Why:** The projector Share QR control opened a full-screen card over the subtitles, so the house could not read captions while someone scanned the link.

**What changed:** Share on the projector is now an on/off switch. When it is on, a small “Scan for subtitles” QR stays in the bottom-right and the captions keep running. The choice is remembered in that browser. The OBS overlay still hides it.

## v1.3.23 — Protect live sessions and keep dual-language / projectors in sync

Shipped on top of v1.3.22 after a full-app review of v1.3.20. These fixes target failures that can happen during a live sermon: lag dropping audio, a Dock click killing Gemini, Wi-Fi flaps tearing down healthy sockets, language 2 starting late, and projectors skipping phrases after a relay blip.

### Lag spikes no longer silently drop audio the dashboard thought was sent

**Why:** v1.3.20 raised the dashboard WebSocket buffer to 2 MB so internet lag would not skip frames. The local Gemini proxy and remote-microphone page still dropped audio at 256 KB. Because the proxy read the frame and then discarded it, the dashboard showed a healthy send path while Google never got the speech.

**What changed:** The Gemini proxy, local subtitle relay, and remote microphone page now use the same 2 MB ceiling as the dashboard.

### Dock click cannot kill a live session without asking

**Why:** If the dashboard build looked “stale,” clicking the Dock icon posted `/api/shutdown` after a notification only. Finder `.DS_Store` files were included in the build fingerprint, so a stray macOS file could look like a pulled update. `Keep Running` / `Restart and Update` existed in the launcher but was never called. README already described that dialog; the code did not.

**What changed:**
- A stale running server now asks **Keep Running** or **Restart and Update** before stopping.
- If Gemini is connected, the instance API reports `translationActive` and **Keep Running** is the default.
- Dotfiles such as `.DS_Store` are ignored in the dashboard fingerprint.

### Browser `online` events no longer tear down healthy Gemini sockets

**Why:** Any Wi-Fi, VPN, or interface flap fires `online` even when the Gemini WebSocket never dropped. The handler always closed both Live sessions and re-ran setup, leaving a multi-second hole mid-service.

**What changed:** Gemini reconnects on `online` only if a socket is actually down or a reconnect is already in progress. If both enabled languages are still setup-complete, the session stays up.

### Dual-language sessions start together

**Why:** The UI waited for both Gemini sockets, but live audio was forwarded as soon as language 1 finished setup. Language 1 ate the opening speech; language 2 stayed behind until someone reconnected.

**What changed:** No audio is sent to Gemini until every enabled language has `setupComplete`. If one lane is backed up, quiet-frame skipping applies to both, so they stay in lockstep. Remote-microphone intake uses the same gate.

### Projectors and OBS recover skipped phrases after a relay drop

**Why:** While the host relay socket was down, the dashboard kept applying subtitle text locally and did not send it. On reconnect it only sent language/pacing/OBS setup, not the accumulated lanes. House screens missed those finals for the rest of the session while the dashboard still looked correct.

**What changed:** On relay reconnect during an active session, the dashboard sends a `replace` snapshot of `lang1` / `lang2`. The server broadcasts that state to projector and OBS clients instead of appending onto stale text. Subtitle `update` messages are also limited to the `lang1` and `lang2` lanes so they cannot overwrite setup fields.

### Tests and docs

Unit tests cover dual-language gating, `online` reconnect policy, snapshot replace (including a live WebSocket relay test), the 2 MB buffer, and `translationActive` on instance info. README and the operator guide now match the Dock confirmation behavior.

### Not in this release

These review findings are still open and should be treated as follow-up, not as shipped:

- The LAN subtitle WebSocket (`/local-subtitles-ws`, including HTTP port 5174) is still writable without a token. Anyone on the event Wi-Fi can change or inject subtitles and, if Network Audio is selected, inject microphone audio.
- Automatically Ignore Songs can still pause on a weak YAMNet “Singing” score during preaching and refuse to resume until the operator toggles it off.
- Gemini `goAway.timeLeft` is still ignored; both languages reconnect immediately.

GitHub pull request #1 (raise buffers to 2 MB, plus `src/main.js.orig`) is superseded by this release. Do not merge it.

## v1.3.22 — Sample-aligned audio decoder, biblical glossary, latency telemetry, and pre-roll buffer

Keeps decoded PCM aligned to sample boundaries, adds a biblical glossary, records latency telemetry, and buffers a short pre-roll of audio until Gemini is ready to receive it.

## v1.3.21 — Laptop dashboard with Mac audio failsafe

Keeps the Mac as the host (server, API key, and audio capture). A laptop on the same LAN can run the dashboard and Gemini session. The Mac audio window auto-resumes after a server restart, and the launcher keeps the Mac awake while Live Translate is running.

## v1.3.20 — Stay live through internet lag spikes

Dashboard-side buffering and quiet-frame dropping so lag spikes would not queue stale speech. The proxy-side 256 KB drop that undermined this is fixed in v1.3.23.
