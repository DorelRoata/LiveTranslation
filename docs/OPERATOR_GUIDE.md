# Live Translate Operator Guide

This guide covers the normal operating workflow and the recovery steps most likely to be needed during a live event. Release history and the reasons for each change are in [Changelog](./CHANGELOG.md).

## 1. Know which computer is the host

The host is the Mac running the Live Translate server. On that Mac you can use:

```text
https://localhost:5173/
```

`localhost` always means the computer on which the address is opened. A laptop, projector, remote microphone, or OBS computer must use the host's network IP shown in the dashboard.

The Mac stays the host even on laptop-control days. Open the **Laptop dashboard URL** on the laptop. Save the Gemini API key and keep Mac audio running on the Mac.

## 2. Ports and protocols

| Port | Protocol | Purpose |
| --- | --- | --- |
| `5173` | HTTPS/WSS | Dashboard, projector, remote microphone, configuration, and primary subtitle relay |
| `5174` | HTTP/WS | OBS-only transparent overlay and shared subtitle relay |

Port `5174` intentionally avoids TLS because OBS's embedded browser may fail silently on a self-signed HTTPS certificate. The listener is restricted to the overlay HTML, compiled assets, and subtitle WebSocket. Requests for configuration endpoints return `404`.

## 3. Starting Live Translate on macOS

Open `Live Translate.app` from `~/Applications` or the Dock.

On a normal cold start, the launcher:

1. Resolves the linked repository.
2. Finds a supported Node.js installation.
3. Recovers any interrupted update transaction.
4. Checks GitHub for a safe fast-forward update.
5. Verifies or installs dependencies.
6. Builds the dashboard when required.
7. Starts both application ports.
8. Opens the dashboard and the Mac audio window after the health endpoint responds.
9. Keeps the Mac from sleeping while the server is running.

The Mac audio window reconnects automatically if you restart the server. Keep that window open whenever a laptop might take over the dashboard.

If the app is already running and up to date, a dialog says that nothing new will be started. **OK** leaves the current dashboard and session untouched. **Open Dashboard** navigates to the existing instance and also reopens the Mac audio page.

If a newer revision is already on disk (for example after `git pull` or `update-live-translate.command`) or the dashboard needs a rebuild, the Dock app asks before restarting. **Restart and Update** stops the current dashboard, rebuilds if the pulled files changed, and opens the new dashboard. **Keep Running** leaves the current session untouched. If translation is live, Keep Running is the default. You do not need to run `npm run build` yourself.

The dashboard adds a second safety layer while translation is active: the browser must confirm any reload, tab close, or navigation that would destroy the page-held Gemini session. If this warning appears during an event, choose the option that stays on the page.

## 4. Updating without reinstalling

Feature updates do not require reinstalling the Dock app because the installed wrapper invokes the launcher from the linked repository.

1. Stop translation.
2. Quit the running Live Translate process/server.
3. Open the Dock app.
4. Choose **Update and Start**.

If a server is already running, the launcher prioritizes protecting that active session and does not perform an update check.

Reinstall only when:

- Setting up a new Mac.
- The linked repository was moved or renamed.
- The installed app bundle was deleted or damaged.
- The installer itself changed in a way that explicitly requires replacement.

## 5. Recommended pre-event workflow

1. Start the host at least several minutes before the event.
2. Confirm Connection Health shows the local relay as connected.
3. Confirm the correct audio source and microphone.
4. Confirm the target languages.
5. If a human interpreter shares the room mix, route only the original speaker's microphone to the separate input selected by Live Translate.
6. Google Live Translate does not use written instructions. Skip operator notes; they stay on this computer only.
7. Decide whether Voice 1 and Voice 2 should be distributed.
8. Leave **Play on this Mac** off unless host playback is intentional.
9. Leave **Repeat words already in the target language** off unless the source-language behavior requires it.
10. Choose the OBS language and open the projector and/or OBS destination.
11. Speak a short test sentence from each microphone.
12. Verify that only the intended microphone reaches Live Translate and that every destination shows the selected translation language.
13. Clear the projector screen before the live program begins.

## 6. What is saved

### Gemini API key

The API key is stored on the host at:

```text
~/Library/Application Support/LiveTranslation/config.json
```

It is stored outside the repository with user-only permissions, survives application updates, and is not included in Vite bundles. After it is saved, the dashboard does not display the key. Translation connections from the browser use a local proxy on this computer instead of putting the key in a WebSocket URL. The configuration API rejects non-loopback clients and never returns the key.

### Saved transcripts

Local transcript saving is **off by default**. Turn on the **Save locally** switch next to **Live Transcripts** when you want live speech and translations saved to disk on the host computer (outside the repository, so files survive app updates) under:

