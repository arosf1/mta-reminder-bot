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
//   cfg: { tz }
// }
// The calendar has no login. Telegram is optional: without a stored token the
// calendar works normally and reminders are simply not sent.

const crypto = require('crypto');

const GRACE_MINUTES = 5; // if a run is late, still send up to this many minutes after the time
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

class Bad extends Error {}

const newCode = () => crypto.randomBytes(4).toString('hex');

function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const webhookSecret = (token) =>
  crypto.createHmac('sha256', token).update('telegram-webhook').digest('hex');

// A "habit" is a kind of reminder with a name and an icon. Users can add their own.
const DEFAULT_HABITS = [
  { id: 'pills', name: 'Pills / vitamins', icon: '💊' },
  { id: 'bible', name: 'Bible reading plan', icon: '📖' },
  { id: 'meal', name: 'Meal', icon: '🍽️' },
  { id: 'rest', name: 'Rest', icon: '😴' },
  { id: 'other', name: 'Other', icon: '📌' },
];
const cloneHabits = () => DEFAULT_HABITS.map((h) => ({ ...h }));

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
    people: [{ id: 1, name: 'Me', chatId: null, code: newCode() }],
    habits: cloneHabits(),
    nextHabitId: 1,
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

// Brings data saved by older versions up to date (idempotent).
function migrate(s) {
  const legacy = !Array.isArray(s.habits); // saved by the two-person version
  if (legacy) s.habits = cloneHabits();
  if (!s.habits.some((h) => h.id === 'other')) s.habits.push({ id: 'other', name: 'Other', icon: '📌' });
  if (!Number.isInteger(s.nextHabitId)) s.nextHabitId = 1;
  // Solo calendar for now: keep the first person, plus anyone already connected to Telegram.
  if (legacy && s.people.length > 1) s.people = s.people.filter((p, i) => i === 0 || p.chatId);
  const ids = new Set(s.people.map((p) => p.id));
  for (const ev of s.events) {
    ev.who = ev.who.filter((id) => ids.has(id));
    if (!ev.who.length) ev.who = [s.people[0].id];
  }
}

// Every state change goes through here so old data is migrated first.
const tx = (ctx, fn) => ctx.store.transact((s) => { migrate(s); return fn(s); });
const iconOf = (s, id) => (s.habits.find((h) => h.id === id) || { icon: '📌' }).icon;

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
  let who = [...new Set((Array.isArray(p.who) ? p.who : []).map(Number).filter((x) => ids.has(x)))];
  if (!who.length && s.people.length === 1) who = [s.people[0].id]; // solo: always me
  if (!who.length) throw new Bad('Pick at least one person');
  return {
    title, time, days: date ? [] : days, date, who,
    category: s.habits.some((h) => h.id === p.category) ? p.category : 'other',
    note: String(p.note ?? '').trim().slice(0, 300),
    active: p.active === undefined ? true : Boolean(p.active),
  };
}

function cleanHabit(p) {
  const name = String(p.name ?? '').trim().slice(0, 40);
  if (!name) throw new Bad('Give the habit a name');
  const icon = Array.from(String(p.icon ?? '').trim()).slice(0, 4).join('') || '✨';
  return { name, icon };
}

