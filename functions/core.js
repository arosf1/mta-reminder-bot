'use strict';
// Pure app logic. No Firebase imports: storage, Telegram and the clock are
// injected through `ctx`, so everything here can be tested offline.
//
// ctx = {
//   store: { transact(fn) }   // fn(state) is SYNC, mutates state, returns a result
//   telegram: { get(), set(obj) }   // { token, username } or {} when not configured
//   tg: async (method, params) => result       // uses the stored token, throws if none
//   makeTg: (token) => async (method, params) => result
//   now: () => Date
//   cfg: { password, tz }
// }
// Telegram is optional: without a stored token the calendar works normally,
// reminders are simply not sent.

const crypto = require('crypto');

const ICONS = { pills: '💊', bible: '📖', meal: '🍽️', rest: '😴', other: '📌' };
const GRACE_MINUTES = 5; // if a run is late, still send up to this many minutes after the time
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

class Bad extends Error {}

const newCode = () => crypto.randomBytes(4).toString('hex');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const sessionToken = (password) =>
  crypto.createHmac('sha256', password).update('calendar-session').digest('hex');

const webhookSecret = (token) =>
  crypto.createHmac('sha256', token).update('telegram-webhook').digest('hex');

function defaultState() {
  const seed = [
    ['07:30', 'Pills / vitamins', 'pills'],
    ['08:00', 'Breakfast', 'meal'],
    ['09:00', 'Bible reading plan', 'bible'],
    ['13:00', 'Lunch', 'meal'],
    ['19:30', 'Dinner', 'meal'],
    ['22:00', 'Wind down and rest', 'rest'],
  ];
  return {
    people: [
      { id: 1, name: 'Me', chatId: null, code: newCode() },
      { id: 2, name: 'Partner', chatId: null, code: newCode() },
    ],
    events: seed.map(([time, title, category], i) => ({
      id: i + 1, title, time, days: [0, 1, 2, 3, 4, 5, 6], date: null,
      who: [1], category, note: '', active: true,
    })),
    nextId: seed.length + 1,
    sent: {},
    done: {},
    pruned: '',
  };
}

// Current date/time in the configured timezone.
function zoned(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: +p.hour,
    minute: +p.minute,
    weekday: WEEKDAYS.indexOf(p.weekday),
    hhmm: `${p.hour}:${p.minute}`,
  };
}

const runsOn = (ev, z) => (ev.date ? ev.date === z.date : ev.days.includes(z.weekday));

