'use strict';
const admin = require('firebase-admin');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret, defineString } = require('firebase-functions/params');
const core = require('./core');

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });

// The only deploy-time secret. The Telegram bot token is optional and is added
// later from the app's settings (stored in Firestore, server access only).
const APP_PASSWORD = defineSecret('APP_PASSWORD');
const BOT_TIMEZONE = defineString('BOT_TIMEZONE', { default: 'Africa/Porto-Novo' });

const db = admin.firestore();
const stateRef = db.doc('app/state');
const telegramRef = db.doc('app/telegram'); // { token, username }

// App data lives in one small Firestore document.
const store = {
  transact: (fn) =>
    db.runTransaction(async (tx) => {
      const snap = await tx.get(stateRef);
      const state = snap.exists ? snap.data() : core.defaultState();
      const before = JSON.stringify(state);
      const result = fn(state); // sync, no network inside a transaction
      if (!snap.exists || JSON.stringify(state) !== before) tx.set(stateRef, state);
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

function makeCtx() {
  let cache = null; // per invocation
  const telegram = {
    async get() {
      if (!cache) {
        const snap = await telegramRef.get();
        cache = snap.exists ? snap.data() : {};
      }
      return cache;
    },
    async set(value) {
      await telegramRef.set(value);
      cache = value;
    },
  };
  return {
    store,
    telegram,
    makeTg,
    tg: async (method, params) => {
      const { token } = await telegram.get();
      if (!token) throw new Error('Telegram is not configured');
      return makeTg(token)(method, params);
    },
    now: () => new Date(),
    cfg: {
      tz: BOT_TIMEZONE.value(),
      // read lazily: only the `api` function has the password bound
      get password() { return APP_PASSWORD.value(); },
    },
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
exports.api = onRequest({ secrets: [APP_PASSWORD] }, async (req, res) => {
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

exports.telegram = onRequest(async (req, res) => {
  const ctx = makeCtx();
  const { token } = await ctx.telegram.get();
  if (!token) return res.status(404).send('not configured');
  const given = req.get('x-telegram-bot-api-secret-token') || '';
  if (!core.safeEq(given, core.webhookSecret(token))) return res.status(403).send('forbidden');
  try {
    await core.handleTelegramUpdate(ctx, req.body || {});
  } catch (e) {
    console.error(e);
  }
  res.status(200).send('ok'); // always 200 so Telegram doesn't retry
});

exports.tick = onSchedule({ schedule: 'every 1 minutes', timeZone: 'Etc/UTC' }, async () => {
  const n = await core.tick(makeCtx());
  if (n) console.log(`sent ${n} reminder(s)`);
});
