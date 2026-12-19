# Live Translation — Engineering Notes & Lessons Learned

This document records architectural decisions, critical constraints, and failed approaches discovered during development and live church sermon trials. **Review this document before proposing changes to the translation pipeline, audio streaming, or Gemini API parameters.**

---

## 1. Gemini Live Translate API Architecture

### ❌ Failed: System Instructions (`systemInstruction`)
* **What happened:** In `v1.3.14`, system instructions (e.g. *"You are a church interpreter..."*) were sent in the `setup` message.
* **Failure mode:** Gemini Live Translate behaves like a turn-based conversational bot rather than a continuous streaming interpreter. It translated exactly one phrase, waited for a conversational turn response, and went completely silent while the input meter kept moving.
* **Lesson & Rule:** **Keep `systemInstruction` omitted by default in `buildGeminiSetupMessage`.** On `models/gemini-3.5-live-translate-preview`, sending it broke streaming. `models/gemini-4-live-translate` officially supports setup-time `systemInstruction` for glossaries and formality, but any re-enablement should be verified against the recorded sermon fixture first and remain scoped strictly to translation guidance matching `targetLanguageCode`.
* **Solution for Terminology:** Use client/server post-processing glossary filters (`src/glossary.js`) rather than system prompts.

---

### ❌ Failed: Default Activity Interruption (Barge-In)
* **What happened:** The Gemini Multimodal Live API defaults to conversational barge-in: when new user audio arrives, Gemini interrupts and truncates its own audio output.
* **Failure mode:** In a sermon, the preacher speaks continuously without pausing. As soon as the preacher began the next sentence, Gemini instantly killed the playback of the previous translated sentence. Translation sounded choppy or stopped entirely.
* **Lesson & Rule:** Set `activityHandling: 'NO_INTERRUPTION'` in `realtimeInputConfig`. Keep automatic detection on, with high start sensitivity, `prefixPaddingMs: 300` so the first syllable is not clipped, and `silenceDurationMs: 300` so a phrase is released without waiting through a breath. The on-screen lag number holds once the preacher has been quiet for 1.5 seconds.

---

### ✅ Verified: What Google Actually Sends for Captions (Oct 2026)
* **How it was measured:** 15 minutes of a real sermon (livestream of 2026-10-04, 28:00–43:00, Romanian → English) streamed through the app's exact setup message, every server message recorded. The pieces are kept in `tests/fixtures/sermon-2026-10-04-en.json`.
* **Findings:**
  * `outputTranscription` and `inputTranscription` arrive as short pieces (840 in 15 minutes) containing **only the new words**, each with its own leading space and punctuation. Joined as sent, they are the full translation.
  * Google **never revised or restated** a piece. Every piece is final when it arrives.
  * Google sent **no** `finished`, `final`, `turnComplete`, `generationComplete`, or `interrupted` — not even after 10 seconds of silence. Never wait for them: v1.3.26/27 did, and the screens went blank.
  * The preacher repeats phrases for emphasis ("he speaks with sense, he speaks with meaning"), and Google translates the repetition faithfully. Repeated words on screen are usually real speech.
  * The only piece without a leading space is the first one of each session.
* **❌ Failed: guessing, merging, or removing words.** v1.3.29–v1.3.34 tried to detect "corrections" and duplicates (`settleCaptionStep`, `dedupeCaptionLine`, `getAppendedWords`, a "content word already in the last 20 words is removed" rule). Replayed against the recorded sermon, v1.3.33 removed 462 of 2,280 words (20%) and v1.3.34 dropped 39. Those corrections did not exist; the rules deleted real translation.
* **Rule:** `src/caption-stream.js` appends each piece exactly as Google sends it. The dashboard sends the relay `{ type: 'append', lane, text }`; the relay re-broadcasts it with `seq` and the lane's full recent text; a screen animates the piece only if `seq` follows what it shows, otherwise it redraws instantly from the full text. Interim transcription fields are ignored. `tests/caption-stream.test.js` replays the recorded sermon and requires every word to reach the projector, in order. **Do not add word-level deduplication.**

---

### ❌ Failed: Deprecated `mediaChunks` Format
* **What happened:** Earlier versions sent audio as `{ realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data }] } }`.
* **Failure mode:** The current Live Translate API expects `{ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data } } }`.
* **Lesson & Rule:** Always use `realtimeInput.audio` as standardized in `src/gemini-live.js`.

