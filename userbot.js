'use strict';
// MTProto userbot — the ONLY way to auto-follow a group the bot can't join.
// Logs in as a Telegram *user* (your account), watches a target group/channel,
// and feeds every new message into the quess pipeline as a transcript line.
//
// Setup (one-time):
//   1. Create api_id + api_hash at https://my.telegram.org
//   2. export USERBOT_API_ID=... USERBOT_API_HASH=... USERBOT_CHAT=@group
//   3. node userbot-login.js   (enter phone + code; saves session)
//   4. restart the server
const fs = require('fs');
const path = require('path');

const SESSION_FILE = path.join(__dirname, '.userbot-session.txt');

function isConfigured() {
  return !!(process.env.USERBOT_API_ID && process.env.USERBOT_API_HASH && process.env.USERBOT_CHAT);
}

function hasSession() {
  try { return fs.existsSync(SESSION_FILE) && fs.readFileSync(SESSION_FILE, 'utf8').trim().length > 0; }
  catch { return false; }
}

async function startUserbot({ db, engine, onEvent }) {
  if (!isConfigured()) {
    console.log('[quess:userbot] not configured (set USERBOT_API_ID/USERBOT_API_HASH/USERBOT_CHAT) — auto-follow disabled');
    return null;
  }
  if (!hasSession()) {
    console.log('[quess:userbot] no session yet — run: node userbot-login.js');
    return null;
  }

  const { TelegramClient } = require('telegram');
  const { StringSession } = require('telegram/sessions');
  const { NewMessage } = require('telegram/events');

  const apiId = Number(process.env.USERBOT_API_ID);
  const apiHash = process.env.USERBOT_API_HASH;
  const session = fs.readFileSync(SESSION_FILE, 'utf8').trim();
  const target = process.env.USERBOT_CHAT;

  const client = new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 5 });
  await client.connect();
  const peerId = await client.getPeerId(target); // negative for groups/channels

  client.addEventHandler(async (event) => {
    try {
      const msg = event.message;
      if (!msg || !msg.text) return;
      if (Number(msg.chatId) !== Number(peerId)) return;
      const sender = await msg.getSender();
      const name = (sender && (sender.firstName || sender.username || sender.title)) || 'User';
      const mid = Number(engine.getSetting(db, 'current_meeting_id', '1'));
      const r = engine.processLine(db, mid, name, msg.text);
      onEvent && onEvent('transcript', r);
      if (r.cue) {
        const surfaced = engine.triggerCue(db, mid, Number(engine.getSetting(db, 'cue_k', '3')));
        onEvent && onEvent('cue', { surfaced });
      } else if (r.shift || r.unresolved) {
        const created = await engine.generateNow(db, mid);
        onEvent && onEvent('questions', { created });
      }
    } catch (e) { /* per-message errors are non-fatal */ }
  }, new NewMessage({}));

  console.log('[quess:userbot] auto-following:', target);
  return client;
}

module.exports = { startUserbot, isConfigured, hasSession, SESSION_FILE };
