'use strict';
// quess question engine — pure logic + DB orchestration.
// Continuous pipeline: ingest line -> classify (topic shift / unresolved / cue)
// -> generate questions (LLM if key present, else heuristic) -> priority rank.

const QUESTION_TYPES = {
  clarifying:  { label: 'Clarifying',  color: '#58a6ff', description: 'Pin down ambiguity' },
  risk:        { label: 'Risk',        color: '#f85149', description: 'Surface failure modes' },
  ownership:   { label: 'Ownership',   color: '#a371f7', description: 'Who is accountable' },
  opportunity: { label: 'Opportunity', color: '#3fb950', description: 'Upside being missed' },
  budget:      { label: 'Budget',      color: '#d29922', description: 'Cost & overruns' },
  challenging: { label: 'Challenging', color: '#f778ba', description: 'Adversarial pressure-test' },
};

const DEFAULT_TYPES = {
  clarifying:  { enabled: true,  weight: 1.0 },
  risk:        { enabled: true,  weight: 1.2 },
  ownership:   { enabled: true,  weight: 1.0 },
  opportunity: { enabled: false, weight: 0.5 },
  budget:      { enabled: true,  weight: 1.0 },
  challenging: { enabled: false, weight: 0.8 },
};

const STOPWORDS = new Set((
  'the a an and or but if then else of to in on for with at by from as is are was were be been being ' +
  'this that these those it its we you they he she i me my our your their them his her him ' +
  'about into over under again further once here there when where why how all any both each few more most ' +
  'other some such no nor not only own same so than too very just can will shall should could would may might ' +
  'must do does did done have has had having get got gets getting go goes going gone let lets make makes made ' +
  'say says said see saw seen take takes took think thinks thought know knew known come came ' +
  'really actually okay ok yeah yes right well so um uh like basically literally please thanks thank ' +
  'also still even though because while during before after between out up down off now today ' +
  'one two three first next last much many lot little big good bad great new old want need going keep'
).split(/\s+/));

// Generic meeting-filler words that are NOT meaningful topic labels.
const GENERIC_TERMS = new Set((
  'data thing stuff info information everything something anything nothing today tonight tomorrow ' +
  'week month year guys folks people everyone everybody someone anyone percent way lot point ' +
  'right ok sure fine decided undecided scheduled signed open closed review flow mapping tested ' +
  'running tracking behind triggered currently q3'
).split(/\s+/));

// Terms that signal high-impact / risk / money — boost question priority.
const IMPACT_TERMS = new Set((
  'deadline timeline budget cost vendor contract security compliance legal launch rollout migration ' +
  'signoff approval revenue sla uptime audit penalty breach overrun delay risk customer user client ' +
  'scope headcount team owner outage data retention auth failure production cutover'
).split(/\s+/));

// Moderator cue phrases (normalized, matched as substring on short utterances).
const CUE_PHRASES = [
  'does anyone have any questions',
  'are there any questions',
  'any questions',
  'what questions do you have',
  'open the floor',
  'happy to answer questions',
  'happy to take questions',
  'i will take questions',
  'ill take questions',
  'time for questions',
  'who has a question',
  'anyone want to ask',
  'questions from the room',
  'feel free to ask',
];

// Markers that a thread is unresolved — never-answered items.
const UNRESOLVED_MARKERS = [
  'circle back', 'circling back', 'park that', 'park this', 'park it',
  'come back to', 'follow up', 'followup', 'tbd', 'to be decided', 'to be determined',
  'not decided', 'undecided', 'still open', 'open question', 'open item',
  'not scheduled', 'has not been scheduled', 'no one has signed off', 'nobody owns',
  'not sure yet', 'we will see', 'later on', 'offline', 'parking lot', 'placeholder',
  'need to verify', 'needs verification', 'pending', 'outstanding', 'unresolved',
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function normalize(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9\s%$]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Significant keyword extraction: stopword/generic-filtered tokens + domain/impact boost.
function extractKeywords(text) {
  const tokens = normalize(text).split(' ').filter(Boolean);
  const map = new Map();
  for (const tok of tokens) {
    if (tok.length < 3 || STOPWORDS.has(tok) || GENERIC_TERMS.has(tok) || /^\d+$/.test(tok)) continue;
    let score = 1;
    if (IMPACT_TERMS.has(tok)) score += 2.5;
    if (/%|\$/.test(tok)) score += 2;
    map.set(tok, (map.get(tok) || 0) + score);
  }
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([word, score]) => ({ word, score }));
}