async function buildState(ctx) {
  const tgc = await ctx.telegram.get();
  const z = zoned(ctx.now(), ctx.cfg.tz);
  return tx(ctx, (s) => ({
    today: z.date,
    tz: ctx.cfg.tz,
    telegram: { configured: !!tgc.token, username: tgc.username || '' },
    habits: s.habits,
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
const unlinkEveryone = (ctx) => tx(ctx, (s) => {
  for (const p of s.people) { p.chatId = null; p.code = newCode(); }
});

// ------------------------------------------------------------------ web API
// r = { method, path, body, contentType, host }
// returns { status, body }

async function handleApi(ctx, r) {
  const method = r.method;
  const path = r.path.replace(/\/+$/, '') || '/';
  if (method !== 'GET' && !String(r.contentType || '').startsWith('application/json')) {
    return { status: 415, body: { error: 'JSON required' } };
  }
  const body = r.body && typeof r.body === 'object' && !Array.isArray(r.body) ? r.body : {};
  let extra = {};

  try {
    let m;
    if (method === 'GET' && path === '/api/state') {
      // nothing to change
    } else if (method === 'POST' && path === '/api/events') {
      await tx(ctx, (s) => {
        const ev = cleanEvent(body, s);
        ev.id = s.nextId++;
        s.events.push(ev);
      });
    } else if ((m = path.match(/^\/api\/events\/(\d+)$/)) && (method === 'PUT' || method === 'DELETE')) {
      const id = Number(m[1]);
      const found = await tx(ctx, (s) => {
        const i = s.events.findIndex((e) => e.id === id);
        if (i < 0) return false;
        if (method === 'PUT') Object.assign(s.events[i], cleanEvent(body, s));
        else s.events.splice(i, 1);
        return true;
      });
      if (!found) return { status: 404, body: { error: 'Not found' } };
    } else if (method === 'POST' && path === '/api/habits') {
      const created = await tx(ctx, (s) => {
        if (s.habits.length >= 40) throw new Bad('That is a lot of habits already');
        const hb = { id: 'h' + s.nextHabitId++, ...cleanHabit(body) };
        s.habits.push(hb);
        return hb.id;
      });
      extra = { created };
    } else if ((m = path.match(/^\/api\/habits\/([A-Za-z0-9_-]+)$/)) && method === 'PUT') {
      const hid = m[1];
      const patch = cleanHabit(body);
      const ok = await tx(ctx, (s) => {
        const hb = s.habits.find((x) => x.id === hid);
        if (!hb) return false;
        Object.assign(hb, patch);
        return true;
      });
      if (!ok) return { status: 404, body: { error: 'Not found' } };
    } else if ((m = path.match(/^\/api\/habits\/([A-Za-z0-9_-]+)$/)) && method === 'DELETE') {
      const hid = m[1];
      if (hid === 'other') throw new Bad('"Other" cannot be removed');
      const ok = await tx(ctx, (s) => {
        const i = s.habits.findIndex((x) => x.id === hid);
        if (i < 0) return false;
        s.habits.splice(i, 1);
        for (const ev of s.events) if (ev.category === hid) ev.category = 'other';
        return true;
      });
      if (!ok) return { status: 404, body: { error: 'Not found' } };
    } else if ((m = path.match(/^\/api\/people\/(\d+)$/)) && method === 'PUT') {
      const pid = Number(m[1]);
      const name = String(body.name ?? '').trim().slice(0, 30);
      const ok = await tx(ctx, (s) => {
        const p = s.people.find((x) => x.id === pid);
        if (!p || !name) return false;
        p.name = name;
        return true;
      });
      if (!ok) return { status: 400, body: { error: 'Invalid name' } };
    } else if ((m = path.match(/^\/api\/people\/(\d+)\/reset$/)) && method === 'POST') {
      const pid = Number(m[1]);
      const ok = await tx(ctx, (s) => {
        const p = s.people.find((x) => x.id === pid);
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
      await ctx.makeTg(token)('setMyDescription', { description:
        'Your habit reminders. I message you at the times you set in the Tolani habits tracker; tap ✅ Done to tick them off. Press Start, then send /help to see how to add and manage reminders right here.' }).catch(() => {});
      await ctx.makeTg(token)('setMyShortDescription', { short_description:
        'Habit reminders with a ✅ Done button. /help shows how to use me.' }).catch(() => {});
      await ctx.makeTg(token)('setMyCommands', { commands: [
        { command: 'today', description: 'Your day' },
        { command: 'list', description: 'All reminders' },
        { command: 'add', description: 'Add: /add 18:30 Drink water' },
        { command: 'del', description: 'Remove: /del NUMBER' },
        { command: 'help', description: 'How to use' },
      ] }).catch(() => {});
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
  return { status: 200, body: { ...(await buildState(ctx)), ...extra } };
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
    .map((ev) => `${s.done[`${ev.id}:${me.id}:${z.date}`] ? '✅' : '⬜'} ${ev.time} ${iconOf(s, ev.category)} ${ev.title}`);
  return rows.length ? 'Today:\n' + rows.join('\n') : 'Nothing planned for you today.';
}

async function handleCallback(ctx, cb) {
  const parts = String(cb.data || '').split(':');
  const msg = cb.message;
  if (parts.length !== 3 || parts[0] !== 'done' || !/^\d+$/.test(parts[1]) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parts[2]) || !msg) return;
  const chat = msg.chat.id;
  const z = zoned(ctx.now(), ctx.cfg.tz);
  const res = await tx(ctx, (s) => {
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

// ---- bot commands: /add /list /del /help
const DAYNAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const tagOf = (h) => (h.name.toLowerCase().match(/[a-z0-9]+/) || [h.id])[0];

function helpText(s) {
  return [
    '📅 Tolani habits tracker',
    'I send your reminders at the time you set. Tap ✅ Done on a reminder to tick it off. Everything you change here also shows in the web app, and the other way round.',
    '',
    'Commands',
    '/today – your day (✅ done, ⬜ still to do)',
    '/list – all your reminders, each with a number',
    '/add – new reminder (examples below)',
    '/del 7 – remove reminder number 7',
    '/help – this message',
    '',
    'Adding a reminder: /add TIME [WHEN] TEXT',
    '• /add 18:30 Drink water – every day',
    '• /add 18:30 mon,wed,fri Gym – chosen days (or mon-fri, weekdays, weekend)',
    '• /add 09:00 25/12 Call mum – one date only (DD/MM or YYYY-MM-DD)',
    'Times are in your local time (Benin).',
    '',
    'Pick a habit by adding # and its name, e.g. /add 07:30 Vitamin C #pills',
    s.habits.map((h) => `#${tagOf(h)} ${h.icon} ${h.name}`).join('\n'),
    'Without a #habit the reminder goes under 📌 Other.',
    '',
    'To edit a reminder, switch it off, or create new habits, use the web app.',
  ].join('\n');
}

function parseDays(tok) {
  const t = tok.toLowerCase();
  if (['daily', 'everyday', 'every'].includes(t)) return [0, 1, 2, 3, 4, 5, 6];
  if (t === 'weekdays') return [0, 1, 2, 3, 4];
  if (t === 'weekend' || t === 'weekends') return [5, 6];
  const out = new Set();
  for (const part of t.split(',')) {
    const [a, b] = part.split('-').map((x) => DAYNAMES.indexOf(x.slice(0, 3)));
    if (a < 0 || (part.includes('-') && b < 0)) return null;
    if (!part.includes('-')) out.add(a);
    else for (let i = a; ; i = (i + 1) % 7) { out.add(i); if (i === b) break; }
  }
  return [...out];
}

function parseDate(tok, z) {
  let m = tok.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return tok;
  m = tok.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (!m) return null;
  const mk = (y) => `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const y = Number(z.date.slice(0, 4));
  return mk(y) >= z.date ? mk(y) : mk(y + 1);
}

// Returns { ev } or { err }
function parseAdd(arg, s, me, z) {
  const toks = arg.split(/\s+/).filter(Boolean);
  const tm = (toks.shift() || '').match(/^(\d{1,2})[:h](\d{2})$/i);
  if (!tm) return { err: 'Start with the time, e.g. /add 18:30 Drink water' };
  const time = `${tm[1].padStart(2, '0')}:${tm[2]}`;
  let days = [0, 1, 2, 3, 4, 5, 6];
  let date = null;
  if (toks.length > 1) {
    const d = parseDate(toks[0], z);
    const dd = d ? null : parseDays(toks[0]);
    if (d) { date = d; toks.shift(); } else if (dd) { days = dd; toks.shift(); }
  }
  let category = 'other';
  const words = [];
  for (const w of toks) {
    const hit = w.startsWith('#') && s.habits.find((h) =>
      [h.id, h.name.toLowerCase().replace(/[^a-z0-9]+/g, '')].some((k) => k.startsWith(w.slice(1).toLowerCase()) && w.length > 1));
    if (hit) category = hit.id; else words.push(w);
  }
  const title = words.join(' ');
  if (!title) return { err: 'What should I remind you about? e.g. /add 18:30 Drink water' };
  if (date && date < z.date) return { err: 'That date is in the past.' };
  try {
    return { ev: cleanEvent({ title, time, days, date, who: [me.id], category }, s) };
  } catch (e) {
    if (e instanceof Bad) return { err: e.message };
    throw e;
  }
}

const whenText = (ev) => (ev.date ? ev.date
  : ev.days.length === 7 ? 'every day'
    : ev.days.map((d) => DAYNAMES[d][0].toUpperCase() + DAYNAMES[d].slice(1)).join(','));

function listText(s, me) {
  const rows = s.events.filter((e) => e.who.includes(me.id))
    .sort((a, b) => a.time.localeCompare(b.time))
    .map((e) => `${e.id}. ${e.time} ${iconOf(s, e.category)} ${e.title} (${whenText(e)})${e.active === false ? ' – off' : ''}`);
  return rows.length ? 'Your reminders:\n' + rows.join('\n') + '\n\n/del NUMBER removes one.' : 'No reminders yet. Try /add 18:30 Drink water';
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
  const reply = await tx(ctx, (s) => {
    const me = s.people.find((p) => p.chatId === chat);
    if (cmd === '/start' && arg) {
      const p = s.people.find((x) => safeEq(x.code, arg));
      if (!p) return 'This link is no longer valid. Ask for a new one in the calendar settings.';
      for (const q of s.people) if (q !== p && q.chatId === chat) q.chatId = null;
      p.chatId = chat;
      p.code = newCode(); // single use
      return `Connected ✅ You'll get your reminders here.\n\n${helpText(s)}`;
    }
    if (!me) return 'Open the link from the calendar settings to connect this chat.';
    if (cmd === '/today') return todayText(s, me, z);
    if (cmd === '/list') return listText(s, me);
    if (cmd === '/add') {
      const r = parseAdd(arg, s, me, z);
      if (r.err) return r.err;
      r.ev.id = s.nextId++;
      s.events.push(r.ev);
      return `Added ✅ #${r.ev.id}: ${r.ev.time} ${iconOf(s, r.ev.category)} ${r.ev.title} (${whenText(r.ev)})`;
    }
    if (cmd === '/del') {
      const id = Number(arg.replace(/^#/, ''));
      const i = s.events.findIndex((e) => e.id === id && e.who.includes(me.id));
      if (!Number.isInteger(id) || i < 0) return 'No reminder with that number. /list shows them.';
      const [gone] = s.events.splice(i, 1);
      return `Removed: ${gone.time} ${gone.title}`;
    }
    return helpText(s);
  });
  await send(ctx, chat, reply);
}

// ---------------------------------------------------------------- scheduler

async function tick(ctx) {
  if (!(await ctx.telegram.get()).token) return 0; // Telegram not set up yet: nothing to send
  const now = ctx.now();
  const z = zoned(now, ctx.cfg.tz);
  const out = await tx(ctx, (s) => {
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
        let text = `${iconOf(s, ev.category)} ${ev.title}`;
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
  DEFAULT_HABITS, defaultState, migrate, zoned, handleApi, handleTelegramUpdate, tick,
  safeEq, webhookSecret,
};
