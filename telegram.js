'use strict';
// Telegram bot — long-poll getUpdates. Companion/control channel (not the audio source):
// text commands + feeds transcript lines + posts surfaced questions to the chat.
// Set TELEGRAM_BOT_TOKEN to enable. Without it, runs in "dry" mode (logged, not sent).

const TELEGRAM_API = 'https://api.telegram.org';

// Speaker attribution — honors forwarded messages so a locked group can be
// mirrored into a private bot chat by forwarding its messages.
function senderName(msg) {
  const fo = msg.forward_origin;
  if (fo) {
    if (fo.sender_user_name) return fo.sender_user_name;
    if (fo.sender_user && fo.sender_user.first_name) return fo.sender_user.first_name;
    if (fo.chat && fo.chat.title) return fo.chat.title;
  }
  if (msg.forward_from && msg.forward_from.first_name) return msg.forward_from.first_name;
  if (msg.from) return msg.from.first_name || msg.from.username || 'Meeting';
  return 'Meeting';
}

class QuessBot {
  constructor({ db, engine, onEvent }) {
    this.db = db;
    this.engine = engine;
    this.onEvent = onEvent;
    this.token = process.env.TELEGRAM_BOT_TOKEN || '';
    this.enabled = !!this.token;
    this.offset = 0;
    this.running = false;
    this.lastUpdateTs = 0;
  }

  // The bot is private: it only serves the owner. OWNER_TELEGRAM_ID env overrides;
  // otherwise the first user to message it claims ownership and it locks to them.
  ownerId() {
    const env = process.env.OWNER_TELEGRAM_ID;
    if (env) return Number(env);
    const s = this.engine.getSetting(this.db, 'owner_telegram_id', '');
    return s ? Number(s) : null;
  }