function cleanEvent(p, s) {
  const title = String(p.title ?? '').trim().slice(0, 120);
  if (!title) throw new Bad('Title is required');
  const time = String(p.time ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Bad('Invalid time');
  let date = p.date || null;
  if (date) {
    date = String(date);
    const dt = new Date(date + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(dt) || dt.toISOString().slice(0, 10) !== date) {
      throw new Bad('Invalid date');
    }
  }
  const days = [...new Set((Array.isArray(p.days) ? p.days : []).map(Number)
    .filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort((a, b) => a - b);
  if (!date && !days.length) throw new Bad('Pick at least one day');
  const ids = new Set(s.people.map((x) => x.id));
  const who = [...new Set((Array.isArray(p.who) ? p.who : []).map(Number).filter((x) => ids.has(x)))];
  if (!who.length) throw new Bad('Pick at least one person');
  return {
    title, time, days: date ? [] : days, date, who,
    category: ICONS[p.category] ? p.category : 'other',
    note: String(p.note ?? '').trim().slice(0, 300),
    active: p.active === undefined ? true : Boolean(p.active),
  };
}

async function buildState(ctx) {
  const tgc = await ctx.telegram.get();
  const z = zoned(ctx.now(), ctx.cfg.tz);
  return ctx.store.transact((s) => ({
    today: z.date,
    tz: ctx.cfg.tz,
    telegram: { configured: !!tgc.token, username: tgc.username || '' },
    people: s.people.map((p) => ({
      id: p.id, name: p.name, linked: !!p.chatId,
      link: p.chatId || !tgc.token || !tgc.username ? null : `https://t.me/${tgc.username}?start=${p.code}`,
    })),
    events: s.events,
    done: Object.keys(s.done)
      .filter((k) => k.endsWith(':' + z.date))
      .map((k) => k.slice(0, k.lastIndexOf(':'))),
  }));
}

// Chats linked to one bot don't work with another (or no) bot.
const unlinkEveryone = (ctx) => ctx.store.transact((s) => {
  for (const p of s.people) { p.chatId = null; p.code = newCode(); }
});

// ------------------------------------------------------------------ web API
// r = { method, path, body, contentType, session, host }
// returns { status, body, session? }  (session: token to set, '' to clear)

async function handleApi(ctx, r) {
  const method = r.method;
  const path = r.path.replace(/\/+$/, '') || '/';
  if (method !== 'GET' && !String(r.contentType || '').startsWith('application/json')) {
    return { status: 415, body: { error: 'JSON required' } };
  }
  const body = r.body && typeof r.body === 'object' && !Array.isArray(r.body) ? r.body : {};

  if (method === 'POST' && path === '/api/login') {
    if (safeEq(sha(body.password ?? ''), sha(ctx.cfg.password))) {
      return { status: 200, body: { ok: true }, session: sessionToken(ctx.cfg.password) };
    }
    await sleep(1000);
    return { status: 401, body: { error: 'Wrong password' } };
  }
  if (method === 'POST' && path === '/api/logout') {
    return { status: 200, body: { ok: true }, session: '' };
  }
  if (!r.session || !safeEq(r.session, sessionToken(ctx.cfg.password))) {
    return { status: 401, body: { error: 'Not logged in' } };
  }

  try {
    let m;
    if (method === 'GET' && path === '/api/state') {
      // nothing to change
    } else if (method === 'POST' && path === '/api/events') {
      await ctx.store.transact((s) => {
        const ev = cleanEvent(body, s);
        ev.id = s.nextId++;
        s.events.push(ev);
      });
    } else if ((m = path.match(/^\/api\/events\/(\d+)$/)) && (method === 'PUT' || method === 'DELETE')) {
      const id = Number(m[1]);
      const found = await ctx.store.transact((s) => {
        const i = s.events.findIndex((e) => e.id === id);
        if (i < 0) return false;
        if (method === 'PUT') Object.assign(s.events[i], cleanEvent(body, s));
        else s.events.splice(i, 1);
        return true;
      });
      if (!found) return { status: 404, body: { error: 'Not found' } };
    } else if ((m = path.match(/^\/api\/people\/(\d+)$/)) && method === 'PUT') {
      const name = String(body.name ?? '').trim().slice(0, 30);
      const ok = await ctx.store.transact((s) => {
        const p = s.people.find((x) => x.id === Number(m[1]));
        if (!p || !name) return false;
        p.name = name;
        return true;
      });
      if (!ok) return { status: 400, body: { error: 'Invalid name' } };
    } else if ((m = path.match(/^\/api\/people\/(\d+)\/reset$/)) && method === 'POST') {
      const ok = await ctx.store.transact((s) => {
        const p = s.people.find((x) => x.id === Number(m[1]));
        if (!p) return false;
        p.chatId = null;
        p.code = newCode();
        return true;
      });
      if (!ok) return { status: 404, body: { error: 'Not found' } };
    } else if (method === 'POST' && path === '/api/telegram') {
      // Save (optional new) bot token and register the webhook.
      const given = String(body.token ?? '').trim();
      const cur = await ctx.telegram.get();
      let token = cur.token || '';
      let username = cur.username || '';
      if (given) {
        if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(given)) throw new Bad('That does not look like a bot token');
        let me;
        try {
          me = await ctx.makeTg(given)('getMe');
        } catch (e) {
          throw new Bad('Telegram rejected this token');
        }
        token = given;
        username = me.username || '';
      }
      if (!token) throw new Bad('Paste your bot token first');
      try {
        await ctx.makeTg(token)('setWebhook', {
          url: `https://${r.host}/telegram`,
          secret_token: webhookSecret(token),
          allowed_updates: ['message', 'callback_query'],
        });
      } catch (e) {
        throw new Bad('Could not activate the bot: ' + e.message);
      }
      await ctx.telegram.set({ token, username });
      if (cur.username && cur.username !== username) await unlinkEveryone(ctx); // different bot
    } else if (method === 'DELETE' && path === '/api/telegram') {
      const cur = await ctx.telegram.get();
      if (cur.token) await ctx.makeTg(cur.token)('deleteWebhook').catch(() => {});
      await ctx.telegram.set({});
      await unlinkEveryone(ctx);
    } else {
      return { status: 404, body: { error: 'Not found' } };
    }
  } catch (e) {
    if (e instanceof Bad) return { status: 400, body: { error: e.message } };
    console.error(e);
    return { status: 500, body: { error: 'Server error' } };
  }
  return { status: 200, body: await buildState(ctx) };
}

// ----------------------------------------------------------------- telegram

async function send(ctx, chatId, text, eventId, day) {
  const params = { chat_id: chatId, text };
  if (eventId) {
    params.reply_markup = {
      inline_keyboard: [[{ text: '✅ Done', callback_data: `done:${eventId}:${day}` }]],
    };
  }
  try {
    await ctx.tg('sendMessage', params);
  } catch (e) {
    console.error('send failed:', e.message);
  }
}

function todayText(s, me, z) {
  const rows = s.events
    .filter((ev) => ev.active !== false && ev.who.includes(me.id) && runsOn(ev, z))
    .sort((a, b) => a.time.localeCompare(b.time))
    .map((ev) => `${s.done[`${ev.id}:${me.id}:${z.date}`] ? '✅' : '⬜'} ${ev.time} ${ICONS[ev.category] || '📌'} ${ev.title}`);
  return rows.length ? 'Today:\n' + rows.join('\n') : 'Nothing planned for you today.';
}

async function handleCallback(ctx, cb) {
  const parts = String(cb.data || '').split(':');
  const msg = cb.message;
  if (parts.length !== 3 || parts[0] !== 'done' || !/^\d+$/.test(parts[1]) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parts[2]) || !msg) return;
  const chat = msg.chat.id;
  const z = zoned(ctx.now(), ctx.cfg.tz);
  const res = await ctx.store.transact((s) => {
    const me = s.people.find((p) => p.chatId === chat);
    if (!me) return null;
    s.done[`${parts[1]}:${me.id}:${parts[2]}`] = z.hhmm;
    const ev = s.events.find((e) => e.id === Number(parts[1]));
    const notify = ev
      ? ev.who.map((id) => s.people.find((p) => p.id === id))
          .filter((q) => q && q.id !== me.id && q.chatId).map((q) => q.chatId)
      : [];
    return { me: me.name, title: ev ? ev.title : '', notify };
  });
  if (!res) return;
  try {
    await ctx.tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Done ✅' });
    await ctx.tg('editMessageText', { chat_id: chat, message_id: msg.message_id, text: '✅ ' + (msg.text || '') });
  } catch (e) {
    console.error('callback error:', e.message);
  }
  if (res.title) {
    await Promise.all(res.notify.map((c) => send(ctx, c, `✅ ${res.me} did: ${res.title}`)));
  }
}

async function handleTelegramUpdate(ctx, u) {
  if (u.callback_query) return handleCallback(ctx, u.callback_query);
  const msg = u.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const chat = msg.chat.id;
  const text = String(msg.text || '').trim();
  const sp = text.indexOf(' ');
  const cmd = (sp < 0 ? text : text.slice(0, sp)).split('@')[0].toLowerCase();
  const arg = sp < 0 ? '' : text.slice(sp + 1).trim();
  const z = zoned(ctx.now(), ctx.cfg.tz);
  const reply = await ctx.store.transact((s) => {
    const me = s.people.find((p) => p.chatId === chat);
    if (cmd === '/start' && arg) {
      const p = s.people.find((x) => safeEq(x.code, arg));
      if (!p) return 'This link is no longer valid. Ask for a new one in the calendar settings.';
      for (const q of s.people) if (q !== p && q.chatId === chat) q.chatId = null;
      p.chatId = chat;
      p.code = newCode(); // single use
      return `Connected ✅ You are ${p.name}. You'll get your reminders here. /today shows your day.`;
    }
    if (!me) return 'Open the link from the calendar settings to connect this chat.';
    if (cmd === '/today') return todayText(s, me, z);
    return `Hi ${me.name}! /today shows your day. Edit the schedule in the calendar.`;
  });
  await send(ctx, chat, reply);
}

// ---------------------------------------------------------------- scheduler

async function tick(ctx) {
  if (!(await ctx.telegram.get()).token) return 0; // Telegram not set up yet: nothing to send
  const now = ctx.now();
  const z = zoned(now, ctx.cfg.tz);
  const out = await ctx.store.transact((s) => {
    if (s.pruned !== z.date) {
      const cut = new Date(z.date + 'T12:00:00Z');
      cut.setUTCDate(cut.getUTCDate() - 60);
      const cutoff = cut.toISOString().slice(0, 10);
      for (const k of Object.keys(s.sent)) if (s.sent[k] < cutoff) delete s.sent[k];
      for (const k of Object.keys(s.done)) if (k.slice(k.lastIndexOf(':') + 1) < cutoff) delete s.done[k];
      s.pruned = z.date;
    }
    const list = [];
    for (const ev of s.events) {
      if (ev.active === false || !runsOn(ev, z)) continue;
      const [hh, mm] = ev.time.split(':').map(Number);
      const late = z.hour * 60 + z.minute - (hh * 60 + mm);
      if (late < 0 || late > GRACE_MINUTES) continue;
      for (const pid of ev.who) {
        const p = s.people.find((x) => x.id === pid);
        const key = `${ev.id}:${pid}`;
        if (!p || !p.chatId || s.sent[key] === z.date) continue;
        s.sent[key] = z.date; // mark before sending: at most once
        let text = `${ICONS[ev.category] || '📌'} ${ev.title}`;
        if (ev.note) text += `\n${ev.note}`;
        const others = ev.who.filter((x) => x !== pid)
          .map((x) => s.people.find((q) => q.id === x)).filter(Boolean).map((q) => q.name);
        if (others.length) text += `\n(with ${others.join(', ')})`;
        list.push({ chatId: p.chatId, text, eventId: ev.id });
      }
    }
    return list;
  });
  await Promise.all(out.map((o) => send(ctx, o.chatId, o.text, o.eventId, z.date)));
  return out.length;
}

module.exports = {
  ICONS, defaultState, zoned, handleApi, handleTelegramUpdate, tick,
  safeEq, sessionToken, webhookSecret,
};