function detectCue(text) {
  const t = normalize(text);
  if (!t) return false;
  for (const p of CUE_PHRASES) {
    if (t.includes(p)) {
      // short phrases like "any questions" only fire on short utterances
      if (p === 'any questions' && t.length > 42) continue;
      return true;
    }
  }
  return false;
}

function detectUnresolved(text) {
  const t = normalize(text);
  return UNRESOLVED_MARKERS.some((m) => t.includes(m));
}

// Heuristic question templates per type. {topic} and {term} filled from context.
const TEMPLATES = {
  clarifying: [
    'Can you clarify what "{term}" means in the context of {topic}?',
    'What exactly is the scope of {topic} — what is in and what is out?',
    'What metric tells us whether {topic} is actually on track?',
    'Could you define success for {topic} in one line?',
    'What assumption about {topic} are we taking for granted?',
  ],
  risk: [
    'What is the biggest risk to {topic} if it slips by two weeks?',
    'What is the failure mode in {topic} we are not tracking right now?',
    'Who is watching {topic} for early warning signs?',
    'What happens to {topic} if the vendor misses their date?',
    'What is the single point of failure in {topic} today?',
  ],
  ownership: [
    'Who owns {topic} end-to-end, and who is the backup?',
    'Who is accountable for the decision on {topic} — and is it signed off?',
    'Which team owns {topic} between ops and platform?',
    'Who approves changes to {topic}, and is that documented?',
  ],
  opportunity: [
    'Where is the upside in {topic} we are underweighting?',
    'What would let us accelerate {topic} instead of just de-risking it?',
    'Is there a cheaper or faster path for {topic} we have not considered?',
  ],
  budget: [
    'What is the budget envelope for {topic}, and how much is already committed?',
    'Who approves overruns on {topic}, and what is the threshold?',
    'What does {topic} cost in the worst case?',
    'Is the {topic} spend capped, or does the contract allow overage?',
  ],
  challenging: [
    'Why is {topic} the right call versus the alternative we dropped?',
    'What evidence do we have that {topic} will actually land on time?',
    'If {topic} fails, what did we miss in this meeting?',
    'Who has disagreed with {topic}, and why were they overruled?',
  ],
};

function fillTemplate(tpl, topic, term) {
  const t = topic && topic !== 'the plan' ? topic : 'the plan';
  const tm = term || 'this';
  return tpl.replace(/\{topic\}/g, t).replace(/\{term\}/g, tm);
}

// --- DB helpers ---

function getSetting(db, key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
}

function getActiveTypes(db) {
  const name = getSetting(db, 'active_profile', 'default');
  const prof = db.prepare('SELECT types_json FROM profiles WHERE name = ?').get(name);
  return require('./db').parseJson(prof && prof.types_json, DEFAULT_TYPES);
}

function getProfiles(db) {
  return db.prepare('SELECT name, types_json, is_default FROM profiles ORDER BY is_default DESC, name').all()
    .map((p) => ({ name: p.name, types: require('./db').parseJson(p.types_json, DEFAULT_TYPES), is_default: !!p.is_default }));
}

function setActiveProfile(db, name) {
  const exists = db.prepare('SELECT name FROM profiles WHERE name = ?').get(name);
  if (!exists) return false;
  setSetting(db, 'active_profile', name);
  return true;
}

function getRecentLines(db, meetingId, minutes = 10, cap = 200) {
  const since = new Date(Date.now() - minutes * 60000).toISOString();
  return db.prepare(
    'SELECT id, ts, speaker, text, topic_shift, unresolved FROM transcript WHERE meeting_id = ? AND ts >= ? ORDER BY id DESC LIMIT ?'
  ).all(meetingId, since, cap).reverse();
}