---

### ❌ Failed: Large or Irregular Audio Buffers
* **What happened:** Streaming large variable chunks (>2048 samples or irregular timer intervals) caused Google's backend to buffer, resulting in sudden bursts of translation followed by 5–10 second silences.
* **Lesson & Rule:** Resample all audio to 16 kHz Float32 and accumulate into uniform **100 ms (1,600 samples)** frames via `PcmAccumulator` before encoding to Base64 PCM16.

---

## 2. Audio Decoding & Viewer Buzzing Fix

### ❌ Failed: Truncating Odd-Length PCM Chunks (`Math.floor(len / 2)`)
* **What happened:** Remote viewers (phones and projectors) decoded base64 PCM audio by converting bytes directly: `pcm16 = new Int16Array(bytes.buffer, 0, Math.floor(len / 2))`.
* **Failure mode:** 16-bit PCM uses 2 bytes per sample (little-endian: `[LowByte, HighByte]`). If a WebSocket packet arrived with an odd number of bytes (e.g. 513 bytes), `Math.floor` dropped the 513th byte. On the next packet, every single 2-byte sample was shifted by 1 byte, swapping the high and low bytes.
* **Result:** Audio was instantly corrupted into deafening white noise/digital buzz until another odd packet accidentally realigned it.
* **Lesson & Rule:** Always use `decodePcm16Base64(base64Data, remainder)` from `src/pcm-audio.js`. It preserves trailing odd bytes across packet boundaries so sample alignment is never broken.

---

## 3. Session Resiliency & Reconnection

### ❌ Failed: Dropping Audio During Gemini Connection Rotation (`goAway`)
* **What happened:** On `gemini-3.5-live-translate-preview`, Google sent `goAway` (measured: exactly 9:00 into a connection, with `timeLeft: "50s"`). The app closed the socket immediately, waited, and started a brand-new session. `gemini-4-live-translate` extends continuous sessions up to **60 minutes** with transparent server-side refreshes (still sending `goAway` ~50 s before the 60-minute cap or server maintenance).
* **Failure mode:** Speech during the reconnect was lost (all of it for the Mac-audio/network source, which skipped the pre-roll), the old connection's in-flight translation was thrown away, and the new session had no context.
* **Lesson & Rule:** Keep the `goAway` replacement flow for 60-minute limits and server maintenance: open a replacement socket whose setup carries `sessionResumption: { handle }` when available, keep sending audio to the old socket until the replacement's `setupComplete` (measured: 0.4 s), then switch. The old socket keeps delivering what it already heard; the new session's captions wait until it has been quiet for 1.5 s (max 8 s) so text stays in order. A resumed session may restate the old session's last word once ("sighed."); `pieceToAppend` drops that, and only at the seam. The initial setup message is unchanged.
* **Pre-roll:** the 1.5-second **`PreRollAudioBuffer`** still bridges unexpected drops and idle-pause reconnects, for both the microphone and the network source. It is cleared after every successful send, so audio held during an earlier backlog can never reach Gemini later, out of context.

### ❌ Failed: Holding Idle Live Sockets Open Past 120 Seconds (WS `1008`)
* **What happened:** Google closes Live API WebSockets with code `1008` (`"Session closed due to client inactivity."`, HTTP `409 ABORTED`, with no `goAway`) after 120 seconds with no client messages. Pausing audio during a worship song or mic mute triggered `1008`, which `main.js` previously treated as a fatal configuration error and shut down the interpreter.
* **Lesson & Rule:** On song suppression or mic mute, immediately flush buffered audio with `{ realtimeInput: { audioStreamEnd: true } }` and cleanly close idle Gemini sockets after `GEMINI_IDLE_PAUSE_MS` (90 s), reconnecting automatically (backed by the 1.5 s pre-roll buffer) when speech resumes. In `ws.onclose`, treat inactivity `1008` closes (`isInactivityClose`) as recoverable rather than fatal while keeping genuine auth/policy `1008` closes fatal (`isFatalGeminiClose`).

---

## 4. Networking, Security & OBS CEF