  api(method, body) {
    if (!this.token) return Promise.resolve(null);
    return fetch(`${TELEGRAM_API}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json()).catch(() => null);
  }

  send(chatId, text) {
    if (!this.enabled) { console.log('[quess:telegram:dry]', text.replace(/\n/g, ' | ')); return Promise.resolve(null); }
    return this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
  }

  fmtTypes(types) {
    return Object.keys(types).map((t) => {
      const meta = this.engine.QUESTION_TYPES[t];
      const on = types[t].enabled ? 'ON' : 'off';
      return `${meta.label} (${types[t].weight}) ${on}`;
    }).join('\n');
  }

  async handleUpdate(upd) {
    const msg = upd.message || upd.edited_message;
    if (!msg || !msg.text) return;
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    // Private bot: only the owner may use it. First contact claims ownership.
    const fromId = msg.from ? msg.from.id : null;
    const owner = this.ownerId();
    if (owner && fromId && fromId !== owner) return; // outsider — silently ignored
    if (!owner && fromId) {
      this.engine.setSetting(this.db, 'owner_telegram_id', String(fromId));
      console.log('[quess:telegram] owner claimed:', fromId);
    }
    const reply = (s) => this.send(chatId, s);
    const meetingId = Number(this.engine.getSetting(this.db, 'current_meeting_id', '1'));

    if (text.startsWith('/')) {
      const [cmdRaw, ...rest] = text.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const arg = rest.join(' ');

      if (cmd === '/start' || cmd === '/help') {
        return reply(
          '<b>quess</b> — live meeting question assistant\n\n' +
          'Commands:\n' +
          '/focus &lt;types&gt; — set active types, e.g. <code>/focus risk,ownership</code>\n' +
          '/focus default — reset to default profile\n' +
          '/profiles — list question-type profiles\n' +
          '/types — show current active types + weights\n' +
          '/queue — top-ranked pending questions\n' +
          '/ask — surface top questions now (manual cue)\n' +
          '/context — recent meeting context\n' +
          '/mute | /unmute — toggle auto-posting of surfaced questions\n' +
          '/feed Name: text — feed a transcript line (text meetings)\n' +
          '/new — start a fresh meeting'
        );
      }
      if (cmd === '/focus') {
        const types = this.engine.getActiveTypes(this.db);
        if (!arg || arg.toLowerCase() === 'default') {
          Object.keys(types).forEach((t) => { types[t].enabled = this.engine.DEFAULT_TYPES[t].enabled; types[t].weight = this.engine.DEFAULT_TYPES[t].weight; });
          this.saveTypes(types);
          this.onEvent && this.onEvent('profile', { name: 'default', types });
          return reply('Focus reset to <b>default</b> profile.');
        }
        const wanted = new Set(arg.toLowerCase().split(/[\s,]+/).filter(Boolean));
        const valid = Object.keys(this.engine.QUESTION_TYPES);
        const chosen = [...wanted].filter((t) => valid.includes(t));
        if (!chosen.length) return reply(`Unknown types. Valid: ${valid.join(', ')}`);
        Object.keys(types).forEach((t) => { types[t].enabled = chosen.includes(t); });
        this.saveTypes(types);
        this.onEvent && this.onEvent('profile', { name: this.engine.getSetting(this.db, 'active_profile', 'default'), types });
        return reply('Focus set to: ' + chosen.map((t) => this.engine.QUESTION_TYPES[t].label).join(', '));
      }
      if (cmd === '/profiles') {
        const active = this.engine.getSetting(this.db, 'active_profile', 'default');
        const profiles = this.db.prepare('SELECT name, is_default FROM profiles ORDER BY is_default DESC, name').all()
          .map((p) => `${p.is_default ? '★ ' : ''}${p.name}${p.name === active ? ' (active)' : ''}`);
        return reply('<b>Profiles</b>\n' + profiles.join('\n') + '\n\nSwitch: <code>/profile challenging</code>');
      }
      if (cmd === '/profile') {
        if (!arg) {
          const active = this.engine.getSetting(this.db, 'active_profile', 'default');
          const profiles = this.db.prepare('SELECT name, is_default FROM profiles ORDER BY is_default DESC, name').all()
            .map((p) => `${p.is_default ? '★ ' : ''}${p.name}${p.name === active ? ' (active)' : ''}`);
          return reply('<b>Profiles</b>\n' + profiles.join('\n') + '\n\nSwitch: <code>/profile challenging</code>');
        }
        if (this.engine.setActiveProfile(this.db, arg)) {
          const types = this.engine.getActiveTypes(this.db);
          this.onEvent && this.onEvent('profile', { name: arg, types });
          const mid = Number(this.engine.getSetting(this.db, 'current_meeting_id', '1'));
          this.engine.clearPending(this.db, mid);
          this.engine.generateNow(this.db, mid, true).then((created) => {
            this.onEvent && this.onEvent('questions', { created });
          });
          return reply('Active profile → <b>' + arg + '</b> — questions regenerated for this context.');
        }
        return reply('No such profile: ' + arg + '. Use /profile to list.');
      }
      if (cmd === '/types') {
        const types = this.engine.getActiveTypes(this.db);
        return reply('<b>Active types</b>\n' + this.fmtTypes(types));
      }
      if (cmd === '/queue') {
        const queue = this.engine.getQueue(this.db, meetingId).filter((q) => q.status === 'pending').slice(0, 5);
        if (!queue.length) return reply('No pending questions yet — feed transcript via <code>/feed Name: text</code>.');
        return reply('<b>Top questions</b>\n' + queue.map((q, i) =>
          `${i + 1}. [${q.priority}] <i>${this.engine.QUESTION_TYPES[q.type].label}</i> — ${q.text}`).join('\n'));
      }
      if (cmd === '/ask') {
        const surfaced = this.engine.triggerCue(this.db, meetingId, Number(this.engine.getSetting(this.db, 'cue_k', '3')));
        if (!surfaced.length) return reply('No pending questions to surface.');
        this.onEvent && this.onEvent('cue', { surfaced });
        return reply('📣 <b>Question Mode</b> — here are your top questions:\n' + surfaced.map((q, i) =>
          `${i + 1}. <i>${this.engine.QUESTION_TYPES[q.type].label}</i> — ${q.text}`).join('\n'));
      }
      if (cmd === '/context') {
        const ctx = this.engine.buildContext(this.db, meetingId);
        const topics = ctx.topics.map((t) => `${t.label}${t.unresolved ? ' ⚠' : ''} (×${t.mentioned})`).join(', ');
        const unresolved = ctx.unresolved.length ? '\n\n<b>Unresolved</b>\n' + ctx.unresolved.slice(-4).map((u) => `• ${u.text}`).join('\n') : '';
        return reply(`<b>Context</b>\nActive topic: ${ctx.activeTopic || '—'}\nTopics: ${topics || '—'}${unresolved}`);
      }
      if (cmd === '/mute' || cmd === '/unmute') {
        const cur = this.engine.getSetting(this.db, 'auto_post', '1') === '1';
        this.engine.setSetting(this.db, 'auto_post', cur ? '0' : '1');
        this.onEvent && this.onEvent('settings', { auto_post: !cur });
        return reply(cur ? '🔇 Auto-post muted.' : '🔊 Auto-post unmuted.');
      }
      if (cmd === '/new') {
        const r = this.db.prepare('INSERT INTO meetings (title, status, created_at) VALUES (?,?,?)')
          .run('Meeting ' + new Date().toLocaleString(), 'idle', new Date().toISOString());
        this.engine.setSetting(this.db, 'current_meeting_id', String(Number(r.lastInsertRowid)));
        this.onEvent && this.onEvent('meeting', { id: Number(r.lastInsertRowid) });
        return reply('✅ New meeting started.');
      }
      if (cmd === '/feed') {
        if (!arg) return reply('Usage: <code>/feed Name: the transcript text</code>');
        const m = arg.match(/^([^:]+):\s*(.+)$/);
        const speaker = m ? m[1].trim() : 'Meeting';
        const line = m ? m[2].trim() : arg;
        return this.ingestLine(meetingId, speaker, line, reply);
      }
      return reply('Unknown command. Try /help.');
    }

    // Plain text from the chat = live transcript feed (meeting-as-chat).
    // Forwarded messages keep their original speaker's name.
    const sender = senderName(msg);
    return this.ingestLine(meetingId, sender, text, reply);
  }

  async ingestLine(meetingId, speaker, line, reply) {
    const res = this.engine.processLine(this.db, meetingId, speaker, line);
    this.onEvent && this.onEvent('transcript', res);
    if (res.cue) {
      const surfaced = this.engine.triggerCue(this.db, meetingId, Number(this.engine.getSetting(this.db, 'cue_k', '3')));
      this.onEvent && this.onEvent('cue', { surfaced });
      if (surfaced.length) {
        return reply('📣 <b>Question Mode</b>\n' + surfaced.map((q, i) =>
          `${i + 1}. <i>${this.engine.QUESTION_TYPES[q.type].label}</i> — ${q.text}`).join('\n'));
      }
    }
    if (res.shift || res.unresolved) {
      const created = await this.engine.generateNow(this.db, meetingId);
      this.onEvent && this.onEvent('questions', { created });
    }
    return reply('✓ ' + (res.shift ? '[new topic] ' : '') + (res.unresolved ? '[unresolved] ' : '') + (res.cue ? '[CUE] ' : '') + line.slice(0, 80));
  }

  saveTypes(types) {
    const name = this.engine.getSetting(this.db, 'active_profile', 'default');
    this.db.prepare('UPDATE profiles SET types_json = ? WHERE name = ?').run(JSON.stringify(types), name);
  }

  start() {
    if (!this.enabled) {
      console.log('[quess:telegram] TELEGRAM_BOT_TOKEN not set — bot disabled (dry mode).');
      return;
    }
    this.running = true;
    console.log('[quess:telegram] polling as bot...');
    const poll = async () => {
      if (!this.running) return;
      try {
        const res = await fetch(`${TELEGRAM_API}/bot${this.token}/getUpdates?timeout=25&offset=${this.offset}`);
        const data = await res.json();
        if (data && Array.isArray(data.result)) {
          for (const upd of data.result) {
            this.offset = upd.update_id + 1;
            try { await this.handleUpdate(upd); } catch (e) { console.error('[quess:telegram] update error', e.message); }
          }
        }
      } catch (e) {
        console.error('[quess:telegram] poll error', e.message);
      }
      setTimeout(poll, 500);
    };
    poll();
  }

  stop() { this.running = false; }
}

module.exports = { QuessBot };