function getTopics(db, meetingId) {
  return db.prepare(
    'SELECT label, mentioned, unresolved, last_ts FROM topics WHERE meeting_id = ? ORDER BY mentioned DESC, last_ts DESC LIMIT 20'
  ).all(meetingId);
}

function buildContext(db, meetingId) {
  const recent = getRecentLines(db, meetingId);
  const topics = getTopics(db, meetingId);
  const unresolved = recent.filter((r) => r.unresolved).map((r) => ({ speaker: r.speaker, text: r.text }));
  const byRecent = [...topics].sort((a, b) => String(b.last_ts).localeCompare(String(a.last_ts)));
  const activeTopic = byRecent.length ? byRecent[0].label : null;
  const joined = recent.map((r) => r.text).join(' ');
  const impactHits = [...new Set(normalize(joined).split(' ').filter((w) => IMPACT_TERMS.has(w)))];
  return { recent, topics, unresolved, activeTopic, impactHits };
}

// Priority score: weight(type) + additive signal boosts (kept small & legible).
function scoreCandidate(type, weight, ctx, topic) {
  const signals = [];
  let score = weight;
  const top = topic ? (ctx.topics.find((t) => t.label === topic) || ctx.topics[0]) : ctx.topics[0];
  if (top) {
    const recur = clamp(top.mentioned, 0, 5);
    if (recur >= 2) { score += 0.10 * recur; signals.push({ name: 'recurring', boost: +(0.10 * recur).toFixed(2) }); }
    if (top.unresolved) { score += 0.45; signals.push({ name: 'unresolved', boost: 0.45 }); }
    if (top.last_ts >= new Date(Date.now() - 2 * 60000).toISOString()) {
      score += 0.25; signals.push({ name: 'active', boost: 0.25 });
    }
  }
  const ih = clamp(ctx.impactHits.length, 0, 3);
  if (ih) { score += 0.20 * ih; signals.push({ name: 'high-impact', boost: +(0.20 * ih).toFixed(2) }); }
  return { priority: +score.toFixed(2), signals };
}

// Heuristic generator — always works, no key needed. One question per enabled type.
function heuristicGenerate(ctx, enabledTypes) {
  const out = [];
  const topic = ctx.activeTopic;
  const term = ctx.activeTopic || (ctx.topics[0] && ctx.topics[0].label) || null;
  for (const type of Object.keys(enabledTypes)) {
    if (!enabledTypes[type].enabled) continue;
    const tpls = TEMPLATES[type] || [];
    const tpl = tpls[(ctx.topics.length + ctx.recent.length) % tpls.length];
    out.push({ type, text: fillTemplate(tpl, topic, term) });
  }
  return out;
}

// LLM generator — OpenAI-compatible (DeepSeek/OpenAI/any), optional. Falls back to heuristic.
async function llmGenerate(ctx, enabledTypes) {
  const key = process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
  if (!key) return null;
  const base = (process.env.LLM_BASE_URL || process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = process.env.LLM_MODEL || 'deepseek-chat';
  const types = Object.keys(enabledTypes).filter((t) => enabledTypes[t].enabled);
  const sys = 'You are an expert meeting strategist. Given recent meeting context, generate sharp, ' +
    'specific questions a participant should ask. Return ONLY a JSON array of objects {"type": "...", "text": "..."}, ' +
    '1 question per requested type, no prose, no markdown.';
  const user = JSON.stringify({
    requested_types: types,
    active_topic: ctx.activeTopic,
    topics: ctx.topics.map((t) => t.label),
    unresolved: ctx.unresolved.map((u) => u.text),
    recent_transcript: ctx.recent.slice(-15).map((r) => `${r.speaker}: ${r.text}`),
  });
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], temperature: 0.7 }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const parsed = JSON.parse(content.replace(/```json|```/g, '').trim());
    if (!Array.isArray(parsed)) return null;
    return parsed
      .filter((q) => q && q.text && QUESTION_TYPES[q.type])
      .map((q) => ({ type: q.type, text: q.text.trim() }));
  } catch {
    return null;
  }
}

// In-memory per-meeting topic state (the current active thread).
const topicState = new Map(); // meetingId -> { label, keywords:Set, updatedAt }
const lastGenAt = new Map();  // meetingId -> timestamp (ms) — generation throttle

