# Live Translate

![Version](https://img.shields.io/badge/version-v1.7.2-e06c50?style=flat-square)
![Live Speech Model](https://img.shields.io/badge/Live%20Speech-Gemini%204%20Live%20Translate-4285F4?style=flat-square)
![Notes Model](https://img.shields.io/badge/Message%20Notes-Gemini%204%20Hydrogen-34A853?style=flat-square)
![Paraphrasing](https://img.shields.io/badge/Paraphrasing-Gemini%20Flash--Lite-FBBC04?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-20.19%2B%20%7C%2022.12%2B-339933?style=flat-square)

Live Translate is a low-latency, real-time church and event voice translation application powered by **Google Gemini 4 Live Translate** (`models/gemini-4-live-translate`, `v1beta` WebSocket API), **Gemini 4 Hydrogen** (`gemini-4-hydrogen`) for optional live sermon notes, and **Gemini Flash-Lite** for optional 4-level subtitle paraphrasing. It translates one audio source into one or two target languages simultaneously, plays natural translated speech, matches spoken Bible passages against real translations, and distributes rolling subtitles and audio to projectors, phones, and OBS across a local network.

The current application version is `v1.7.2`. See [Changelog](./docs/CHANGELOG.md) for what changed and why.

## What's New in `v1.7.x`

| Upgrade | Benefit for Live Services |
| :--- | :--- |
| **Smooth Dual-Language Bible Cards (`v1.7.2`)** | Places each language's Bible verse cleanly **below** its top-anchored subtitles with quick fade-in (`200 ms`) and fade-out (`180 ms`) transitions while keeping subtitle font size 100% locked—eliminating vertical jumps, font shrinking, and mid-sentence re-wrapping. |
| **`models/gemini-4-live-translate`** | Cuts initial translation startup roughly in half (**under 2 seconds**), extends continuous streaming up to **60 minutes** with transparent server-side refreshes, improves cross-language fidelity across 70+ languages, and adds built-in **speaker echo handling**. |
| **Faster Bible Read-Along (`v1.7.1`)** | Advances to the immediate next verse on **4 matching words** (2 trigrams) during active readings—catching **100% (42/42)** of verses in recorded Psalms 50–51 benchmarks up to **1.07 s faster**, pre-fetching announced and upcoming chapters in the background, and cutting redundant relay broadcasts by **~70%**. |
| **`gemini-4-hydrogen` Message Notes** | Upgrades live sermon summaries to `gemini-4-hydrogen` (with `gemini-3.5-flash-lite` fallback and deprecated `temperature` removed) to cut fabricated claims by >5× while staying grounded strictly in the transcript. |
| **120 s Inactivity Timeout Resilience** | Automatically flushes buffered speech (`audioStreamEnd`) and cleanly parks idle Gemini sockets after **90 seconds** during long worship songs or mic mutes, then reconnects seamlessly (bridged by the 1.5 s pre-roll buffer) when speech resumes—eliminating `WS 1008` session drops. |

## Screenshots

### Translation dashboard (`v1.7.1`)

![Main Translation Dashboard](./screenshots/dashboard.png)

### Sanctuary projector with live Bible verse pop-ups

![Projector Subtitles Screen](./screenshots/projector.png)

## Architecture

```mermaid
flowchart LR
    MIC["Pulpit Mic / Mixer / Remote Audio\n16 kHz PCM (100 ms frames)"] --> HOST["Live Translate Host\nHTTPS :5173 + OBS HTTP :5174"]
    HOST -->|"WebSocket Proxy (v1beta)\n1 or 2 target languages"| G4LT["Gemini 4 Live Translate\nmodels/gemini-4-live-translate"]
    G4LT -->|"24 kHz Translated Audio\n+ Input/Output Captions"| HOST
    HOST -->|"Optional 4-Level Polish"| PARA["Gemini Flash-Lite\nOptional Live Paraphrasing"]
    HOST -->|"Live Transcript"| G4H["Gemini 4 Hydrogen\nOptional Message Notes"]
    HOST -->|"Rule-Based Verse Match\n+ Reading Follow"| BIBLE["Local Bible Cache\nKJV / NKJV / NIV / ESV / Cornilescu / Synodal"]
    HOST -->|"WSS Local Relay"| PROJ["Sanctuary Projectors & Phones\nSubtitles, Audio, Bible Cards, Notes"]
    HOST -->|"HTTP :5174 (No Cert Prompt)"| OBS["OBS Studio Overlay\n1080p Transparent Captions"]
```

## Highlights

- Powered by **`models/gemini-4-live-translate`** with <2 s translation startup, 60-minute continuous sessions, and built-in speaker echo handling.
- Microphone, system-audio, or remote network-audio input at 16 kHz PCM.
- One or two concurrent Gemini translation sessions.
- Low-latency translated speech playback at 24 kHz.
- Independent **Send translated audio** switches for Language 1 and Language 2.
- A safety-oriented **Play on this Mac** control that defaults to off.
- **Repeat words already in the target language** defaults to off.
- The Gemini API key is saved on this computer and never shown again after that.
- Remembered operator settings with a **Reset Settings to Defaults** button.
- **Bible verse pop-ups**: when the preacher names a passage, its text appears on the screens for a minute in each language's own Bible (KJV, NKJV, NIV, ESV, WEB, ASV, Cornilescu, Synodal, and more), in full side-to-side high-contrast typography (`S–2XL`). While a passage is read aloud, the card **follows the reading** verse by verse.
- **Romanian on screen**: the verse also from Cornilescu, and a **Română** layout with the preacher's own words as captions.
- **Message notes** on one-language screens: the sermon's title, summary, main points, and verses read, written by **Gemini 4 Hydrogen** (`gemini-4-hydrogen`, fallback `gemini-3.5-flash-lite`) and updated as the preacher speaks, with an end-of-sermon recap.
- **Optional 4-level live subtitle paraphrasing** (off by default): cleans up mumbled or unstructured speech via Flash-Lite while keeping voice audio direct and live Bible readings verbatim.
- **Optional Full-Screen mode & Pause Fade**: expand subtitles across the whole screen when no verse is active, and gently glide lines away after a selectable pause (`6s` / `10s` / `15s`).
- **Opt-in local transcript storage**: host-computer-only crash-safe `.jsonl` + `.md` archive with inline preview and downloads.
- Selectable **Smooth** subtitle pacing with a 200 ms buffer, plus the original **Live** pacing mode.
- An optional live **Automatically Ignore Songs** filter (bundled local MediaPipe/YAMNet) that flushes audio, cleanly parks idle sockets after 90 s ahead of Google's 120 s timeout, and auto-reconnects when speech resumes.
- A projector/phone subtitle page with wake lock and automatic reconnection.
- A certificate-free OBS Browser Source endpoint on local HTTP port `5174`.
- A remote microphone page for another computer or phone.
- Connection health, diagnostics, manual recovery controls, and one-click Windows & macOS updates.
- A gunmetal-gray dashboard with coral, amber, and green status accents.

## Network addresses and ports

| Purpose | Protocol and port | Typical address |
| --- | --- | --- |
| Local dashboard | HTTPS `5173` | `https://localhost:5173/` |
| Laptop operator dashboard | HTTPS `5173` | `https://192.168.1.67:5173/` |
| Projector/phone subtitles | HTTPS `5173` | `https://192.168.1.67:5173/subtitles.html` |
| Mac audio / remote microphone | HTTPS `5173` | `https://192.168.1.67:5173/audio-sender.html?host=1` |
| OBS Browser Source | HTTP `5174` | `http://192.168.1.67:5174/?obs=true` |

Use `localhost` only on the Mac that is running Live Translate. Other computers must use the network address displayed by the dashboard.

The Mac remains the host: it runs the server, keeps the Gemini API key, and captures audio. On days when you bring a laptop, open the **Laptop dashboard URL** from the Mac's share panel. The laptop can start/stop translation and read diagnostics while the Mac audio window keeps sending the mixer or microphone. If you restart the server from the laptop or Mac, that audio window reconnects by itself.

The dashboard, API-key configuration, projector page, and microphone page remain on HTTPS. The OBS-only listener uses HTTP because OBS can silently reject the application's self-signed HTTPS certificate. Port `5174` exposes only the subtitle overlay, its compiled assets, and the subtitle WebSocket; it does not expose the dashboard or configuration API.

## Requirements

- Node.js `20.19` or newer in the Node 20 line, or Node.js `22.12` or newer.
- npm and Git.
- A Gemini API key.
- Chrome, Edge, or Safari for the dashboard and shared browser pages.
- Both computers on the same local network for projector, remote microphone, or remote OBS use.

## Quick start

```bash
git clone https://github.com/DorelRoata/LiveTranslation.git
cd LiveTranslation
npm ci
npm run start:app
```

Open `https://localhost:5173/` on the host Mac. Enter the Gemini API key once. Later launches use the saved key without displaying it. Translation talks to Gemini through the local app, so the key never appears in the dashboard connection URL.

For source development with hot reload:

```bash
npm run dev
```

## Windows Easy Setup (No Pre-Installed Tools Needed)

For church sound/media computers running Windows:

1. Download **`LiveTranslate-Windows.zip`** from the [GitHub Releases page](https://github.com/DorelRoata/LiveTranslation/releases/latest) (or click **Code → Download ZIP** on GitHub) and extract the folder.
2. Double-click **`install-windows.bat`**.
3. The installer:
   - Uses the bundled portable Node.js runtime (or downloads portable Node.js automatically on first run—you do **not** need to install Node.js or Git).
   - Copies the application to `%LOCALAPPDATA%\LiveTranslation-App`.
   - Places a **Live Translate** shortcut on your **Windows Desktop** and **Start Menu**.
   - Opens the **First-Time Setup Wizard** in your browser (`https://localhost:5173/`) to guide you through pasting your church's Gemini API key, choosing languages (pre-configured for Romanian → English), testing your pulpit microphone, and connecting projectors/OBS.

### Updating on Windows

- Every time you open the **Live Translate** Desktop shortcut (or `start-windows.bat`), it checks GitHub Releases for a newer version and offers a one-click **Update and Start** prompt while keeping your saved API key (`%APPDATA%\LiveTranslation\config.json`), Bible cache, and settings untouched.
- You can also double-click **`update-windows.bat`** at any time to check for and install the latest release immediately.

### Publishing a New Release for Other Churches

Pushing to the `release` branch (e.g. `git push origin main:release`) or pushing a version tag (`v*`) triggers `.github/workflows/release.yml`, which runs tests, builds the production `dist/` assets, bundles portable `node.exe` for Windows, and publishes `LiveTranslate-Windows.zip` to GitHub Releases.

## macOS Dock app

After cloning the repository and running `npm ci`, double-click:

```text
install-mac-app.command
```

The installer places `Live Translate.app` in `~/Applications` and links it to the current repository. You can drag that app to the Dock.

The Dock app:

- Finds a compatible Node.js installation.
- Checks dependency integrity and installs missing dependencies when necessary.
- Builds the production dashboard when required.
- Starts the HTTPS dashboard on port `5173` and the OBS overlay on port `5174`.
- Opens the operator dashboard and a **Mac audio** window that keeps capturing after a server restart.
- Prevents the Mac from sleeping while Live Translate is running.
- Waits for the dashboard to become ready before opening it.
- Writes startup output to `~/Library/Logs/LiveTranslate.log`.
- Protects local or diverged Git work from automatic updates.

If Live Translate is already running and the current session is up to date, clicking the Dock icon does not start another server. It displays an **Already Running** dialog. Choose **OK** to leave the session untouched or **Open Dashboard** to navigate to it.

If you have already pulled a newer revision, or the dashboard build is stale, the Dock icon offers **Keep Running** or **Restart and Update**. Restarting stops the current dashboard, rebuilds if needed, and starts the pulled version. You do not need to rebuild by hand. If translation is currently running, **Keep Running** is the default so a Dock click cannot kill a live sermon.

While translation is active, the dashboard also asks for confirmation before a browser reload, tab close, or navigation can destroy the live Gemini session. This browser guard is a second layer of protection if someone clicks through the launcher or tries to refresh the page during an event.

Do not delete or move the linked repository. If it moves, run `install-mac-app.command` again from the new location. This is one of the few cases that requires reinstalling the Dock app.

## Updating the Mac app

Normal code updates do **not** require reinstalling `Live Translate.app`.

To install an update, double-click:

```text
update-live-translate.command
```

That pulls `origin/main`, then opens the Dock app. If Live Translate is already running with an older build, the Dock icon asks before restarting. Choose **Restart and Update** to rebuild if needed and open the new dashboard, or **Keep Running** to leave the current session untouched.

You can also `git pull` and click the Dock icon. A pulled update still requires that Restart and Update confirmation when a server is already running.

The launcher still offers **Update and Start** on a cold start when GitHub is ahead and the files have not been pulled yet. Interrupted updates use transaction markers and backups so the previous revision can be recovered safely.

The **Check Updates** control in Connection Health reports whether a newer commit is available.

## Saved settings and safety defaults

The Gemini API key is stored in the current user's private application configuration at:

```text
~/Library/Application Support/LiveTranslation/config.json
```

The file is created with user-only permissions. API-key configuration is available only from the host computer. After it is saved, the dashboard hides the key field. Replacing it requires an explicit Replace key action, then Save key.

Operator preferences are stored in browser storage for the dashboard origin. They are saved as soon as they change and restored on the next dashboard load. This includes the audio source and microphone, target languages, OBS language, voice-output switches, system instructions, subtitle pacing, automatic song filtering, target-language repeat, Play on this Mac, local volume, and transcript font size. Language, pacing, and OBS layout changes are sent to every projector, phone, and OBS overlay on the local relay.

Important defaults include:

- Play on this Mac: off.
- Repeat words already in the target language: off.
- Audio source: system default microphone.
- Language 1: English.
- Language 2: disabled.
- Voice 1 and Voice 2 output: on.
- Local volume: 100%, but silent while Play on this Mac is off.
- Subtitle Pace: Smooth with a 200 ms start buffer.
- Automatically Ignore Songs: off.
- Save transcripts locally: off.
- Transcript size: medium.

**Reset Settings to Defaults** restores operator preferences but deliberately keeps the saved Gemini API key and any previously saved transcript files.

Browser storage is scoped to the exact address. Use `https://localhost:5173/` consistently on the host Mac; a different browser profile or a network-IP dashboard address has separate browser settings.

## Projector and phone subtitles

Copy the **Projector Screen URL** from the dashboard. On the projector computer or phone:

1. Open the exact HTTPS URL.
2. Accept the self-signed certificate warning by choosing **Advanced** and proceeding.
3. Wait for the green connection indicator.
4. Start translation on the dashboard.

Subtitle viewers automatically reconnect after network or server interruptions and receive the current subtitle history after reconnecting. Wake lock can keep supported phone screens awake.

The projector controls are a fixed overlay and hide three seconds after the last pointer, touch, or keyboard activity, even when a control still has focus. Subtitle lanes use the full viewport, default to **Large (`L`)** text and **3 lines** (with **`S`–`2XL`** text sizes, **2–5 lines**, and selectable **Fonts** — Modern, Arial, Hyperlegible, Condensed, Clean Sans, and Serif — available on both the dashboard and the projector for small monitors through long sanctuaries), scale against both width and height, and retain a bottom safe area to prevent clipping. When only one language is selected on projectors and phones, subtitles float near the top of the screen while extending further downward to fit up to 5 large lines cleanly above Bible verses and notes.

## Bible verses and message notes

When the preacher names a passage ("Efeseni 2 cu 16", "John 3:16"), every projector and phone shows the verse for a minute (**Bible verse pop-ups** is **on** by default; **Summary & points** is **off** by default). A screen showing one language uses its middle-to-lower region for the verse and, when enabled, message notes (title, short summary, main points, and verses read). With two languages on screen, the verse card sits cleanly without covering the subtitle text, and **Show recap** opens the whole message over both.

- Verse pop-ups come from references recognized on the host in the preacher's words and the English translation. No AI decides which verse to show.
- While a passage is read aloud, the card shows the verse being read and the next one. The host compares the words heard with the spoken language's Bible (Cornilescu for Romanian), indexed in a worker thread from the same cache, so a reading is followed even when its reference was misheard or never announced.
- Screens showing one language also show the verse in the spoken language's Bible, and projectors and phones offer the spoken language itself (**Română**) as a layout.
- Verse text comes from the getBible API (`api.getbible.net`) for public-domain translations (KJV, WEB, ASV, Cornilescu, Synodal), `bolls.life` for NKJV and ESV, and GitHub/jsDelivr (`aruljohn/Bible-niv`) for NIV, and is cached on the host in `bible-cache` beside `config.json`.
- When **Summary & points** is enabled, notes are written by **Gemini 4 Hydrogen** (`gemini-4-hydrogen`, falling back to `gemini-3.5-flash-lite`) using the saved API key, about every minute and a half while the preacher speaks. This is separate from the Live Translate connection and does not affect it.
- The **Bible & message notes** card on the dashboard turns **Bible verse pop-ups** and **Summary & points** on or off for every screen, adjusts the **Bible text** size (**Small (`S`)**, **Medium (`M`)**, **Large (`L`)** default, **Extra Large (`XL`)**, **`2XL`**) for both single- and dual-language views, sets how long a verse stays, starts notes for a new preacher, and shows any verse on demand. Each screen can also toggle **Summary** or **Bible** for itself. The OBS overlay never shows them.

Settings are saved on the host in `message-notes.json` beside `config.json`.

## Saved local transcripts

Local transcript saving is **off by default**. Turn on the **Save locally** toggle next to **Live Transcripts** to save live speech, translations, Bible verses read, and generated message notes on the host computer in a `transcripts` folder beside `config.json` (`~/Library/Application Support/LiveTranslation/transcripts/` on macOS, `%APPDATA%\LiveTranslation\transcripts\` on Windows, `~/.config/LiveTranslation/transcripts/` on Linux; overridable with `LIVE_TRANSLATION_TRANSCRIPTS_DIR`).

- When enabled, each session is stored as a crash-safe append-only `.jsonl` journal and an atomically updated `.md` Markdown transcript with `[HH:MM:SS]` timestamped paragraphs for every active language.
- Transcript storage, the **Save locally** switch, and **Saved Transcripts** downloads are available **only on the local computer running the server** (hidden and blocked on other computers, laptops, phones, and OBS). Turning **Save locally** off finishes and saves the current file and stops recording further words; the preference is saved in `transcript-settings.json` beside `config.json`.
- Open **Saved Transcripts** below the live transcript panels on the host dashboard to view the exact folder path, preview any saved session inline, download `.md` / `.txt` / `.json`, start a new file, or delete old files.
- **Clear screens** and automatic Gemini session refreshes never erase or split the saved transcript; a new file starts on **New file**, **New message**, or after 30 minutes of silence.

## Remote microphone and laptop control

The full app stays on the Mac. Some days you can operate it from a laptop on the same Wi-Fi:

1. Start Live Translate on the Mac as usual. Leave the **Mac audio** window open and streaming.
2. Copy the **Laptop dashboard URL** from the Mac share panel.
3. On the laptop, open that HTTPS address and accept the certificate warning once.
4. Set **Audio Source** to **Host Mac audio / remote microphone**.
5. Start translation on the laptop. Diagnostics, language, OBS, and projector controls all work there.

The Mac audio window keeps the microphone running if you restart the server. It retries on its own. You do not need to walk back to the Mac unless that window was closed or the Mac went to sleep.

To send audio from a phone or another computer instead of the host Mac window, open `/audio-sender.html` without `?host=1`, grant microphone access, and select **Start Streaming**.

## OBS live-stream overlay

1. In OBS, add a **Browser** source.
2. Copy the dedicated **OBS Overlay URL**. It stays `http://HOST-IP:5174/?obs=true` even when you change languages.
3. Paste it once into an OBS Browser Source. You do not need to edit that address again unless the host computer's IP changes.
4. Choose **Both Languages**, **Language 1 Only**, or **Language 2 Only** in the dashboard's **OBS Language** selector. The already-open overlay follows that choice live.
5. Set the Browser Source width and height to `1920 × 1080`, or match the OBS canvas.
6. Keep **Control audio via OBS** disabled for text-only output. Enable it only when translated speech should enter the OBS mix.

OBS mode hides controls and the connection indicator and makes the page background transparent. A completely blank overlay is expected before translated words arrive.

When one language is selected, it uses the upper half of the canvas. If the projector displays words but OBS does not, verify the `http://...:5174/?obs=true` address, confirm the source eye is enabled and above the video source, and use **Refresh cache of current page** in the Browser Source properties. An older Browser Source that still has `&lang=1` or `&lang=2` in the URL continues to work; language now follows the dashboard either way.

## Mixed-language microphone routing

When two microphones are combined into the same input, Live Translate cannot reliably identify and remove one speaker's language without speech classification and added delay. For a dependable live setup, send both microphones to the room's main mix, but send only the original speaker's microphone to a separate mixer AUX/USB bus selected as Live Translate's input. The speakers can continue alternating naturally; no pause or language detector is required.

## Automatic song filtering

**Automatically Ignore Songs** is a saved dashboard switch that defaults to off and remains available while translation is running. When enabled, the browser loads Google's MediaPipe/YAMNet audio classifier and analyzes the existing 16 kHz audio locally for speech, singing, and music-related events.

- Two consecutive song-like windows are required before pausing, preventing a brief musical sound from stopping a speaker.
- Three consecutive speech-dominant windows are required before resuming.
- While paused, new audio is not sent to Gemini, pending translated playback is stopped, and new translation output is discarded. Buffered audio is flushed (`audioStreamEnd`) and if a song lasts past 90 seconds the idle Gemini socket closes cleanly ahead of Google's 120-second inactivity timeout, then reconnects automatically (bridged by the 1.5 s pre-roll buffer) when speech resumes.
- Turning the switch off resumes translation immediately.
- If the classifier cannot load or fails, the filter fails open: the dashboard shows an error and translation continues normally.

The MediaPipe WebAssembly runtime and YAMNet model are served locally by Live Translate. Song detection therefore does not depend on the dashboard browser reaching jsDelivr or Google Cloud Storage during an event. Detection is probabilistic. Speech over loud music and unusual vocal sounds can cause false results, so the dashboard status and live switch remain the operator override.

## Subtitle pacing

The saved **Subtitle Pace** setting offers two modes:

- **Smooth (default):** waits 200 ms after an idle period, displays short one-to-three-word phrases, eases continuously from about `185 ms` toward `45 ms` as backlog grows, and targets a maximum oldest-word delay of 1.5 seconds. Commas and sentence endings receive natural pauses that shrink during catch-up.
- **Live (Legacy / Lowest Delay):** preserves the original immediate word-by-word thresholds of `160`, `110`, `70`, and `30 ms`, with the original line-break pauses.

Both modes use sentence punctuation (`.`, `?`, `!`) and a 60-character fallback for line locking. The client-side subtitle queue provides deterministic screen pacing without altering Gemini's spoken translation speed.

## Browser and macOS permissions

Microphone and system-audio capture require a secure context, so the dashboard and shared capture pages use HTTPS with a locally generated certificate.

- Allow microphone access in the browser prompt.
- On macOS, enable the browser under **System Settings → Privacy & Security → Microphone** when necessary.
- For system audio, enable the browser under **System Settings → Privacy & Security → Screen & System Audio Recording**.
- If a remote browser displays a privacy warning for port `5173`, proceed only when the address matches the trusted Live Translate host on your local network.

## Troubleshooting and detailed operations

See [Operator Guide](./docs/OPERATOR_GUIDE.md) for the complete operating workflow, diagnostics, update recovery, OBS checks, saved-setting behavior, and common failure cases.

See [Engineering Notes & Lessons Learned](./docs/ENGINEERING_NOTES.md) for documented architectural decisions, failed API experiments to avoid, and technical constraints.