- **macOS:** `~/Library/Application Support/LiveTranslation/transcripts/`
- **Windows:** `%APPDATA%\LiveTranslation\transcripts\`
- **Linux:** `~/.config/LiveTranslation/transcripts/`
- **Custom override:** set `LIVE_TRANSLATION_TRANSCRIPTS_DIR` to store transcripts in a different folder.

When enabled, each session writes two files named by local start time (for example `2026-11-29_10-30-00`):

- `<session>.md` — human-readable Markdown with session metadata, timestamped paragraphs for Detected Speech and each translation language, Bible verses read, and message notes when enabled (updated atomically).
- `<session>.jsonl` — crash-safe append-only journal flushed incrementally so an unexpected restart or power cut loses at most a fraction of a second.

No files are created while saving is off or before speech arrives. Turning **Save locally** off finishes and saves any active file cleanly and stops recording further speech. **Clear screens** and Gemini connection rotations never delete or split the saved transcript. A fresh file starts automatically after 30 minutes of silence, when you click **New message** (in Bible & message notes), or when you click **New file** in the dashboard's **Saved Transcripts** drawer. Saved transcripts, download links, and the **Save locally** toggle are available **only on the computer running the server** (for example at `https://localhost:5173/`) and are hidden and blocked (`403`) on other computers, laptops, phones, and OBS. The on/off choice is stored on the host in `transcript-settings.json` beside `config.json` (and reset to **off** by **Reset Settings to Defaults** without deleting saved files).

### Operator settings

The following values are saved immediately in browser storage:

- Audio source.
- Preferred microphone device.
- Language 1 and Language 2.
- Voice 1 and Voice 2 output switches.
- System instructions and translation hints.
- Repeat words already in the target language.
- Play on this Mac.
- Local playback volume.
- Subtitle pacing mode.
- Automatically Ignore Songs.
- Transcript font size.

Browser storage belongs to the exact origin and browser profile. For predictable restoration, always operate the host dashboard at `https://localhost:5173/` in the same browser profile. Private browsing, clearing site data, changing profiles, or opening the dashboard by network IP creates or uses a different settings store.

### Reset behavior

**Reset Settings to Defaults** asks for confirmation and restores:

| Setting | Default |
| --- | --- |
| Audio source | Default microphone |
| Microphone device | System default |
| Language 1 | English |
| Language 2 | Disabled |
| Voice 1 output | On |
| Voice 2 output | On |
| Repeat words already in the target language | Off |
| Play on this Mac | Off |
| Local volume | 100% |
| Subtitle Pace | Smooth (200 ms buffer) |
| Paraphrase unclear speech | Off (saved stop: Level 2 Natural Flow, Church style; resets to Off after each session) |
| Automatically Ignore Songs | Off |
| Save transcripts locally | Off |
| Transcript size | Medium |
| System instructions | Built-in church-sermon interpreter and short-phrase pacing prompt |

Reset does not delete the Gemini API key or any previously saved transcript files.

## 7. Play on this Mac and distributed audio

**Send translated audio** for Language 1 and Language 2 determines whether that translated audio is distributed to projector and phone clients. **Play on this Mac** controls only playback through the host computer's speakers.

Keep Play on this Mac off when host playback could feed back into the microphone or leak into a broadcast mix. Turning it off does not stop translated audio packets from reaching supported remote/projector clients.

## 8. Projector and phone setup

Use the HTTPS Projector Screen URL displayed by the dashboard.

1. Open it on the destination device.
2. Accept the certificate warning.
3. Confirm the connection dot becomes green.
4. Choose one-language or two-language layout as needed.
5. Enable translated audio on the viewer only if required.
6. Use wake lock on supported phones and tablets.

Subtitle state is retained by the local relay. A newly opened or reconnected viewer receives the current accumulated text immediately.

## 9. Remote microphone and laptop control

The full app stays on the Mac. On days when you bring a laptop:

1. Start Live Translate on the Mac. Leave the **Mac audio** window streaming.
2. Copy the **Laptop dashboard URL** from the share panel.
3. Open that URL on the laptop and accept the certificate warning once.
4. Confirm Audio Source is **Host Mac audio / remote microphone**.
5. Start, stop, and diagnose translation from the laptop.

The laptop dashboard uses the Mac's saved API key. It cannot replace that key. Do not start translation on the Mac dashboard and the laptop at the same time — one Gemini session at a time.

If you reload the laptop dashboard, press Start Translation again. The Mac audio window keeps capturing and reconnects by itself if the Mac server restarts. You do not need to walk back to the Mac unless that audio window was closed.

