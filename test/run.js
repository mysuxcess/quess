'use strict';
// Offline regression suite for the quess engine.
// Runs against a throwaway SQLite DB in a temp dir — no server, no network, deterministic.
// Run with: npm test
const os = require('os');
const path = require('path');
const fs = require('fs');
const { createDb } = require('../db');
const { seed, DEMO_SCRIPT } = require('../seed');
const engine = require('../engine');

let passed = 0;
function assert(cond, msg) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); passed++; }
function section(name) { console.log('\n· ' + name); }
async function assertRejects(fn, code, msg) {
  try { await fn(); } catch (e) { assert(e.code === code, msg); return; }
  assert(false, msg + ' (did not reject)');
}

(async () => {
  const dbPath = path.join(os.tmpdir(), `quess-test-${Date.now()}.db`);
  const db = createDb(dbPath);
  const { meetingId } = seed(db);

  // Drive the pipeline exactly as server.js does (force generation for determinism).
  section('pipeline: ingest → classify → generate → cue');
  let shifts = 0, unresolved = 0, cue = false, surfaced = [];
  for (const l of DEMO_SCRIPT) {
    const r = engine.processLine(db, meetingId, l.speaker, l.text);
    if (r.shift) shifts++;
    if (r.unresolved) unresolved++;
    if (r.cue) { cue = true; surfaced = engine.triggerCue(db, meetingId, 3); }
    else if (r.shift || r.unresolved) await engine.generateNow(db, meetingId, true);
  }

  section('classifier');
  assert(cue, 'moderator cue detected');
  assert(shifts >= 4, `>= 4 topic shifts (got ${shifts})`);
  assert(unresolved >= 3, `>= 3 unresolved threads (got ${unresolved})`);
  const topics = engine.getTopics(db, meetingId).map((t) => t.label);
  for (const bad of ['data', 'decided', 'questions']) {
    assert(!topics.includes(bad), `no generic topic leak: "${bad}"`);
  }

  section('surfacing');
  const meeting = db.prepare('SELECT status FROM meetings WHERE id = ?').get(meetingId);
  assert(meeting.status === 'question_mode', 'meeting flips to question_mode');
  assert(surfaced.length === 3, `3 questions surfaced (got ${surfaced.length})`);
  assert(new Set(surfaced.map((q) => q.type)).size >= 3, 'surfaced set is type-diverse');

  section('priority engine');
  const queue = engine.getQueue(db, meetingId);
  assert(queue.length >= 8, `queue populated (got ${queue.length})`);
  for (let i = 1; i < queue.length; i++) {
    assert(queue[i - 1].priority >= queue[i].priority, 'priority is non-increasing');
  }
  const keys = new Set();
  for (const q of queue) {
    const k = `${q.type}|${q.topic || ''}`;
    assert(!keys.has(k), `no duplicate (type,topic) angle: ${k}`);
    keys.add(k);
    assert(Array.isArray(JSON.parse(q.signals)), `signals parse for #${q.id}`);
  }

  section('focus / profile switching');
  const before = engine.getActiveTypes(db);
  db.prepare('UPDATE profiles SET types_json = ? WHERE name = ?').run(JSON.stringify({
    clarifying: { enabled: false, weight: 1 }, risk: { enabled: true, weight: 1.2 },
    ownership: { enabled: true, weight: 1 }, opportunity: { enabled: false, weight: 0.5 },
    budget: { enabled: false, weight: 1 }, challenging: { enabled: true, weight: 0.9 },
  }), 'default');
  const after = engine.getActiveTypes(db);
  assert(after.risk.enabled && after.challenging.enabled && !after.budget.enabled, 'focus flips types');
  assert(before.budget.enabled === true, 'default profile has budget on');

  section('profiles');
  const profiles = engine.getProfiles(db);
  assert(profiles.length >= 5, `seeded 5 named profiles (got ${profiles.length})`);
  assert(engine.setActiveProfile(db, 'challenging'), 'activate profile: challenging');
  assert(engine.getSetting(db, 'active_profile', 'default') === 'challenging', 'active profile switched');
  assert(engine.getActiveTypes(db).challenging.enabled === true, 'challenging profile enables challenging type');
  assert(engine.setActiveProfile(db, 'default'), 'activate back to default');

  section('profile regeneration');
  const r2 = db.prepare('INSERT INTO meetings (title, status, created_at) VALUES (?,?,?)').run('Empty', 'idle', new Date().toISOString());
  assert((await engine.generateNow(db, Number(r2.lastInsertRowid), true)).length === 0, 'no questions generated from empty context');
  engine.clearPending(db, meetingId);
  assert(db.prepare("SELECT COUNT(*) AS c FROM questions WHERE meeting_id = ? AND status = 'pending'").get(meetingId).c === 0, 'clearPending removes pending questions');

  section('stt backend');
  const stt = require('../stt');
  const cfg = stt.config();
  assert(cfg && typeof cfg.deepgram === 'boolean', 'stt config exposes deepgram flag');
  assert(typeof cfg.whisper === 'boolean', 'stt config exposes whisper flag');
  if (!cfg.deepgram && !cfg.whisper) {
    await assertRejects(() => stt.transcribe(Buffer.from([0, 1, 2]), 'audio/webm'), 'NO_STT', 'transcribe rejects NO_STT without a key');
  }

  db.close();
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) { try { fs.unlinkSync(f); } catch {} }
  console.log(`\nOK  ${passed} assertions passed\n`);
})().catch((e) => { console.error('\nFAIL:', e.message); process.exit(1); });
