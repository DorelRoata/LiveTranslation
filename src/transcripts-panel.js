// Dashboard controls for host-side local transcript storage: live saving
// indicator, quick Markdown download, and collapsible Saved Transcripts archive
// with inline preview, multi-format export, and session management.
import { getLanguageName } from './system-setup.js';

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSessionDate(iso, fallbackId = '') {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return fallbackId;
  return new Date(ms).toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatLanguages(languages = {}) {
  const parts = [];
  if (languages.source) parts.push(getLanguageName(languages.source, languages.source.toUpperCase()));
  const targets = [];
  if (languages.lang1) targets.push(getLanguageName(languages.lang1, languages.lang1.toUpperCase()));
  if (languages.lang2) targets.push(getLanguageName(languages.lang2, languages.lang2.toUpperCase()));
  if (parts.length && targets.length) return `${parts[0]} → ${targets.join(' + ')}`;
  if (targets.length) return targets.join(' + ');
  if (parts.length) return parts[0];
  return 'Live transcript';
}

function formatWordsLabel(words) {
  const count = Number(words) || 0;
  return `${count.toLocaleString()} ${count === 1 ? 'word' : 'words'}`;
}

export function createTranscriptsPanel({ send, log = () => {}, isRemote = false }) {
  const $ = id => document.getElementById(id);
  const ui = {
    saveBar: document.querySelector('.transcript-save-bar'),
    pill: $('transcript-save-pill'),
    pillText: $('transcript-save-pill-text'),
    downloadCurrentBtn: $('download-current-transcript-btn'),
    panel: $('transcript-archive-panel'),
    count: $('transcript-archive-count'),
    statusPill: $('transcript-archive-status'),
    modeNote: $('transcript-archive-mode-note'),
    autosaveToggle: $('transcript-autosave-toggle'),
    newSessionBtn: $('transcript-new-session-btn'),
    refreshBtn: $('transcript-refresh-btn'),
    folderPath: $('transcript-folder-path'),
    copyPathBtn: $('transcript-copy-path-btn'),
    hint: $('transcript-archive-hint'),
    empty: $('transcript-sessions-empty'),
    list: $('transcript-sessions-list'),
    previewBox: $('transcript-preview-box'),
    previewTitle: $('transcript-preview-title'),
    previewContent: $('transcript-preview-content'),
    previewCopyBtn: $('transcript-preview-copy-btn'),
    previewDownloadBtn: $('transcript-preview-download-btn'),
    previewCloseBtn: $('transcript-preview-close-btn'),
    previewFormatBtns: Array.from(document.querySelectorAll('.transcript-preview-format-btn'))
  };

  let state = {
    enabled: false,
    available: true,
    directory: '',
    currentSession: null,
    lastError: ''
  };
  let localAvailable = !isRemote;
  let sessions = [];
  let connected = false;
  let refreshTimer = null;
  let previewSessionId = '';
  let previewFormat = 'md';
  let previewBody = '';
  let previewRequestSeq = 0;

  function applyAvailability() {
    if (ui.saveBar) ui.saveBar.hidden = !localAvailable;
    if (ui.panel) {
      ui.panel.hidden = !localAvailable;
      if (!localAvailable) ui.panel.open = false;
    }
  }

  function setHint(text = '', isError = false) {
    if (!ui.hint) return;
    ui.hint.textContent = text;
    ui.hint.hidden = !text;
    ui.hint.classList.toggle('error', Boolean(isError));
  }

  function renderHeaderAndStatus() {
    const enabled = Boolean(state.enabled);
    const hasError = Boolean(state.lastError);
    const current = state.currentSession;
    const activeWords = current?.words?.total || 0;

    if (ui.autosaveToggle && document.activeElement !== ui.autosaveToggle) {
      ui.autosaveToggle.checked = enabled;
    }

    if (ui.folderPath) {
      ui.folderPath.textContent = state.directory || 'Host config folder / transcripts';
      ui.folderPath.title = state.directory || '';
    }
    if (ui.copyPathBtn) ui.copyPathBtn.disabled = !state.directory;

    let pillState = 'off';
    let pillLabel = 'Not saving';
    if (!connected && !state.directory) {
      pillState = 'off';
      pillLabel = 'Host disconnected';
    } else if (hasError) {
      pillState = 'error';
      pillLabel = 'Save warning';
    } else if (enabled) {
      pillState = current ? 'active' : 'ready';
      pillLabel = current ? `Saved · ${formatWordsLabel(activeWords)}` : 'Ready to save';
    }

    if (ui.pill) {
      ui.pill.dataset.state = pillState;
      ui.pill.title = hasError
        ? `Transcript save warning: ${state.lastError}`
        : (state.directory ? `Open saved transcripts (${state.directory})` : 'Open saved transcripts');
    }
    if (ui.pillText) ui.pillText.textContent = pillLabel;

    if (ui.downloadCurrentBtn) {
      ui.downloadCurrentBtn.disabled = !current?.id;
      ui.downloadCurrentBtn.title = current?.id
        ? `Download current transcript (${current.id}.md)`
        : (enabled
          ? 'Current transcript downloads become available once speech is captured.'
          : 'Turn on Save locally to capture and download the current transcript.');
    }

    if (ui.statusPill) {
      ui.statusPill.dataset.state = pillState;
      ui.statusPill.textContent = hasError
        ? 'Save warning'
        : (enabled ? (current ? 'Saving live' : 'Save on') : 'Save off');
    }

    if (ui.modeNote) {
      ui.modeNote.textContent = enabled
        ? 'Local transcript saving is on. Live speech and translations are saved automatically in Markdown (.md) and journal (.jsonl) files.'
        : 'Local transcript saving is off. Turn on "Save locally" above to save live speech and translations on the host computer.';
    }

    if (ui.empty) {
      ui.empty.textContent = enabled
        ? 'No saved transcripts yet. Files will appear here automatically as soon as speech is captured.'
        : 'No saved transcripts yet. Turn on "Save locally" above to save live speech and translations as Markdown (.md) and journal (.jsonl) files.';
    }

    if (ui.count) {
      ui.count.textContent = sessions.length === 1 ? '1 file' : `${sessions.length} files`;
    }

    if (ui.newSessionBtn) {
      ui.newSessionBtn.disabled = !current?.id;
    }

    if (hasError) {
      setHint(`Transcript save warning: ${state.lastError}`, true);
    }
  }

  function renderPreviewFormatButtons() {
    for (const btn of ui.previewFormatBtns) {
      const active = btn.dataset.format === previewFormat;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  async function downloadSession(id, format = 'md') {
    if (!id) return;
    setHint('');
    try {
      const response = await fetch(`/api/transcripts/${encodeURIComponent(id)}?format=${encodeURIComponent(format)}&download=1`, {
        cache: 'no-store'
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || `Download failed (HTTP ${response.status}).`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `transcript-${id}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setHint(`Downloaded transcript-${id}.${format}.`);
    } catch (error) {
      setHint(error.message || 'Unable to download transcript.', true);
      log(`Transcript download failed: ${error.message}`, 'error');
    }
  }

  async function openPreview(id, format = previewFormat) {
    if (!id || !ui.previewBox || !ui.previewContent) return;
    previewSessionId = id;
    previewFormat = format;
    const seq = ++previewRequestSeq;
    renderPreviewFormatButtons();
    ui.previewBox.hidden = false;
    const match = sessions.find(item => item.id === id);
    if (ui.previewTitle) {
      ui.previewTitle.textContent = match?.title || formatSessionDate(match?.startedAt, id);
    }
    ui.previewContent.textContent = 'Loading transcript…';
    previewBody = '';

    try {
      const response = await fetch(`/api/transcripts/${encodeURIComponent(id)}?format=${encodeURIComponent(format)}`, {
        cache: 'no-store'
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || `Could not load transcript (HTTP ${response.status}).`);
      }
      const text = await response.text();
      if (seq !== previewRequestSeq) return;
      previewBody = text;
      ui.previewContent.textContent = text || '(Empty transcript)';
    } catch (error) {
      if (seq !== previewRequestSeq) return;
      ui.previewContent.textContent = error.message || 'Unable to load transcript.';
      setHint(error.message || 'Unable to load transcript.', true);
    }
  }

  function closePreview() {
    previewSessionId = '';
    previewBody = '';
    if (ui.previewBox) ui.previewBox.hidden = true;
    if (ui.previewContent) ui.previewContent.textContent = '';
  }

  async function deleteSession(item) {
    const label = item.title || formatSessionDate(item.startedAt, item.id);
    const confirmText = item.active
      ? `Delete the live transcript "${label}" from the host computer? This permanently removes both its .md and .jsonl files.`
      : `Delete the saved transcript "${label}" from the host computer? This permanently removes both its .md and .jsonl files.`;
    if (!window.confirm(confirmText)) return;

    setHint('');
    try {
      const response = await fetch(`/api/transcripts/${encodeURIComponent(item.id)}`, {
        method: 'DELETE'
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Delete failed (HTTP ${response.status}).`);
      if (previewSessionId === item.id) closePreview();
      setHint(`Deleted transcript ${item.id}.`);
      await refresh();
    } catch (error) {
      setHint(error.message || 'Unable to delete transcript.', true);
      log(`Transcript delete failed: ${error.message}`, 'error');
    }
  }

  function renderSessionList() {
    if (!ui.list || !ui.empty) return;
    ui.empty.hidden = sessions.length > 0;
    ui.list.replaceChildren(...sessions.map(item => {
      const li = document.createElement('li');
      li.className = `transcript-session-item${item.active ? ' is-live' : ''}`;

      const main = document.createElement('div');
      main.className = 'transcript-session-main';

      const top = document.createElement('div');
      top.className = 'transcript-session-top';

      const title = document.createElement('strong');
      title.className = 'transcript-session-title';
      title.textContent = item.title || formatSessionDate(item.startedAt, item.id);
      top.append(title);

      if (item.active) {
        const badge = document.createElement('span');
        badge.className = 'transcript-live-badge';
        badge.textContent = 'Live';
        top.append(badge);
      }

      const meta = document.createElement('div');
      meta.className = 'transcript-session-meta';
      const metaParts = [
        item.title ? formatSessionDate(item.startedAt, item.id) : item.id,
        formatLanguages(item.languages),
        formatWordsLabel(item.words?.total || 0)
      ];
      if (item.versesCount > 0) {
        metaParts.push(`${item.versesCount} ${item.versesCount === 1 ? 'verse' : 'verses'}`);
      }
      if (item.sizeBytes > 0) {
        metaParts.push(formatBytes(item.sizeBytes));
      }
      meta.textContent = metaParts.join(' · ');

      main.append(top, meta);

      if (item.preview) {
        const preview = document.createElement('p');
        preview.className = 'transcript-session-snippet';
        preview.textContent = item.preview;
        main.append(preview);
      }

      const actions = document.createElement('div');
      actions.className = 'transcript-session-actions';

      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'health-btn';
      viewBtn.textContent = 'Preview';
      viewBtn.addEventListener('click', () => { void openPreview(item.id, previewFormat); });

      const mdBtn = document.createElement('button');
      mdBtn.type = 'button';
      mdBtn.className = 'health-btn';
      mdBtn.textContent = '.md';
      mdBtn.title = 'Download Markdown transcript';
      mdBtn.addEventListener('click', () => { void downloadSession(item.id, 'md'); });

      const txtBtn = document.createElement('button');
      txtBtn.type = 'button';
      txtBtn.className = 'health-btn';
      txtBtn.textContent = '.txt';
      txtBtn.title = 'Download plain-text transcript';
      txtBtn.addEventListener('click', () => { void downloadSession(item.id, 'txt'); });

      const jsonBtn = document.createElement('button');
      jsonBtn.type = 'button';
      jsonBtn.className = 'health-btn';
      jsonBtn.textContent = '.json';
      jsonBtn.title = 'Download structured JSON transcript';
      jsonBtn.addEventListener('click', () => { void downloadSession(item.id, 'json'); });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'text-btn transcript-delete-btn';
      delBtn.textContent = 'Delete';
      delBtn.title = 'Delete this saved transcript from the host computer';
      delBtn.addEventListener('click', () => { void deleteSession(item); });

      actions.append(viewBtn, mdBtn, txtBtn, jsonBtn, delBtn);
      li.append(main, actions);
      return li;
    }));
  }

  async function refresh() {
    if (!localAvailable) return;
    try {
      const response = await fetch('/api/transcripts', { cache: 'no-store' });
      if (response.status === 403) {
        setLocalAvailable(false);
        return;
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      state = {
        ...state,
        enabled: Boolean(data.enabled),
        available: Boolean(data.available),
        directory: data.directory || state.directory,
        lastError: data.lastError || '',
        currentSession: data.sessions?.find(item => item.active) || null
      };
      sessions = Array.isArray(data.sessions) ? data.sessions : [];
      renderHeaderAndStatus();
      renderSessionList();
      if (previewSessionId && !sessions.some(item => item.id === previewSessionId)) {
        closePreview();
      }
    } catch (error) {
      if (ui.panel?.open) {
        setHint(error.message || 'Could not load saved transcripts from the host.', true);
      }
    }
  }

  function scheduleRefresh() {
    if (!localAvailable || refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, 1200);
  }

  function setLocalAvailable(value) {
    const next = Boolean(value);
    const changed = next !== localAvailable;
    localAvailable = next;
    applyAvailability();
    if (!localAvailable) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
      sessions = [];
      closePreview();
      return;
    }
    if (changed && connected) {
      send({ type: 'transcript-subscribe', on: true });
      void refresh();
    }
  }

  function update(nextState) {
    if (!nextState || typeof nextState !== 'object') return;
    if (!localAvailable) setLocalAvailable(true);
    const prevId = state.currentSession?.id || '';
    const nextId = nextState.currentSession?.id || '';
    state = { ...state, ...nextState };
    renderHeaderAndStatus();
    if (ui.panel?.open || prevId !== nextId) {
      scheduleRefresh();
    }
  }

  function setConnected(value) {
    connected = Boolean(value);
    renderHeaderAndStatus();
    if (connected && localAvailable) {
      send({ type: 'transcript-subscribe', on: true });
      void refresh();
    }
  }

  function showError(message) {
    setHint(message, true);
    log(`Local transcripts: ${message}`, 'error');
  }

  function describe() {
    if (!localAvailable) return 'available on host computer only';
    const mode = state.enabled ? 'on' : 'off';
    const parts = [`auto-save ${mode}`];
    if (state.currentSession?.id) {
      parts.push(`active ${state.currentSession.id} (${state.currentSession.words?.total || 0} words)`);
    }
    parts.push(`${sessions.length} saved file(s)`);
    if (state.directory) parts.push(`folder ${state.directory}`);
    if (state.lastError) parts.push(`warning: ${state.lastError}`);
    return parts.join(', ');
  }

  ui.pill?.addEventListener('click', () => {
    if (!ui.panel) return;
    ui.panel.open = true;
    void refresh();
    ui.panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  ui.downloadCurrentBtn?.addEventListener('click', () => {
    if (state.currentSession?.id) void downloadSession(state.currentSession.id, 'md');
  });

  ui.panel?.addEventListener('toggle', () => {
    if (ui.panel.open) void refresh();
  });

  ui.autosaveToggle?.addEventListener('change', async () => {
    const enabled = Boolean(ui.autosaveToggle.checked);
    setHint('');
    if (!send({ type: 'transcript-settings', settings: { enabled } })) {
      try {
        const res = await fetch('/api/transcripts/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not save setting.');
        if (data.state) update(data.state);
      } catch (error) {
        ui.autosaveToggle.checked = Boolean(state.enabled);
        setHint(error.message || 'Could not update transcript storage setting.', true);
      }
    }
  });

  ui.newSessionBtn?.addEventListener('click', async () => {
    if (!window.confirm('Finish the current transcript file and start a new file on the next spoken words?')) return;
    setHint('');
    try {
      const res = await fetch('/api/transcripts/new', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start a new transcript file.');
      if (data.state) update(data.state);
      setHint('Current transcript saved. The next spoken words will start a new file.');
      await refresh();
    } catch (error) {
      setHint(error.message || 'Could not start a new transcript file.', true);
    }
  });

  ui.refreshBtn?.addEventListener('click', () => {
    setHint('');
    void refresh();
  });

  ui.copyPathBtn?.addEventListener('click', async () => {
    if (!state.directory) return;
    try {
      await navigator.clipboard.writeText(state.directory);
      setHint('Copied host transcript folder path.');
    } catch {
      setHint('Clipboard access denied. Select the path text to copy it manually.', true);
    }
  });

  for (const btn of ui.previewFormatBtns) {
    btn.addEventListener('click', () => {
      const fmt = btn.dataset.format || 'md';
      if (previewSessionId) void openPreview(previewSessionId, fmt);
    });
  }

  ui.previewCopyBtn?.addEventListener('click', async () => {
    if (!previewBody) return;
    try {
      await navigator.clipboard.writeText(previewBody);
      setHint('Copied transcript text to clipboard.');
    } catch {
      setHint('Clipboard permission denied. Use Download instead.', true);
    }
  });

  ui.previewDownloadBtn?.addEventListener('click', () => {
    if (previewSessionId) void downloadSession(previewSessionId, previewFormat);
  });

  ui.previewCloseBtn?.addEventListener('click', closePreview);

  applyAvailability();
  renderHeaderAndStatus();
  renderSessionList();
  return { update, setConnected, setLocalAvailable, showError, refresh, describe };
}