function processLine(db, meetingId, speaker, text, ts = new Date().toISOString()) {
  const cue = detectCue(text);
  const unresolved = detectUnresolved(text);

  // A moderator cue is a surfacing trigger, not content — don't pollute topics with it.
  if (cue) {
    const ins = db.prepare(
      'INSERT INTO transcript (meeting_id, ts, speaker, text, topic_shift, unresolved) VALUES (?,?,?,?,?,?)'
    ).run(meetingId, ts, speaker, text, 0, 0);
    const cur = topicState.get(meetingId);
    return { rowId: Number(ins.lastInsertRowid), speaker, text, ts, shift: false, unresolved: false, cue: true, topicLabel: cur ? cur.label : null, keywords: [] };
  }

  const kws = extractKeywords(text);
  const kwWords = kws.map((k) => k.word);

  // Topic-shift: only when the top keyword leaves the current thread.
  const st = topicState.get(meetingId);
  let shift = false;
  let topicLabel = st ? st.label : null;
  if (kwWords.length) {
    if (!st) {
      topicLabel = kws[0].word;
      topicState.set(meetingId, { label: topicLabel, keywords: new Set(kwWords.slice(0, 8)), updatedAt: ts });
    } else {
      const newTop = kws[0].word;
      if (newTop === st.label || st.keywords.has(newTop)) {
        topicLabel = st.label;
        st.keywords = new Set(kwWords.slice(0, 8));
        st.updatedAt = ts;
      } else {
        shift = true;
        topicLabel = newTop;
        topicState.set(meetingId, { label: newTop, keywords: new Set(kwWords.slice(0, 8)), updatedAt: ts });
      }
    }
  }

  const ins = db.prepare(
    'INSERT INTO transcript (meeting_id, ts, speaker, text, topic_shift, unresolved) VALUES (?,?,?,?,?,?)'
  ).run(meetingId, ts, speaker, text, shift ? 1 : 0, unresolved ? 1 : 0);
  const rowId = Number(ins.lastInsertRowid);

  // A keyword-less unresolved utterance (e.g. "still not decided") should flag the current thread.
  if (unresolved && !kwWords.length) {
    const cur = topicState.get(meetingId);
    if (cur && cur.label) {
      db.prepare('UPDATE topics SET unresolved = 1, last_ts = ? WHERE meeting_id = ? AND label = ?').run(ts, meetingId, cur.label);
    }
  }

  // update topics table (tag cloud + mention counts)
  for (const k of kws.slice(0, 3)) {
    const existing = db.prepare('SELECT id, mentioned FROM topics WHERE meeting_id = ? AND label = ?').get(meetingId, k.word);
    if (existing) {
      db.prepare('UPDATE topics SET mentioned = ?, last_ts = ?, unresolved = MAX(unresolved, ?) WHERE id = ?')
        .run(existing.mentioned + 1, ts, unresolved ? 1 : 0, existing.id);
    } else {
      db.prepare('INSERT INTO topics (meeting_id, label, mentioned, unresolved, last_ts) VALUES (?,?,1,?,?)')
        .run(meetingId, k.word, unresolved ? 1 : 0, ts);
    }
  }

  return { rowId, speaker, text, ts, shift, unresolved, cue: false, topicLabel, keywords: kwWords };
}

