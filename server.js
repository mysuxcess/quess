'use strict';
const path = require('path');
const express = require('express');
const { createDb } = require('./db');
const { seed, DEMO_SCRIPT } = require('./seed');
const engine = require('./engine');
const stt = require('./stt');
const { QuessBot } = require('./telegram');

const PORT = process.env.PORT || 4200;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'quess.db');

const db = createDb(DB_PATH);
const { meetingId } = seed(db);

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- SSE stream ----
const clients = new Set();
function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const c of clients) c.write(data);
}
app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ type: 'hello', data: { meetingId } })}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

// ---- helpers ----
function curMeetingId() {
  return Number(engine.getSetting(db, 'current_meeting_id', String(meetingId)));
}

// ---- REST API ----
app.get('/api/health', (req, res) => res.json({ ok: true, app: 'quess', meetingId: curMeetingId() }));

app.get('/api/telegram/status', (req, res) => {
  const chatId = engine.getSetting(db, 'telegram_chat_id', '');
  res.json({
    bot: !!process.env.TELEGRAM_BOT_TOKEN,
    connected: !!chatId,
    chat: chatId ? {
      id: chatId,
      title: engine.getSetting(db, 'telegram_chat_title', ''),
      type: engine.getSetting(db, 'telegram_chat_type', ''),
    } : null,
  });
});

app.get('/api/state', (req, res) => {
  const s = engine.getSnapshot(db);
  s.system = {
    llm: !!(process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY),
    stt: stt.config(),
    telegram: !!process.env.TELEGRAM_BOT_TOKEN,
  };
  res.json(s);
});

app.get('/api/demo-script', (req, res) => res.json({ script: DEMO_SCRIPT }));

app.post('/api/ingest', async (req, res) => {
  const { speaker = 'Meeting', text = '' } = req.body || {};
  if (!String(text).trim()) return res.status(400).json({ error: 'text required' });
  const mid = curMeetingId();
  const r = engine.processLine(db, mid, String(speaker), String(text));
  db.prepare('UPDATE meetings SET status = ? WHERE id = ?').run('live', mid);
  broadcast({ type: 'transcript', data: r });
  if (r.cue) {
    const surfaced = engine.triggerCue(db, mid, Number(engine.getSetting(db, 'cue_k', '3')));
    broadcast({ type: 'cue', data: { surfaced } });
    maybeAutoPost(surfaced);
  }
  if (r.shift || r.unresolved) {
    const created = await engine.generateNow(db, mid);
    broadcast({ type: 'questions', data: { created } });
  }
  res.json({ ok: true, ...r, surfaced: r.cue });
});

app.post('/api/cue', (req, res) => {
  const mid = curMeetingId();
  const k = Number((req.body && req.body.k) || engine.getSetting(db, 'cue_k', '3'));
  const surfaced = engine.triggerCue(db, mid, k);
  broadcast({ type: 'cue', data: { surfaced } });
  maybeAutoPost(surfaced);
  res.json({ ok: true, surfaced });
});

app.post('/api/generate', async (req, res) => {
  const mid = curMeetingId();
  const created = await engine.generateNow(db, mid, true);
  broadcast({ type: 'questions', data: { created } });
  res.json({ ok: true, created });
});

app.post('/api/questions/:id/status', (req, res) => {
  const status = String((req.body && req.body.status) || 'asked');
  if (!['asked', 'skipped', 'pending'].includes(status)) return res.status(400).json({ error: 'bad status' });
  db.prepare('UPDATE questions SET status = ? WHERE id = ?').run(status, Number(req.params.id));
  broadcast({ type: 'questions', data: { updated: Number(req.params.id), status } });
  res.json({ ok: true });
});

app.get('/api/questions', (req, res) => res.json({ questions: engine.getQueue(db, curMeetingId()) }));

app.get('/api/profiles', (req, res) => res.json({ profiles: engine.getProfiles(db) }));

app.post('/api/profiles', (req, res) => {
  const { name, types } = req.body || {};
  if (!name || !types || typeof types !== 'object') return res.status(400).json({ error: 'name + types object required' });
  if (db.prepare('SELECT name FROM profiles WHERE name = ?').get(name)) return res.status(409).json({ error: 'profile exists' });
  const clean = {};
  for (const t of Object.keys(engine.DEFAULT_TYPES)) {
    clean[t] = { enabled: !!(types[t] && types[t].enabled), weight: Number(types[t] && types[t].weight) || engine.DEFAULT_TYPES[t].weight };
  }
  db.prepare('INSERT INTO profiles (name, types_json, is_default) VALUES (?,?,0)').run(name, JSON.stringify(clean));
  res.json({ ok: true, name, types: clean });
});

