'use strict';
// One-time interactive login for the userbot. Saves a session string to
// .userbot-session.txt so the server auto-follows your group without re-login.
// Run: node userbot-login.js
const readline = require('readline');
const fs = require('fs');
const path = require('path');

const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const apiId = Number(process.env.USERBOT_API_ID);
const apiHash = process.env.USERBOT_API_HASH;
if (!apiId || !apiHash) {
  console.error('Set USERBOT_API_ID and USERBOT_API_HASH (from https://my.telegram.org) first.');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, res));

(async () => {
  const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
  await client.start({
    phoneNumber: async () => await ask('Phone number (with country code, e.g. +1868…): '),
    password: async () => await ask('Two-step password (if set, else Enter): '),
    phoneCode: async () => await ask('Enter the code Telegram sent you: '),
    onError: (err) => console.error('Login error:', err),
  });
  fs.writeFileSync(path.join(__dirname, '.userbot-session.txt'), client.session.save());
  console.log('\n✓ Session saved. Restart the server — it will now auto-follow your group.');
  rl.close();
  process.exit(0);
})().catch((e) => { console.error('Login failed:', e.message); process.exit(1); });