### ❌ Failed: Using HTTPS / WSS for OBS Overlay
* **What happened:** Pointing OBS Browser Source to `https://HOST:5173/?obs=true`.
* **Failure mode:** OBS uses an embedded Chromium browser (CEF) that silently drops or blocks self-signed certificates without showing an interactive warning, leaving the overlay black.
* **Lesson & Rule:** Keep port `5174` on unencrypted HTTP specifically for OBS (`http://HOST:5174/?obs=true`), restricted only to overlay assets and the local subtitle WebSocket. Keep port `5173` on HTTPS for microphone security.

---

### ❌ Failed: Strict Loopback-Only Restrictions on Proxy
* **What happened:** Checking `isLoopback` for `/gemini-live-ws` and configuration APIs.
* **Failure mode:** The church AV operator often uses a laptop on the church Wi-Fi (`192.168.1.x`) to control the Mac in the AV booth. Loopback checks caused `403 Forbidden` on the laptop dashboard.
* **Lesson & Rule:** Use `isOperatorClient(address)`, which permits both loopback (`127.0.0.1`, `::1`) and RFC 1918 private LAN addresses (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`), while preventing external WAN access and never returning the raw API key to the client browser.

---

## 5. Song & Worship Detection

### ❌ Failed: Cloud CDN for MediaPipe WebAssembly Assets
* **What happened:** Loading MediaPipe YAMNet runtime and model from `cdn.jsdelivr.net` or Google Cloud Storage.
* **Failure mode:** If the venue internet hiccups during service start, the classifier fails to load and song filtering disables.
* **Lesson & Rule:** Bundle `@mediapipe/tasks-audio` wasm and `yamnet.tflite` locally in `public/mediapipe/`. `scripts/prepare-mediapipe-assets.js` copies these during `npm run build`.

---

## 6. Accuracy Measurements (Oct 2026)

All on real sermon audio from the 2026-10-04 livestream, through the real dashboard or the app's exact Gemini setup.

### ❌ Failed: A Glossary That Matched Bare Words
* **What happened:** `applyBiblicalGlossary` replaced "the Romanians" with "Romans" anywhere, and Romanian book names at the end of any piece (`$` lookahead).
* **Failure mode:** Ordinary English became wrong: "we, the Romanians, came…" → "we, Romans, came…", "stuck in a rut" → "Ruth", "tit" → "Titus", "mica" → "Micah". Its `\b` boundaries never matched words starting or ending in ă, â, î, ș, ț. On 15 minutes of real Google output it changed nothing, because Google already translates book names and church terms correctly.
* **Rule:** Replacements only in an unambiguous context: a book name followed by a chapter number, "the Romanians" only inside a Bible reference. Use Unicode letter boundaries (`(?<![\p{L}\p{N}])`). `tests/glossary.test.js` requires zero changes to the recorded sermon and to ordinary sentences.

### ✅ Verified: Settings That Do Not Need Changing
* **Browser audio processing** (echo cancellation, noise suppression, auto-gain): same 3 minutes with it on vs off — 467 vs 469 Romanian words heard, 473 vs 458 English words, both within run-to-run variation. Left on; echo cancellation also protects a room microphone if "Play on this Mac" is used.
* **Spoken language** auto-detect vs Romanian hint: both heard Romanian on every piece (169/169 and 171/171) with equivalent translations.
* **Mac-audio page as a background tab** (how the launcher opens it): Chrome still delivered 10.00 of 10 audio frames per second. Safari was not measured; the delivery check below catches it if it falls behind.

### ✅ Rule: No Audio Is Lost Silently
* The dashboard checks that audio reaches Google at real-time speed (10 frames of 100 ms per second, measured over 10 s). Below 9 frames per second it warns the operator and logs it.
* Every place audio can be lost is counted and shown in Copy Status: quiet frames skipped while Google is backed up, reconnect-buffer overflow beyond 1.5 s, stale audio discarded after a backlog, and frames the host proxy could not pass to Google (`/api/activity` `audioDroppedByHost`, also logged by the server).

### Known Google Wording Variations (left as sent)
* Verse references are always split across pieces ("Galatians 6:" + " 14"), so the joined text shows "6: 14". It reads correctly; fixing it would mean editing words already on screen.
* Romanian "2 cu 16" (chapter 2, verse 16) is sometimes translated literally as "2 with 16" (2 of 13 references across three runs).

---

## 7. Bible Verses & Message Notes (v1.4.0)

### ✅ Rule: References Are Found by Rules, Not AI (with AI Verse Card Fallback)
* `src/bible-references.js` reads the preacher's words (`source-append`, the input transcription) and any English or Romanian subtitle lane on the host. A reference is reported once the following words show it is complete ("Romans 8" waits through ", verse" for "28"), or 1.8 s after the last piece.
* Measured on the recorded 2026-10-04 sermon (`tests/fixtures/sermon-2026-10-04-ro.json` and `-en.json`) and the 2026-10-18 live service: the Romanian input and the English output arrive within ~0.3 s of each other; spoken forms including `"cu"`/`"with"`, `"la"`/`"at"`/`"to"` (`"1 Corinteni 15 la 19"`, `"Deuteronomy 6 to 5"`), space-separated `"Galateni 2 20"`, and `"începând cu versetul"` / `"starting with verse"` are matched directly.
* Books that are also names or words (Mark, John, Job, Acts, Ioan, Rut, Tit…) count only with a verse or "chapter"; every reference is checked against real chapter and verse counts. Bare chapters (`verseStart === 0`) are remembered for reading-following and upgraded in-place when a verse is named, but never open a blank verse card without text.
* The same verse from the other stream, or repeated by the preacher within 20 s, keeps the card up instead of showing it again.
* Standalone hesitation fillers (`uh`, `um`, `erm`, Romanian `ă`/`î`, Russian `э`/`эм`) are stripped in `pieceToAppend` (`src/caption-stream.js`) before text reaches screens or transcripts.

### ✅ Rule: Verse Text Comes From a Real Bible, in That Bible's Numbering
* Text comes from `api.getbible.net` (chapter files, cached on disk in the config dir), never from a model.
* References are kept in King James numbering and mapped per Bible (`src/bible-data.js`, generated from the Copenhagen Alliance versification files by `scripts/generate-bible-data.mjs`). The Russian Synodal shifts most Psalms (KJV 23:1 = Синодальный 22:1, 51:10 = 50:12, 10:1 = 9:22) and moves Romans 16:25–27 to 14:24–26; French and Hungarian count Psalm titles as verses.
* Every chapter is checked against the expected verse count for its numbering (allowing a 1-verse difference in New Testament chapters such as Cornilescu `3 John 1` and `Revelation 12` where final verses are combined); a numbering mismatch shows the reference without text rather than the wrong verse.

### ✅ Rule: Notes Use a Separate Text Model
* The notes are written by `gemini-4-hydrogen` (thinking level low, falls back to `gemini-3.5-flash-lite`; `temperature` omitted per Gemini 4 / 3.5 Flash-Lite guidance) through the REST `generateContent` API with a JSON schema, from the full source transcript plus the Language 1 translation, in every screen language at once. On the 15-minute recording this took about 5 s and named all six passages. If the notes extract a specific verse (`verseStart > 0`) that was not yet shown live, the host also displays its verse card when no other verse card is up.
* **Never send these instructions to the Live Translate socket** (see §1: a system instruction stops it). The notes are a separate request from the host.
* First notes after ~120 words, then every 90 s with 60 new words, or 25 s into a pause. The previous notes are sent back so wording stays stable on screen.

### ✅ Verified: Following a Reading (v1.5.0 / v1.7.1)
* `src/bible-reading.js` keeps the last 8 words of the input transcription and scores verses by shared three-word groups; `server-bible-search.js` indexes the spoken language's whole Bible in a worker thread (31,102 verses, about 6 MB, 0.4 s from the disk cache, 6 s the first time while downloading). The main thread was never delayed more than timer jitter while it built.
* A verse needs **2 of 6 groups (`NEXT_SCORE = 2`, 4 matching words)** to advance directly to the immediate next verse (`current + 1` in the same book) during an active reading; **3 of 6 (`MIN_SCORE = 3`)** when starting or jumping within an active reading or chapter just named; **5 (`FAR_SCORE = 5`)** elsewhere in a book just named (Google heard Mark 15 announced as "Marcu 13"); and **5, twice in a row**, when nothing named its book. **Prefer the expected passage over a better score:** 1 Corinthians 11:23–26 and Luke 22 / Matthew 26 are nearly word for word in Cornilescu, as are Mark 15 and Matthew 27; scoring alone jumped between them.
* Measured on readings recorded from the 2026-10-04 service through the app's own setup (`tests/fixtures/readings-2026-10-04.json`) against the whole Bible: 1 Corinthians 11:23–29, Mark 15:22–26, and all **42/42** verses of Psalms 50:1–51:19 (unannounced, children reciting) followed in order with no wrong verse (and up to 1.07 s faster per verse switch); 15 minutes of preaching showed zero false reading triggers. Bare announced chapters and upcoming chapters (`at.verse >= chapterVerses - 2`) pre-fetch in the background, and same-verse timer extensions are throttled to every 5 s to cut relay broadcast chatter by ~70%.
* Only Bibles numbered like the King James are followed (Cornilescu is); a Synodal-numbered spoken language would need its own mapping.

### ✅ Rule: Do Not Touch the Captions
* The notes panel uses the empty bottom half of the one-language layout and floating cards in the two-language layout; `caption-stream.js`, the word queue and pacing are unchanged. A real-time replay showed the subtitles keeping pace with the panel and a verse on screen.
* Screens get the whole notes state as `{ type: 'message-notes', state }` and inside every `sync`, so a screen that joins late shows the current verse at once. OBS never shows it.
* Chrome may apply a font-size change one frame late on these pages, so the panel's shrink-to-fit measures between frames instead of synchronously.
* The spoken-language captions (**Română**) have their own simple renderer (`src/original-view.js`), not the subtitle word queue, and the relay sends those words only to screens that asked for them (`source-subscribe`).
* **Testing note:** a projector page in a background tab (two pages in one headless browser) has its animation frames paused, so its subtitles appear to lag far behind. Give each test screen its own browser.

## 8. Model Selection

* **Current Model:** `models/gemini-4-live-translate` (upgraded from `models/gemini-3.5-live-translate-preview`).
* **Why `gemini-4-live-translate`?** General Gemini models require conversational turn orchestration and do not support `translationConfig` for continuous direct audio-to-audio/text translation. `gemini-4-live-translate` is Google's GA low-latency speech-to-speech translation model, cutting startup delay roughly in half (under 2 s), extending continuous sessions up to 60 minutes, and adding built-in speaker echo handling at the same pricing.

---

## 9. Optional Live Subtitle Paraphrasing

* **Architecture (`src/paraphrase.js`, `server-paraphrase.js`, `src/paraphrase-console.js`):** Runs exclusively on the host relay as an optional, Off-by-default post-processing stage—never via `systemInstruction` on the Live Translate socket (see §1).
* **Zero overhead when Off:** When `enabled === false` (the default on startup, after stopping a session, after a 30-minute silence gap, and after Reset Settings), `appendToLane` in `server-support.js` passes raw Gemini pieces straight through unchanged with zero buffering and zero extra API calls.
* **Latest Flash-Lite model chain:** Uses `gemini-flash-lite-latest` (`thinkingLevel: 'minimal'`), failing over across `gemini-3.5-flash-lite` (`minimal`), `gemini-3.1-flash-lite` (`minimal`), `gemini-3.8-flash` (`low`), and `gemini-flash-latest` (`low`) on 404/400/429/503 within a 2.2 s per-chunk deadline, with short auth/rate-limit cooldowns so subtitles stay instant during outages. Deprecated sampling parameters (`temperature`, `topP`, `topK`) are intentionally omitted for Gemini 3.5+/3.8+ compatibility.
* **Dual-signal context & safety:** Each buffered thought-unit (scaled across 4 slider levels: Light Polish, Natural Flow, Clear Meaning, Simple & Concise) sends the previous on-screen text (`already_shown`), recent original-language speech (`source-append`), and the raw translation chunk to a strict JSON schema (`{ text }`). Raw text always feeds Bible reference detection and message notes first, live Bible readings (`notes.isFollowingReading()`) automatically bypass paraphrasing to preserve exact Scripture wording, `isParaphraseLengthSafe` rejects runaway/hallucinated expansions, and timeouts or API errors immediately fall back to emitting the raw buffered text in order.