app.put('/api/profile/activate', (req, res) => {
  const name = String((req.body && req.body.name) || '');
  if (!engine.setActiveProfile(db, name)) return res.status(404).json({ error: 'no such profile' });
  const types = engine.getActiveTypes(db);
  broadcast({ type: 'profile', data: { name, types } });
  // regenerate the board under the new profile so the switch is felt immediately
  const mid = curMeetingId();
  engine.clearPending(db, mid);
  engine.generateNow(db, mid, true).then((created) => {
    if (created.length) broadcast({ type: 'questions', data: { created } });
  });
  res.json({ ok: true, name, types });
});

app.put('/api/focus', (req, res) => {
  const { types } = req.body || {};
  if (!types || typeof types !== 'object') return res.status(400).json({ error: 'types object required' });
  const name = engine.getSetting(db, 'active_profile', 'default');
  const clean = {};
  for (const t of Object.keys(engine.DEFAULT_TYPES)) {
    clean[t] = { enabled: !!(types[t] && types[t].enabled), weight: Number(types[t] && types[t].weight) || engine.DEFAULT_TYPES[t].weight };
  }
  db.prepare('UPDATE profiles SET types_json = ? WHERE name = ?').run(JSON.stringify(clean), name);
  broadcast({ type: 'profile', data: { name, types: clean } });
  res.json({ ok: true, name, types: clean });
});

app.post('/api/meeting', (req, res) => {
  const title = String((req.body && req.body.title) || 'Meeting');
  const r = db.prepare('INSERT INTO meetings (title, status, created_at) VALUES (?,?,?)')
    .run(title, 'idle', new Date().toISOString());
  const newId = Number(r.lastInsertRowid);
  engine.setSetting(db, 'current_meeting_id', String(newId));
  // reset in-memory topic state
  broadcast({ type: 'meeting', data: { id: newId, title } });
  res.json({ ok: true, meetingId: newId });
});

app.get('/api/meetings', (req, res) => {
  const rows = db.prepare('SELECT * FROM meetings ORDER BY id DESC').all();
  res.json({
    meetings: rows.map((m) => ({
      ...m,
      questions: db.prepare('SELECT COUNT(*) AS c FROM questions WHERE meeting_id = ?').get(m.id).c,
      lines: db.prepare('SELECT COUNT(*) AS c FROM transcript WHERE meeting_id = ?').get(m.id).c,
    })),
  });
});

app.post('/api/meeting/:id/switch', (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM meetings WHERE id = ?').get(id)) return res.status(404).json({ error: 'no such meeting' });
  engine.setSetting(db, 'current_meeting_id', String(id));
  broadcast({ type: 'meeting', data: { id } });
  res.json({ ok: true, meetingId: id });
});

app.post('/api/settings', (req, res) => {
  const { auto_post, cue_k } = req.body || {};
  if (auto_post !== undefined) { engine.setSetting(db, 'auto_post', auto_post ? '1' : '0'); }
  if (cue_k !== undefined) { engine.setSetting(db, 'cue_k', String(Number(cue_k) || 3)); }
  broadcast({ type: 'settings', data: { auto_post: engine.getSetting(db, 'auto_post', '1') === '1', cue_k: Number(engine.getSetting(db, 'cue_k', '3')) } });
  res.json({ ok: true });
});

app.get('/api/export', (req, res) => {
  const mid = curMeetingId();
  const meeting = db.prepare('SELECT * FROM meetings WHERE id = ?').get(mid);
  const transcript = db.prepare('SELECT ts, speaker, text, topic_shift, unresolved FROM transcript WHERE meeting_id = ? ORDER BY id').all(mid);
  const questions = db.prepare('SELECT * FROM questions WHERE meeting_id = ? ORDER BY priority DESC').all(mid);
  res.set('Content-Disposition', `attachment; filename="quess-meeting-${mid}.json"`);
  res.json({ exported_at: new Date().toISOString(), meeting, transcript, questions, topics: engine.getTopics(db, mid) });
});

