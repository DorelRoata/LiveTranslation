// The spoken language as captions ("Română" in the projector's layout
// buttons), for anyone who wants to read along with the preacher, such as
// hard-of-hearing members. It is Google's transcript of what it hears, kept
// apart from the translated subtitles: their word queue and pacing are not
// used or changed here. The relay sends these words only while a screen
// shows them.

import { getPauseFadeConfig, normalizeSubtitlePauseFade } from './subtitle-fade.js';

const KEEP_CHARS = 1400;
const ORIGINAL_FADE_DURATION_MS = 450;

// The language's own name for the layout button.
const NATIVE_NAMES = {
  ro: 'Română', en: 'English', ru: 'Русский', uk: 'Українська', es: 'Español', fr: 'Français', de: 'Deutsch',
  pt: 'Português', it: 'Italiano', pl: 'Polski', hu: 'Magyar', bg: 'Български', sr: 'Srpski'
};

export function nativeLanguageName(code, fallback = '') {
  return NATIVE_NAMES[String(code || '').toLowerCase()] || fallback;
}

export function createOriginalView({ section, element, send }) {
  let enabled = false;
  let seq = 0;
  let text = '';
  let pauseFadeMode = 'off';
  let fadeTimer = 0;
  let activeAnimation = null;
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  function cancelFade() {
    clearTimeout(fadeTimer);
    fadeTimer = 0;
    if (activeAnimation) {
      activeAnimation.cancel();
      activeAnimation = null;
    }
    element.style.opacity = '';
    element.style.transform = '';
  }

  function scheduleFade() {
    clearTimeout(fadeTimer);
    fadeTimer = 0;
    const config = getPauseFadeConfig(pauseFadeMode);
    if (!enabled || !config || !text) return;
    fadeTimer = setTimeout(() => {
      fadeTimer = 0;
      if (!enabled || !text) return;
      const finishClear = () => {
        activeAnimation = null;
        text = '';
        element.replaceChildren();
        element.style.opacity = '';
        element.style.transform = '';
      };
      if (reducedMotion.matches || typeof element.animate !== 'function') {
        finishClear();
        return;
      }
      activeAnimation = element.animate([
        { opacity: 1, transform: 'translateY(0)' },
        { opacity: 0, transform: 'translateY(-0.5em)' }
      ], {
        duration: ORIGINAL_FADE_DURATION_MS,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards'
      });
      activeAnimation.onfinish = finishClear;
      activeAnimation.oncancel = () => {
        activeAnimation = null;
      };
    }, config.initialDelayMs);
  }

  function trimmed(value) {
    if (value.length <= KEEP_CHARS) return value;
    const cut = value.slice(value.length - KEEP_CHARS);
    const boundary = cut.search(/\s/);
    return boundary === -1 ? cut : cut.slice(boundary + 1);
  }

  function redraw() {
    cancelFade();
    element.replaceChildren(document.createTextNode(text));
    scheduleFade();
  }

  function appendPiece(piece) {
    cancelFade();
    text = trimmed(text + piece);
    // Drop text that has scrolled far out of view, then show the new words.
    if (element.textContent.length > KEEP_CHARS * 1.5) redraw();
    else {
      const span = document.createElement('span');
      span.className = 'sub-word';
      span.textContent = piece;
      element.append(span);
      scheduleFade();
    }
  }

  return {
    setEnabled(on) {
      if (enabled === on) return;
      enabled = on;
      section.hidden = !on;
      send({ type: 'source-subscribe', on });
      if (!on) {
        cancelFade();
        seq = 0;
        text = '';
        element.replaceChildren();
      } else {
        scheduleFade();
      }
    },
    setPauseFade(mode) {
      const next = normalizeSubtitlePauseFade(mode);
      if (next === pauseFadeMode) return;
      pauseFadeMode = next;
      cancelFade();
      scheduleFade();
    },
    // After the screen reconnects to the host.
    resubscribe() {
      if (enabled) send({ type: 'source-subscribe', on: true });
    },
    handle(message) {
      if (!enabled) return;
      const full = typeof message.full === 'string' ? message.full : '';
      if (message.seq === seq + 1 && typeof message.text === 'string' && message.text) {
        seq = message.seq;
        appendPiece(seq === 1 ? message.text.trimStart() : message.text);
        return;
      }
      if (message.seq === seq) return;
      seq = Number(message.seq) || 0;
      text = trimmed(full);
      redraw();
    },
    clear() {
      cancelFade();
      seq = 0;
      text = '';
      element.replaceChildren();
    }
  };
}
