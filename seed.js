'use strict';
// Idempotent seed: question-type profiles, demo meeting, settings.
const { createDb } = require('./db');

const DEFAULT_TYPES = {
  clarifying:  { enabled: true,  weight: 1.0 },
  risk:        { enabled: true,  weight: 1.2 },
  ownership:   { enabled: true,  weight: 1.0 },
  opportunity: { enabled: false, weight: 0.5 },
  budget:      { enabled: true,  weight: 1.0 },
  challenging: { enabled: false, weight: 0.8 },
};

// Named profiles — switchable mid-meeting via /profile <name> (Telegram) or the header dropdown.
const PROFILES = {
  default: DEFAULT_TYPES,
  challenging: {
    clarifying: { enabled: false, weight: 1.0 }, risk: { enabled: true, weight: 1.2 },
    ownership: { enabled: false, weight: 1.0 }, opportunity: { enabled: false, weight: 0.5 },
    budget: { enabled: false, weight: 1.0 }, challenging: { enabled: true, weight: 1.4 },
  },
  clarifying: {
    clarifying: { enabled: true, weight: 1.4 }, risk: { enabled: false, weight: 1.2 },
    ownership: { enabled: true, weight: 1.0 }, opportunity: { enabled: false, weight: 0.5 },
    budget: { enabled: false, weight: 1.0 }, challenging: { enabled: false, weight: 0.8 },
  },
  risk: {
    clarifying: { enabled: false, weight: 1.0 }, risk: { enabled: true, weight: 1.5 },
    ownership: { enabled: true, weight: 1.0 }, opportunity: { enabled: false, weight: 0.5 },
    budget: { enabled: true, weight: 1.1 }, challenging: { enabled: false, weight: 0.8 },
  },
  'budget-review': {
    clarifying: { enabled: true, weight: 1.0 }, risk: { enabled: true, weight: 1.1 },
    ownership: { enabled: true, weight: 1.0 }, opportunity: { enabled: false, weight: 0.5 },
    budget: { enabled: true, weight: 1.5 }, challenging: { enabled: false, weight: 0.8 },
  },
};

// Realistic demo meeting: topic shifts + unresolved threads + a moderator cue at the end.
const DEMO_SCRIPT = [
  { speaker: 'Moderator', text: 'Welcome everyone — thanks for joining the Q3 platform launch review. Let us go through where we are.' },
  { speaker: 'Moderator', text: 'First, the launch timeline. We are tracking for October 14, but the migration from the legacy system is running behind.' },
  { speaker: 'Alex', text: 'The migration scripts are only about 60 percent tested. We found a few edge cases in the data mapping this morning.' },
  { speaker: 'Priya', text: 'The compliance signoff for the new data retention policy has not been scheduled yet.' },
  { speaker: 'Moderator', text: 'We will circle back on compliance — let us park that for now and stay on the timeline.' },
  { speaker: 'Sam', text: 'Budget-wise we are at 82 percent of the Q3 envelope. The vendor contract has a 15 percent overage clause we have not triggered.' },
  { speaker: 'Moderator', text: 'On ownership — who actually owns the rollout cutover? Ops or the platform team?' },
  { speaker: 'Alex', text: 'That is still not decided, actually.' },
  { speaker: 'Priya', text: 'And the security review of the new auth flow is still open — no one has signed off.' },
  { speaker: 'Moderator', text: 'Okay. Does anyone have any questions?' },
];

function seed(db) {
  const now = new Date().toISOString();

  // Named profiles (idempotent)
  for (const [name, types] of Object.entries(PROFILES)) {
    const p = db.prepare('SELECT id FROM profiles WHERE name = ?').get(name);
    if (!p) {
      db.prepare('INSERT INTO profiles (name, types_json, is_default) VALUES (?,?,?)')
        .run(name, JSON.stringify(types), name === 'default' ? 1 : 0);
    }
  }

  // A meeting to work in
  let meeting = db.prepare('SELECT id FROM meetings ORDER BY id DESC LIMIT 1').get();
  if (!meeting) {
    const r = db.prepare('INSERT INTO meetings (title, status, created_at) VALUES (?,?,?)')
      .run('Q3 Platform Launch Review', 'idle', now);
    meeting = { id: Number(r.lastInsertRowid) };
  }

  // Settings
  const set = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?,?)');
  set.run('active_profile', 'default');
  set.run('current_meeting_id', String(meeting.id));
  set.run('auto_post', '1');          // post surfaced questions to Telegram chat
  set.run('cue_k', '3');              // how many questions to surface on cue

  return { meetingId: meeting.id };
}

// CLI: `node seed.js` populates ./quess.db
if (require.main === module) {
  const path = require('path');
  const db = createDb(path.join(__dirname, 'quess.db'));
  const { meetingId } = seed(db);
  console.log('Seeded. meeting id =', meetingId);
  db.close();
}

module.exports = { seed, DEFAULT_TYPES, PROFILES, DEMO_SCRIPT };