app.get('/api/export.md', (req, res) => {
  const mid = curMeetingId();
  const meeting = db.prepare('SELECT * FROM meetings WHERE id = ?').get(mid) || {};
  const transcript = db.prepare('SELECT speaker, text FROM transcript WHERE meeting_id = ? ORDER BY id').all(mid);
  const questions = db.prepare('SELECT * FROM questions WHERE meeting_id = ? ORDER BY priority DESC').all(mid);
  const lines = [`# ${meeting.title || 'Meeting'}`, ''];
  lines.push('## Questions (ranked)');
  for (const q of questions) lines.push(`- [${q.priority}] **${engine.QUESTION_TYPES[q.type].label}** ${q.text}${q.status === 'surfaced' ? ' *(surfaced)*' : ''}`);
  lines.push('', '## Transcript');
  for (const t of transcript) lines.push(`**${t.speaker}:** ${t.text}`);
  res.set('Content-Type', 'text/markdown; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="quess-meeting-${mid}.md"`);
  res.send(lines.join('\n'));
});

// ---- Speech-to-text (paid backends: Deepgram / OpenAI Whisper) ----
app.get('/api/stt/config', (req, res) => res.json(stt.config()));

app.post('/api/stt', express.raw({ type: ['audio/webm', 'audio/ogg', 'audio/wav', 'audio/mp4', 'audio/mpeg', 'application/octet-stream'], limit: '12mb' }), async (req, res) => {
  try {
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'no audio received' });
    const mime = req.headers['content-type'] || 'audio/webm';
    const r = await stt.transcribe(Buffer.from(req.body), mime);
    // Feed the transcript straight into the question pipeline.
    const mid = curMeetingId();
    if (r.text) {
      const proc = engine.processLine(db, mid, 'Mic', r.text);
      db.prepare('UPDATE meetings SET status = ? WHERE id = ?').run('live', mid);
      broadcast({ type: 'transcript', data: proc });
      if (proc.cue) {
        const surfaced = engine.triggerCue(db, mid, Number(engine.getSetting(db, 'cue_k', '3')));
        broadcast({ type: 'cue', data: { surfaced } });
        maybeAutoPost(surfaced);
      } else if (proc.shift || proc.unresolved) {
        const created = await engine.generateNow(db, mid);
        broadcast({ type: 'questions', data: { created } });
      }
    }
    res.json({ ok: true, transcript: r.text, confidence: r.confidence, engine: r.engine });
  } catch (e) {
    if (e.code === 'NO_STT') return res.status(503).json({ error: 'No STT backend configured — set DEEPGRAM_API_KEY or OPENAI_API_KEY in .env and restart.' });
    res.status(502).json({ error: 'STT failed: ' + e.message });
  }
});

// ---- Telegram auto-post ----
function maybeAutoPost(surfaced) {
  if (!surfaced || !surfaced.length) return;
  if (engine.getSetting(db, 'auto_post', '1') !== '1') return;
  // Only when the bot is actually connected can it know the chat; store the last known chat id.
  const chatId = engine.getSetting(db, 'telegram_chat_id', '');
  if (chatId && bot.enabled) {
    bot.send(Number(chatId), '📣 <b>Question Mode</b> — moderator cue detected:\n' + surfaced.map((q, i) =>
      `${i + 1}. <i>${engine.QUESTION_TYPES[q.type].label}</i> — ${q.text}`).join('\n'));
  }
}

// ---- Telegram bot ----
const bot = new QuessBot({
  db,
  engine,
  onEvent: (type, payload) => {
    broadcast({ type, data: payload });
    if (type === 'cue' && payload.surfaced) maybeAutoPost(payload.surfaced);
  },
});
// remember the chat id on first contact so auto-post has a target
const origHandle = bot.handleUpdate.bind(bot);
bot.handleUpdate = async (upd) => {
  const msg = upd.message || upd.edited_message;
  if (msg && msg.chat && msg.chat.id) {
    engine.setSetting(db, 'telegram_chat_id', String(msg.chat.id));
    if (msg.chat.title) engine.setSetting(db, 'telegram_chat_title', String(msg.chat.title));
    if (msg.chat.type) engine.setSetting(db, 'telegram_chat_type', String(msg.chat.type));
  }
  return origHandle(upd);
};
bot.start();

// ---- userbot: auto-follow a group the bot can't join ----
const { startUserbot, isConfigured } = require('./userbot');
if (isConfigured()) {
  startUserbot({ db, engine, onEvent: (type, payload) => broadcast({ type, data: payload }) })
    .catch((e) => console.error('[quess:userbot] error:', e.message));
} else {
  console.log('[quess:userbot] not configured — auto-follow disabled');
}

// ---- continuous background generation ----
let lastGenLineId = 0;
setInterval(async () => {
  try {
    const mid = curMeetingId();
    const last = db.prepare('SELECT MAX(id) AS m FROM transcript WHERE meeting_id = ?').get(mid);
    const maxId = Number(last && last.m) || 0;
    const pending = db.prepare('SELECT COUNT(*) AS c FROM questions WHERE meeting_id = ? AND status = \'pending\'').get(mid);
    if (maxId > lastGenLineId && (pending.c < 3)) {
      lastGenLineId = maxId;
      const created = await engine.generateNow(db, mid);
      if (created.length) broadcast({ type: 'questions', data: { created } });
    }
  } catch (e) { /* ignore */ }
}, 15000);

app.listen(PORT, () => {
  console.log(`[quess] live on http://localhost:${PORT}`);
  console.log(`[quess] meeting id ${curMeetingId()} — Telegram bot ${bot.enabled ? 'CONNECTED' : 'DISABLED (set TELEGRAM_BOT_TOKEN)'}`);
  console.log(`[quess] LLM ${process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY ? 'CONNECTED' : 'using heuristic generator (set LLM_API_KEY)'}`);
});
