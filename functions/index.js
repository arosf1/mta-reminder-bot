'use strict';
const admin = require('firebase-admin');
const { setGlobalOptions } = require('firebase-functions/v2');
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineString } = require('firebase-functions/params');
const core = require('./core');

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });

// No deploy-time secrets. The calendar has no login, and the optional Telegram
// bot token is added later from the app's settings (stored in Firestore,
// server access only).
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
    cfg: { tz: BOT_TIMEZONE.value() },
  };
}

exports.api = onRequest(async (req, res) => {
  const out = await core.handleApi(makeCtx(), {
    method: req.method,
    path: req.path,
    query: req.query,
    body: req.body,
    contentType: req.get('content-type'),
    host: req.get('x-forwarded-host') || req.get('host'),
  });
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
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
