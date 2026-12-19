export const GEMINI_LIVE_MODEL = 'models/gemini-4-live-translate';
export const GEMINI_AUDIO_MIME = 'audio/pcm;rate=16000';
// Close paused Live API sockets cleanly before Google's 120 s inactivity timeout (WS 1008).
export const GEMINI_IDLE_PAUSE_MS = 90_000;

const GEMINI_LANGUAGE_ALIASES = Object.freeze({
  pt: 'pt-BR',
  'pt-br': 'pt-BR',
  'pt-pt': 'pt-PT',
  'zh-hans': 'zh-Hans',
  'zh-hant': 'zh-Hant',
  no: 'nb'
});

export function toGeminiLanguageCode(code) {
  const value = String(code || '').trim();
  if (!value || value === 'auto' || value === 'none') return '';
  return GEMINI_LANGUAGE_ALIASES[value.toLowerCase()] || value;
}

export function normalizeSourceLanguage(code) {
  return toGeminiLanguageCode(code);
}

export function inputTranscriptionConfig(sourceLanguage) {
  const languageCode = normalizeSourceLanguage(sourceLanguage);
  return languageCode ? { languageCodes: [languageCode] } : {};
}

// resumeHandle: the latest sessionResumptionUpdate handle. Google sends these
// about once a second without being asked; passing one continues the same
// session (context included) on a new connection after a goAway.
export function buildGeminiSetupMessage({
  targetLanguage,
  echoTargetLanguage = false,
  sourceLanguage = 'auto',
  resumeHandle = ''
} = {}) {
  const targetLanguageCode = toGeminiLanguageCode(targetLanguage);
  const message = {
    setup: {
      model: GEMINI_LIVE_MODEL,
      generationConfig: {
        responseModalities: ['AUDIO'],
        translationConfig: {
          targetLanguageCode,
          echoTargetLanguage: Boolean(echoTargetLanguage)
        }
      },
      inputAudioTranscription: inputTranscriptionConfig(sourceLanguage),
      outputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
          endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
          prefixPaddingMs: 300,
          silenceDurationMs: 300
        },
        activityHandling: 'NO_INTERRUPTION'
      }
    }
  };
  if (resumeHandle) message.setup.sessionResumption = { handle: resumeHandle };
  return message;
}

export function buildGeminiAudioMessage(base64Pcm) {
  return {
    realtimeInput: {
      audio: {
        mimeType: GEMINI_AUDIO_MIME,
        data: base64Pcm
      }
    }
  };
}

export function buildGeminiAudioStreamEndMessage() {
  return {
    realtimeInput: {
      audioStreamEnd: true
    }
  };
}

export function isInactivityClose(code, reason = '') {
  return code === 1008 && /\b(?:inactiv(?:e|ity)|idle|timed?\s*out)\b/i.test(String(reason || ''));
}

export function isFatalGeminiClose(code, reason = '') {
  return [1002, 1003, 1007, 1008].includes(code) && !isInactivityClose(code, reason);
}

export function shouldReconnectOnNetworkOnline({
  isRunning = false,
  pausedForIdle = false,
  reconnectPending = false,
  primaryReady = false,
  secondaryEnabled = false,
  secondaryReady = false
} = {}) {
  if (!isRunning || pausedForIdle) return false;
  if (reconnectPending) return true;
  if (!primaryReady) return true;
  if (secondaryEnabled && !secondaryReady) return true;
  return false;
}

// Ignore a sample once the preacher has been quiet longer than the phrase
// itself. Otherwise a breath makes the on-screen lag climb for several seconds.
export function smoothTranslationLatency(previousMs = 0, lastLoudAt = 0, now = 0, quietHoldMs = 1500) {
  const previous = Number.isFinite(previousMs) ? previousMs : 0;
  if (!lastLoudAt || !now || now <= lastLoudAt) return previous;
  const sample = now - lastLoudAt;
  if (sample <= 80 || sample >= quietHoldMs) return previous;
  if (!previous) return sample;
  return Math.round(previous * 0.7 + sample * 0.3);
}

export function canForwardGeminiAudio({
  primaryReady = false,
  secondaryEnabled = false,
  secondaryReady = false
} = {}) {
  if (!primaryReady) return false;
  if (secondaryEnabled && !secondaryReady) return false;
  return true;
}