To send audio from a phone or another computer instead:

1. Select Host Mac audio / remote microphone on the operator dashboard.
2. Open the sender URL remotely without `?host=1` and accept the certificate warning.
3. Grant microphone permission.
4. Start streaming on the sender.
5. Verify the host input meter moves.
6. Start translation.

If the sender disconnects, the host displays a warning. Live audio is not retained for later replay; reconnect as soon as practical.

## 10. OBS setup

Paste the HTTP OBS Overlay URL into OBS once, not the HTTPS projector URL. That address stays the same:

```text
http://HOST-IP:5174/?obs=true
```

Change **OBS Language** on the dashboard whenever you need Both, Language 1, or Language 2. The already-open overlay updates through the local relay. You do not need a new Browser Source URL for each language.

Recommended Browser Source settings:

- Width: `1920`.
- Height: `1080`.
- Source visible and positioned above the camera/video source.
- **Control audio via OBS** off for text only.
- **Control audio via OBS** on only when translated speech should enter OBS.

A single lane is positioned in the upper half of the canvas. The OBS page is intentionally transparent, hides all controls, and remains blank until translation text arrives. Older URLs that include `lang=1`, `lang=2`, or `lang=both` still load; after the dashboard connects, its OBS Language selector is the live source of truth.

### OBS diagnostic sequence

1. Start translation and speak a complete test sentence.
2. Check the dashboard translation transcript.
3. Check the normal projector page.
4. Check the OBS source.

Interpret the result:

- Dashboard blank: investigate Gemini or audio input.
- Dashboard has words, projector blank: investigate the local subtitle relay.
- Projector has words, OBS blank: verify port `5174`, the source URL, OBS visibility/layer order, and refresh the Browser Source cache.
- OBS URL unavailable in a normal browser: verify both computers are on the same network and allow the host application through the firewall.

## 11. Automatically Ignore Songs

The saved **Automatically Ignore Songs** switch defaults to off and can be enabled or disabled without stopping an active translation session.

When enabled:

1. The browser loads the on-device MediaPipe/YAMNet classifier from the Live Translate server. Its runtime and model are bundled locally, so first use does not require access to an external CDN.
2. The same 16 kHz audio used by translation is classified locally, including microphone, system-audio, and network-audio sources.
3. Two consecutive song-like windows pause the audio feed, flush buffered audio with `audioStreamEnd`, stop pending translated playback, and ignore subsequent Gemini translation output. If a song runs past 90 seconds, the idle Gemini socket closes cleanly ahead of Google's 120-second inactivity timeout and reconnects automatically (bridged by the 1.5 s pre-roll buffer) when speech resumes.
4. The status under the switch changes to **Song detected — translation paused**.
5. Three consecutive speech-dominant windows resume translation automatically. Turning the switch off resumes immediately.

The filter deliberately fails open. If the model cannot load or inference stops, the dashboard reports **Detector unavailable** and continues translation instead of silently losing speech.

Detection is probabilistic. The thresholds are designed to avoid pausing a speaker over light background music, but loud music under speech, chanting, or unusual vocal sounds can still produce false results. Watch the dashboard status and use the switch as the live override. The normal **Pause input** control remains the manual backstop.

## 12. Subtitle pacing

The dashboard's saved **Subtitle Pace** selector, target languages, and **OBS Language** control are sent through the local relay so every projector, phone, and OBS overlay stays in sync.

### Smooth (default)

- Starts after a conservative 200 ms buffer following an idle gap.
- Does not reapply the full buffer between closely arriving chunks.
- Displays one-word updates under a light queue and groups two or three words when a backlog is available.
- Eases its timing gradually instead of jumping between fixed speeds.
- Operates from roughly `185 ms` down to `45 ms` per phrase tick.
- Forces catch-up when the oldest queued word approaches 1.5 seconds.
- Pauses up to `100 ms` at commas and `280 ms` at sentence endings, shortening those pauses during catch-up.

### Live (Legacy / Lowest Delay)

Live preserves the exact pre-change thresholds:

| Queue condition | Delay per word |
| --- | --- |
| Light | `160 ms` |
| Small backlog | `110 ms` |
| Medium backlog | `70 ms` |
| Large backlog | `30 ms` |

Live retains the original `350 ms` normal line-break pause and `150 ms` catch-up pause.

Both modes use sentence punctuation for semantic line breaks and a 60-character fallback for long lines. The built-in Gemini prompt requests short complete phrases, natural cadence, no repetition or revision of already emitted text, and no long response pauses. This prompt can improve structure, while the client queue remains responsible for deterministic screen timing. Neither mode changes the translated audio playback speed.

