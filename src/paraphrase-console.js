// Dashboard controls for optional live subtitle paraphrasing. The host keeps
// preferences (slider level and style) synced across dashboards while always
// starting Off on boot and after each session ends.
import {
  DEFAULT_PARAPHRASE_SETTINGS,
  getParaphraseLevelSpec,
  normalizeParaphraseLevel,
  normalizeParaphraseSettings
} from './paraphrase.js';

export function createParaphraseConsole({ send, onChange = () => {} }) {
  const $ = id => document.getElementById(id);
  const ui = {
    panel: $('paraphrase-panel'),
    toggle: $('paraphrase-toggle'),
    badge: $('paraphrase-badge'),
    status: $('paraphrase-status'),
    slider: $('paraphrase-level-slider'),
    readout: $('paraphrase-level-readout'),
    desc: $('paraphrase-level-desc'),
    stops: Array.from(document.querySelectorAll('.paraphrase-stop')),
    toneBtns: Array.from(document.querySelectorAll('.paraphrase-tone-btn')),
    telemetryText: $('paraphrase-telemetry-text'),
    quickBtn: $('paraphrase-quick-btn'),
    quickLabel: $('paraphrase-quick-label'),
    laneBadges: [$('paraphrase-lane-badge-1'), $('paraphrase-lane-badge-2')].filter(Boolean)
  };

  let state = {
    settings: { ...DEFAULT_PARAPHRASE_SETTINGS },
    status: {
      state: 'off',
      detail: '',
      model: '',
      avgLatencyMs: 0,
      chunksParaphrased: 0,
      fallbacks: 0,
      scriptureSkipped: 0
    }
  };
  let connected = false;
  let isDraggingSlider = false;

  function sendSettings(changes) {
    const optimistic = normalizeParaphraseSettings(changes, state.settings);
    state = {
      ...state,
      settings: optimistic,
      status: {
        ...state.status,
        state: optimistic.enabled ? (state.status.state === 'off' ? 'ready' : state.status.state) : 'off',
        detail: optimistic.enabled ? state.status.detail : ''
      }
    };
    render();
    onChange(state);
    if (!send({ type: 'paraphrase-settings', settings: changes })) {
      if (ui.status) {
        ui.status.textContent = 'Screens relay is reconnecting. Change will apply once connected.';
      }
    }
  }

  function renderSlider(level) {
    const spec = getParaphraseLevelSpec(level);
    const pct = `${((spec.level - 1) / 3) * 100}%`;
    if (ui.slider) {
      ui.slider.value = String(spec.level);
      ui.slider.style.setProperty('--slider-pct', pct);
      ui.slider.setAttribute('aria-valuetext', `Level ${spec.level}: ${spec.label} (${spec.delayHint} buffer)`);
    }
    if (ui.readout) {
      ui.readout.replaceChildren(
        document.createTextNode(`L${spec.level} · ${spec.label} `),
        Object.assign(document.createElement('span'), {
          className: 'paraphrase-delay-tag',
          textContent: spec.delayHint
        })
      );
    }
    if (ui.desc) ui.desc.textContent = spec.description;
    ui.stops.forEach(btn => {
      const active = Number(btn.dataset.level) === spec.level;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function render() {
    const settings = state.settings || DEFAULT_PARAPHRASE_SETTINGS;
    const status = state.status || { state: 'off', detail: '' };
    const enabled = Boolean(settings.enabled);
    const spec = getParaphraseLevelSpec(settings.level);
    const tone = settings.tone === 'general' ? 'general' : 'church';
    const visualState = !enabled ? 'off' : (status.state || 'ready');

    if (ui.panel) {
      ui.panel.dataset.enabled = enabled ? 'on' : 'off';
      ui.panel.dataset.state = visualState;
    }
    if (ui.toggle) ui.toggle.checked = enabled;

    if (!isDraggingSlider) renderSlider(spec.level);

    ui.toneBtns.forEach(btn => {
      const active = btn.dataset.tone === tone;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    if (ui.badge) {
      ui.badge.dataset.state = visualState;
      if (!enabled) ui.badge.textContent = 'Off';
      else if (visualState === 'scripture') ui.badge.textContent = 'Scripture';
      else if (visualState === 'fallback' || visualState === 'error') ui.badge.textContent = 'Fallback';
      else ui.badge.textContent = `L${spec.level} · ${spec.shortLabel}`;
    }

    if (ui.quickBtn) {
      ui.quickBtn.dataset.state = visualState;
      ui.quickBtn.setAttribute('aria-pressed', String(enabled));
      if (ui.quickLabel) {
        if (!enabled) ui.quickLabel.textContent = 'Paraphrase: Off';
        else if (visualState === 'scripture') ui.quickLabel.textContent = 'Paraphrase: Scripture';
        else ui.quickLabel.textContent = `Paraphrase: L${spec.level}`;
      }
    }

    if (ui.status) {
      if (!enabled) {
        ui.status.textContent = 'Off by default — subtitles show exact live translation.';
      } else if (!connected) {
        ui.status.textContent = 'Waiting for local screens relay to reconnect…';
      } else if (status.detail) {
        ui.status.textContent = status.detail;
      } else if (status.chunksParaphrased > 0) {
        ui.status.textContent = `Active (${spec.label}) — cleaning subtitles in real time.`;
      } else {
        ui.status.textContent = `Ready (${spec.label}, ${spec.delayHint} buffer) — turn off anytime for clear speakers.`;
      }
    }

    if (ui.telemetryText) {
      const parts = ['Scripture protected'];
      if (status.avgLatencyMs > 0) parts.push(`${status.avgLatencyMs} ms`);
      ui.telemetryText.textContent = parts.join(' · ');
    }

    ui.laneBadges.forEach(badge => {
      badge.hidden = !enabled;
      if (enabled) {
        badge.dataset.state = visualState;
        badge.textContent = visualState === 'scripture'
          ? 'Exact Scripture'
          : `Paraphrased · L${spec.level}`;
      }
    });
  }

  function update(nextState) {
    if (!nextState) return;
    state = {
      settings: normalizeParaphraseSettings(nextState.settings, DEFAULT_PARAPHRASE_SETTINGS),
      status: { ...state.status, ...(nextState.status || {}) }
    };
    render();
    onChange(state);
  }

  function setConnected(value) {
    connected = Boolean(value);
    render();
  }

  function isEnabled() {
    return Boolean(state.settings?.enabled);
  }

  function getLevel() {
    return normalizeParaphraseLevel(state.settings?.level);
  }

  function summaryTag() {
    if (!isEnabled()) return '';
    return `Paraphrase L${getLevel()}`;
  }

  function reset() {
    state = {
      settings: { ...DEFAULT_PARAPHRASE_SETTINGS },
      status: { ...state.status, state: 'off', detail: '' }
    };
    render();
    onChange(state);
    send({ type: 'paraphrase-reset' });
  }

  function endSession() {
    if (state.settings?.enabled) {
      state = {
        ...state,
        settings: { ...state.settings, enabled: false },
        status: { ...state.status, state: 'off', detail: '' }
      };
      render();
      onChange(state);
    }
    send({ type: 'paraphrase-session-end' });
  }

  function describe() {
    const settings = state.settings || DEFAULT_PARAPHRASE_SETTINGS;
    const status = state.status || {};
    const spec = getParaphraseLevelSpec(settings.level);
    if (!settings.enabled) return `off (saved stop L${spec.level} ${spec.label}, ${settings.tone})`;
    const parts = [
      `on (L${spec.level} ${spec.label}, ${settings.tone})`,
      `state ${status.state || 'ready'}`
    ];
    if (status.model) parts.push(`model ${status.model}`);
    if (status.avgLatencyMs) parts.push(`avg ${status.avgLatencyMs}ms`);
    if (status.chunksParaphrased) parts.push(`${status.chunksParaphrased} rewritten`);
    if (status.fallbacks) parts.push(`${status.fallbacks} fallback(s)`);
    if (status.scriptureSkipped) parts.push(`${status.scriptureSkipped} scripture kept exact`);
    return parts.join(', ');
  }

  ui.toggle?.addEventListener('change', () => {
    sendSettings({ enabled: ui.toggle.checked });
  });

  ui.quickBtn?.addEventListener('click', () => {
    sendSettings({ enabled: !isEnabled() });
  });

  ui.slider?.addEventListener('pointerdown', () => {
    isDraggingSlider = true;
  });

  const endSliderDrag = () => {
    isDraggingSlider = false;
  };
  ui.slider?.addEventListener('pointerup', endSliderDrag);
  ui.slider?.addEventListener('pointercancel', endSliderDrag);

  ui.slider?.addEventListener('input', () => {
    const level = normalizeParaphraseLevel(ui.slider.value);
    renderSlider(level);
  });

  ui.slider?.addEventListener('change', () => {
    isDraggingSlider = false;
    sendSettings({ level: normalizeParaphraseLevel(ui.slider.value) });
  });

  ui.stops.forEach(btn => {
    btn.addEventListener('click', () => {
      const level = normalizeParaphraseLevel(btn.dataset.level);
      sendSettings({ level });
    });
  });

  ui.toneBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      sendSettings({ tone: btn.dataset.tone });
    });
  });

  // Clicking a live transcript badge opens Setup and focuses the toggle.
  ui.laneBadges.forEach(badge => {
    badge.addEventListener('click', () => {
      const setupDetails = document.getElementById('setup-details');
      if (setupDetails) setupDetails.open = true;
      ui.panel?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      ui.toggle?.focus();
    });
  });

  render();

  return {
    update,
    setConnected,
    isEnabled,
    getLevel,
    summaryTag,
    reset,
    endSession,
    describe
  };
}
