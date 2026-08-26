'use strict';
// Pluggable speech-to-text backends for quess. Configure via env:
//   DEEPGRAM_API_KEY  -> Deepgram prerecorded (nova-2, smart formatting) — best for live meetings
//   OPENAI_API_KEY    -> OpenAI Whisper (chunked) — simplest if you already have an OpenAI key
// No key -> transcribe() rejects with code NO_STT; the /api/stt endpoint returns 503.
//
// The browser streams raw audio bytes (audio/webm opus) to POST /api/stt; the server
// transcribes and feeds the text straight into the question pipeline.

const DEEPGRAM_URL = 'https://api.deepgram.com/v1/listen';

function config() {
  return {
    deepgram: !!process.env.DEEPGRAM_API_KEY,
    whisper: !!process.env.OPENAI_API_KEY,
  };
}

async function transcribeDeepgram(audioBuffer, mime) {
  const key = process.env.DEEPGRAM_API_KEY;
  const model = process.env.DEEPGRAM_MODEL || 'nova-2';
  const url = `${DEEPGRAM_URL}?model=${encodeURIComponent(model)}&smart_format=true&punctuate=true&language=en`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Token ${key}`, 'Content-Type': mime || 'audio/webm' },
    body: audioBuffer,
  });
  if (!res.ok) { const txt = await res.text().catch(() => ''); throw new Error(`deepgram ${res.status} ${txt.slice(0, 120)}`); }
  const data = await res.json();
  const alt = data && data.results && data.results.channels && data.results.channels[0]
    && data.results.channels[0].alternatives && data.results.channels[0].alternatives[0];
  return { text: ((alt && alt.transcript) || '').trim(), confidence: alt ? alt.confidence : null, engine: 'deepgram' };
}

async function transcribeWhisper(audioBuffer, mime) {
  const key = process.env.OPENAI_API_KEY;
  const fd = new FormData();
  fd.append('file', new Blob([audioBuffer], { type: mime || 'audio/webm' }), 'audio.webm');
  fd.append('model', process.env.WHISPER_MODEL || 'whisper-1');
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: fd,
  });
  if (!res.ok) { const txt = await res.text().catch(() => ''); throw new Error(`whisper ${res.status} ${txt.slice(0, 120)}`); }
  const data = await res.json();
  return { text: ((data && data.text) || '').trim(), confidence: null, engine: 'whisper' };
}

// Transcribe raw audio bytes, auto-dispatching to whichever backend is configured.
async function transcribe(audioBuffer, mime) {
  if (process.env.DEEPGRAM_API_KEY) return transcribeDeepgram(audioBuffer, mime);
  if (process.env.OPENAI_API_KEY) return transcribeWhisper(audioBuffer, mime);
  const err = new Error('no STT backend configured');
  err.code = 'NO_STT';
  throw err;
}

module.exports = { config, transcribe, transcribeDeepgram, transcribeWhisper };