async function generateNow(db, meetingId, force = false) {
  const ctx = buildContext(db, meetingId);
  if (!ctx.recent.length) return []; // nothing to ask about yet — wait for transcript
  const nowMs = Date.now();
  const last = lastGenAt.get(meetingId) || 0;
  const topicCovered = ctx.activeTopic
    ? db.prepare('SELECT COUNT(*) AS c FROM questions WHERE meeting_id = ? AND topic = ?').get(meetingId, ctx.activeTopic).c > 0
    : false;
  if (!force && nowMs - last < 5000 && topicCovered) return []; // throttle only re-coverage of an already-asked topic
  lastGenAt.set(meetingId, nowMs);

  const enabled = getActiveTypes(db);
  const existing = new Set(
    db.prepare('SELECT text FROM questions WHERE meeting_id = ?').all(meetingId).map((q) => q.text)
  );
  const existingTypeTopic = new Set(
    db.prepare('SELECT type, topic FROM questions WHERE meeting_id = ?').all(meetingId).map((q) => `${q.type}|${q.topic || ''}`)
  );
  let candidates = await llmGenerate(ctx, enabled);
  if (!candidates || !candidates.length) candidates = heuristicGenerate(ctx, enabled);

  const created = [];
  const insert = db.prepare(
    'INSERT INTO questions (meeting_id, text, type, weight, priority, signals, status, created_at, topic) VALUES (?,?,?,?,?,?,?,?,?)'
  );
  for (const c of candidates) {
    if (existing.has(c.text)) continue;
    const topic = ctx.activeTopic || null;
    const key = `${c.type}|${topic || ''}`;
    if (topic && existingTypeTopic.has(key)) continue; // already have this angle on this topic
    const weight = (enabled[c.type] && enabled[c.type].weight) || 1.0;
    const { priority, signals } = scoreCandidate(c.type, weight, ctx, topic);
    const r = insert.run(meetingId, c.text, c.type, weight, priority, JSON.stringify(signals), 'pending', new Date().toISOString(), topic);
    const id = Number(r.lastInsertRowid);
    existing.add(c.text);
    existingTypeTopic.add(key);
    created.push({ id, text: c.text, type: c.type, weight, priority, signals, status: 'pending', topic });
  }
  return created;
}

function clearPending(db, meetingId) {
  db.prepare("DELETE FROM questions WHERE meeting_id = ? AND status = 'pending'").run(meetingId);
}

function getQueue(db, meetingId) {
  return db.prepare(
    'SELECT * FROM questions WHERE meeting_id = ? AND status IN (\'pending\',\'surfaced\') ORDER BY priority DESC, id DESC'
  ).all(meetingId);
}

// Surface top-K pending questions, biased toward type diversity (one of each angle first).
function triggerCue(db, meetingId, k = 3) {
  const pending = db.prepare(
    'SELECT * FROM questions WHERE meeting_id = ? AND status = \'pending\' ORDER BY priority DESC, id DESC'
  ).all(meetingId);
  const byType = {};
  for (const q of pending) (byType[q.type] = byType[q.type] || []).push(q);
  const typeOrder = Object.keys(byType).sort((a, b) => byType[b][0].priority - byType[a][0].priority);
  const picked = [];
  let changed = true;
  while (picked.length < k && changed) {
    changed = false;
    for (const t of typeOrder) {
      if (picked.length >= k) break;
      const list = byType[t];
      if (list.length) { picked.push(list.shift()); changed = true; }
    }
  }
  const now = new Date().toISOString();
  const upd = db.prepare('UPDATE questions SET status = \'surfaced\', surfaced_at = ? WHERE id = ?');
  for (const q of picked) upd.run(now, q.id);
  db.prepare('UPDATE meetings SET status = \'question_mode\' WHERE id = ?').run(meetingId);
  return picked;
}

function getSnapshot(db) {
  const meetingId = Number(getSetting(db, 'current_meeting_id', '1'));
  const meeting = db.prepare('SELECT * FROM meetings WHERE id = ?').get(meetingId) || {};
  const activeProfile = getSetting(db, 'active_profile', 'default');
  const types = getActiveTypes(db);
  const queue = getQueue(db, meetingId);
  const recent = getRecentLines(db, meetingId);
  const topics = getTopics(db, meetingId);
  const profiles = getProfiles(db);
  const autoPost = getSetting(db, 'auto_post', '1') === '1';
  const cueK = Number(getSetting(db, 'cue_k', '3'));
  return { meetingId, meeting, activeProfile, types, queue, recent, topics, profiles, autoPost, cueK };
}

module.exports = {
  QUESTION_TYPES, DEFAULT_TYPES,
  normalize, extractKeywords, detectCue, detectUnresolved,
  buildContext, getRecentLines, getTopics, getActiveTypes,
  getSetting, setSetting, getSnapshot, getQueue, getProfiles, setActiveProfile,
  processLine, generateNow, clearPending, triggerCue,
};
