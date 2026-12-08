'use strict';
const admin = require('firebase-admin');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret, defineString } = require('firebase-functions/params');
const core = require('./core');

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });

const TELEGRAM_BOT_TOKEN = defineSecret('TELEGRAM_BOT_TOKEN');
const APP_PASSWORD = defineSecret('APP_PASSWORD');
const BOT_TIMEZONE = defineString('BOT_TIMEZONE', { default: 'Africa/Porto-Novo' });

// All app data lives in one small Firestore document.
const ref = admin.firestore().doc('app/state');
const store = {
  transact: (fn) =>
    admin.firestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const state = snap.exists ? snap.data() : core.defaultState();
      const before = JSON.stringify(state);
      const result = fn(state); // sync, no network inside a transaction
      if (!snap.exists || JSON.stringify(state) !== before) tx.set(ref, state);
      return result;
    }),
};

const makeTg = (token) => async (method, params = {}) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.description || r.status}`);
  return j.result;
};

let usernameCache = '';
function makeCtx() {
  const token = TELEGRAM_BOT_TOKEN.value();
  const tg = makeTg(token);
  return {
    store,
    tg,
    now: () => new Date(),
    cfg: { password: APP_PASSWORD.value(), tz: BOT_TIMEZONE.value(), token },
    botUsername: async () => usernameCache || (usernameCache = (await tg('getMe')).username),
  };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// Firebase Hosting only forwards a cookie named __session to functions.
exports.api = onRequest({ secrets: [TELEGRAM_BOT_TOKEN, APP_PASSWORD] }, async (req, res) => {
  const out = await core.handleApi(makeCtx(), {
    method: req.method,
    path: req.path,
    body: req.body,
    contentType: req.get('content-type'),
    session: parseCookies(req.headers.cookie).__session,
    host: req.get('x-forwarded-host') || req.get('host'),
  });
  res.set('Cache-Control', 'private'); // required for Set-Cookie to pass through Hosting
  res.set('X-Content-Type-Options', 'nosniff');
  if (out.session !== undefined) {
    res.append('Set-Cookie',
      `__session=${out.session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${out.session ? 2592000 : 0}`);
  }
  res.status(out.status).json(out.body);
});

exports.telegram = onRequest({ secrets: [TELEGRAM_BOT_TOKEN, APP_PASSWORD] }, async (req, res) => {
  const ctx = makeCtx();
  const given = req.get('x-telegram-bot-api-secret-token') || '';
  if (!core.safeEq(given, core.webhookSecret(ctx.cfg.token))) return res.status(403).send('forbidden');
  try {
    await core.handleTelegramUpdate(ctx, req.body || {});
  } catch (e) {
    console.error(e);
  }
  res.status(200).send('ok'); // always 200 so Telegram doesn't retry
});

exports.tick = onSchedule(
  { schedule: 'every 1 minutes', timeZone: 'Etc/UTC', secrets: [TELEGRAM_BOT_TOKEN, APP_PASSWORD] },
  async () => {
    const n = await core.tick(makeCtx());
    if (n) console.log(`sent ${n} reminder(s)`);
  },
);