## 13. Bible verses and message notes

The **Bible & message notes** card on the dashboard sits between the audio meters and the transcripts (you can also set the projector's default **Projector Display** text size `S / M / L / XL / 2XL` — defaulting to `L` — visible lines `2 / 3 / 4 / 5` — defaulting to `3` — and **Font** — `Modern`, `Arial`, `Hyperlegible`, `Condensed`, `Clean Sans`, or `Serif` — under **Setup → Screens & extras**). Its settings are kept on the host Mac, so the Mac and any laptop or mobile dashboard stay in sync. By default, **Bible verse pop-ups** is **on** and **Summary & points on screens** is **off**.

### Verse pop-ups

When the preacher names a passage, the screens show it for the time set in **Verse stays** (one minute by default). Adjust **Bible text** (**Small (`S`)**, **Medium (`M`)**, **Large (`L`)** default, **Extra Large (`XL`)**, or **`2XL`**) to make scripture cards easier to read from the back of the sanctuary (works in both single-language and dual-language views):

- With **one language** on a screen, subtitles float near the top of the screen with room to extend downward for 4–5 large lines, and any active verse card displays clearly below them with generous scripture typography; when **Summary & points** is enabled, the summary and verses stack below.
- With **two languages**, a legible floating verse card sits at the top of each language's half without overlapping the subtitles.
- Each language gets its own Bible and numbering: English uses the **English Bible** setting (KJV by default, with NKJV, NIV, ESV, WEB, and ASV available), Romanian uses Cornilescu, Russian the Synodal translation (Psalm 23 shows as Псалом 22:1).
- If the preacher repeats the same verse, the card stays up instead of flashing again. A new verse replaces the old one.
- Hindi and Bulgarian have no Bible on the verse service, so those screens show the reference without text. A screen also shows the reference alone if the network is down and that chapter was never shown before.

References are recognized from the preacher's words and the English translation, in forms such as:

| Said | Shown |
| --- | --- |
| "Efeseni 2 cu 16", "1 Corinteni 15 la 19", "Galateni 2 20", "John 3:16" | Ephesians 2:16, 1 Corinthians 15:19, Galatians 2:20, John 3:16 |
| "1 Corinteni, capitolul 1 de la versetul 17", "Ioan 14, începând cu versetul 6" | 1 Corinthians 1:17, John 14:6 |
| "Psalm 5, 1 through 6", "Psalmul 5, de la 1 la 6" | Psalm 5:1–6 |
| "Psalms 1 through 4", "Psalmii 1 până la 4" | Psalms 1–4 (reference; the reading is then followed) |
| "Romans 8:28, 31 and 38" | those three verses on one card |
| "John 3:16 and 4:1" | John 3:16, then John 4:1 |
| "capitolul 3 din Ioan", "chapter 3 of the Gospel of John" | John 3 |
| "verse 28" right after a chapter | that verse of that chapter |

Names that are also ordinary words (Mark, John, Job, Acts) need a verse number or the word "chapter". A long passage shows its first six verses until the reading starts; then the card follows the reader.

### Following the reading

When a passage is read aloud, the verse card follows the reader: it shows the verse being read now and, dimmed, the next one, and moves on with each verse. It works for a passage that was announced, for one whose announcement Google misheard (Mark 15 heard as "Marcu 13"), and for a reading nobody announced, such as the Romanian school reciting a Psalm. A reading nobody announced appears after a few words, once two moments of the reading agree. The card stays while the reading continues and then times out as usual. **Reading now** in the dashboard card shows the verse being followed.

The words heard are compared with Cornilescu, so this works when the reader uses Cornilescu (or close to it) and speaks Romanian. Turn **Follow the reading** off to show only named references.

### Romanian on screen

- With **Verses also in Romanian** on, screens showing English (or Russian) also show the same verse from Cornilescu directly under it, at the same font size.
- Each projector and phone has a **Română** button among its layouts once the preacher has started speaking. It shows the preacher's own words as captions, as Google hears them (expect an occasional misheard word), with the verse and the notes in Romanian. Translated audio does not play in this layout.

### Which Bible

English uses the **English Bible** setting: King James (KJV, the default), New King James (NKJV), New International (NIV), English Standard (ESV), World English (WEB), or American Standard (ASV). Changing **English Bible** while a verse is on screen updates that card right away. Romanian uses Cornilescu and Russian the Synodal translation, the Bibles of Romanian and Russian-speaking evangelical churches.

**Clear screens** also removes the current verse and the recap. The summary stays until you turn it off or choose **New message**.

If a verse was missed, type it in **Show a verse** (for example `John 3:16`, `Romani 8:28`, `Psalm 23`) and choose **Show**. Click any verse under **Verses read** to show it again. **Hide verse now** removes the current card.

### Summary and points

When **Summary & points on screens** is switched on (off by default), about a minute into the sermon, screens that show **one language** fill the bottom half with the message's title, a two-sentence summary, the main points in order, and the verses read. The notes are written by Gemini from the transcript in every screen language, and they update about every minute and a half while the preacher speaks, and once more when the preacher pauses. When enabled, the preview in the card shows what the screens show.

- **Update now** rewrites the notes immediately.
- **Show recap** puts the whole message over the subtitles on every screen, both languages side by side, for up to two minutes. Use it at the end of the sermon. Choose **Hide recap** to remove it sooner.
- **New message** clears the notes and the verses list. Use it when the next preacher starts. Notes also start fresh by themselves after 30 minutes of silence.
- Leave **Summary & points on screens** off during announcements or when only subtitles and Bible verses are wanted; no AI notes are written while it is off, and verse pop-ups keep working. Turn **Bible verse pop-ups** off to stop verses appearing by themselves.

### On one screen only

Each projector and phone has two buttons under **Notes** in its control bar (each remembered by that device, defaulting to **Summary Off** and **Bible On**):

- **Summary On/Off** shows or hides the title, summary, points, verses read and the recap on that screen.
- **Bible On/Off** shows or hides the verse pop-ups on that screen.

So one projector can show only the verses while another shows only the summary. The dashboard switches still turn each one off for every screen. The OBS overlay never shows notes or verses.

## 14. Recovery and diagnostics

The dashboard provides:

- Local relay, Gemini session, and audio-source health states.
- Automatic Gemini reconnection with exponential delays up to eight seconds.
- Automatic local subtitle relay reconnection with exponential delays up to eight seconds.
- **Reconnect Now** for translation connections.
- **Restart Audio** for the current capture source.
- **Copy Diagnostics** for an operator-readable status report.
- **Check Updates** for the repository state.

Live audio is not queued while connections are unavailable. This prevents stale speech from being translated after a recovery.

## 15. Logs

The macOS launcher writes to:

```text
~/Library/Logs/LiveTranslate.log
```

To view recent entries:

```bash
tail -100 "$HOME/Library/Logs/LiveTranslate.log"
```

The browser dashboard also includes System Status Logs and a Copy Diagnostics control.

## 16. Common problems

### Clicking the Dock app resets the dashboard

If the running session is already the current version, a second launch displays an Already Running dialog and leaves it untouched when **OK** is selected. If a newer pulled version is waiting, the Dock app asks; choose **Keep Running** to protect the live session or **Restart and Update** to apply the new build. If translation is running, Keep Running is the default. If a navigation still reaches the dashboard during a live session, the browser guard requires another explicit confirmation before the translation can be destroyed.

### Changes are not visible after an update

Double-click `update-live-translate.command` in the repository, or `git pull` and click the Dock icon. If a server is already running, confirm **Restart and Update**, then confirm the footer version after the new dashboard opens.

### Settings do not appear to persist

Use the same browser profile and exact `https://localhost:5173/` address. Check whether private browsing or automatic site-data deletion is enabled. The Gemini API key uses host configuration, but operator preferences use browser storage.

### The OBS page is blank

Blank is normal before translated words arrive. If the projector shows translated words and OBS remains blank, refresh the OBS Browser Source cache and verify the HTTP port `5174` address.

### The projector shows a certificate warning

This is expected for the local self-signed certificate. Confirm that the IP belongs to the trusted Live Translate host before proceeding.

### The Dock app reports that Node.js is missing

Install Node.js 22 LTS or another version allowed by `package.json`: Node 20.19+ or Node 22.12+.

### Verses or notes do not appear

- Check the status beside **Message notes** on the dashboard. An error there (for example a Gemini quota message) affects only the notes; subtitles keep running.
- Notes appear only on screens showing one language. On two-language screens, use **Show recap**.
- A reading is followed only while the words heard match the Bible text; if the reader uses another translation or paraphrases, the card keeps the last verse matched. If the card ever shows the wrong verse, choose **Hide verse now** or turn **Follow the reading** off.
- Check that **Summary** and **Bible** are **On** in that screen's control bar.
- A verse shows without its text when that language has no Bible on the verse service, or when the network or the verse service (api.getbible.net) is down and the chapter was never loaded before. Romanian verses still show once the whole Romanian Bible has been downloaded (it is kept on the host).

### Port already in use

Port `5173` is reserved for the HTTPS application and `5174` for OBS. Stop the conflicting service or the old Live Translate server before starting again.
