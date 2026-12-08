'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('./core');

const TOKEN = '123456789:' + 'A'.repeat(35);
const NEW_TOKEN = '987654321:' + 'N'.repeat(35); // another bot ("newbot")
const BAD_TOKEN = '000000000:' + 'B'.repeat(35); // Telegram rejects this one

// Default seed: a two-person state (the multi-person code paths still work, the UI just hides it for one person).
function duoState() {
  const d = core.defaultState();
  d.people.push({ id: 2, name: 'Partner', chatId: null, code: 'abcd1234' });
  return d;
}
const SOLO = Symbol('solo');

function makeCtx(startIso = '2026-12-08T07:30:00Z', withBot = true, seed = duoState) {
  let state = null;
  let tgc = withBot ? { token: TOKEN, username: 'testbot' } : {};
  const calls = [];
  const clock = { t: new Date(startIso) };
  const makeTg = (token) => async (method, params) => {
    calls.push({ method, params, token });
    if (token.startsWith('000')) throw new Error(`${method}: Unauthorized`);
    if (method === 'getMe') return { username: token === NEW_TOKEN ? 'newbot' : 'testbot' };
    return {};
  };
  const ctx = {
    store: {
      async transact(fn) {
        const s = state ? JSON.parse(JSON.stringify(state)) : (seed === SOLO ? core.defaultState() : seed());
        const res = fn(s);
        state = s;
        return res;
      },
    },
    telegram: { async get() { return tgc; }, async set(v) { tgc = v; } },
    makeTg,
    tg: async (method, params) => {
      if (!tgc.token) throw new Error('Telegram is not configured');
      return makeTg(tgc.token)(method, params);
    },
    now: () => clock.t,
    cfg: { tz: 'Africa/Porto-Novo' },
  };
  return { ctx, calls, clock, get state() { return state; }, get tgc() { return tgc; } };
}

const api = (ctx, method, path, body) =>
  core.handleApi(ctx, { method, path, body, contentType: 'application/json', host: 'x.web.app' });

const upd = (chat, text) => ({ message: { chat: { id: chat, type: 'private' }, text } });
const sentTo = (calls, chat) => calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chat);

test('timezone conversion: 07:30Z is 08:30 in Porto-Novo (UTC+1)', () => {
  const z = core.zoned(new Date('2026-12-08T07:30:00Z'), 'Africa/Porto-Novo');
  assert.deepEqual([z.date, z.hhmm, z.weekday], ['2026-12-08', '08:30', 1]); // Tuesday
  const late = core.zoned(new Date('2026-12-08T23:30:00Z'), 'Africa/Porto-Novo');
  assert.deepEqual([late.date, late.hhmm, late.weekday], ['2026-12-09', '00:30', 2]);
});

test('no login needed; JSON-only guard on writes', async () => {
  const { ctx } = makeCtx();
  assert.equal((await api(ctx, 'GET', '/api/state')).status, 200);
  const noJson = await core.handleApi(ctx, { method: 'POST', path: '/api/events', body: {}, contentType: 'text/plain' });
  assert.equal(noJson.status, 415);
  assert.equal((await api(ctx, 'GET', '/api/login')).status, 404);
});

test('solo by default: one person, auto-assigned to events, 5 default habits', async () => {
  const { ctx } = makeCtx('2026-12-08T07:30:00Z', true, SOLO);
  const r = await api(ctx, 'GET', '/api/state');
  assert.equal(r.body.people.length, 1);
  assert.deepEqual(r.body.habits.map((h) => h.id), ['pills', 'bible', 'meal', 'rest', 'other']);
  const c = await api(ctx, 'POST', '/api/events', { title: 'Walk', time: '09:00', days: [1] }); // no "who" needed
  assert.deepEqual(c.body.events.at(-1).who, [1]);
});

test('habits: add, rename, use in events, remove falls back to Other', async () => {
  const { ctx } = makeCtx('2026-12-08T07:30:00Z', true, SOLO);
  const a = await api(ctx, 'POST', '/api/habits', { name: '  Drink water ', icon: '💧' });
  assert.equal(a.status, 200);
  assert.equal(a.body.created, 'h1');
  assert.deepEqual(a.body.habits.at(-1), { id: 'h1', name: 'Drink water', icon: '💧' });
  assert.equal((await api(ctx, 'POST', '/api/habits', { name: ' ' })).status, 400);
  assert.equal((await api(ctx, 'POST', '/api/habits', { name: 'x' })).body.habits.at(-1).icon, '✨');
  const e = await api(ctx, 'POST', '/api/events', { title: 'Water', time: '10:00', days: [1], category: 'h1' });
  assert.equal(e.body.events.at(-1).category, 'h1');
  const bogus = await api(ctx, 'POST', '/api/events', { title: 'Q', time: '10:00', days: [1], category: 'nope' });
  assert.equal(bogus.body.events.at(-1).category, 'other');
  const ren = await api(ctx, 'PUT', '/api/habits/h1', { name: 'Water', icon: '🥤' });
  assert.equal(ren.body.habits.find((h) => h.id === 'h1').icon, '🥤');
  assert.equal((await api(ctx, 'PUT', '/api/habits/zzz', { name: 'x' })).status, 404);
  assert.equal((await api(ctx, 'DELETE', '/api/habits/other')).status, 400);
  const del = await api(ctx, 'DELETE', '/api/habits/h1');
  assert.ok(!del.body.habits.some((h) => h.id === 'h1'));
  assert.equal(del.body.events.find((x) => x.title === 'Water').category, 'other');
  const b = await api(ctx, 'POST', '/api/habits', { name: 'Again' });
  assert.equal(b.body.created, 'h3', 'ids are never reused');
});

test('custom habit icon shows in the reminder text', async () => {
  const t = makeCtx('2026-12-08T07:30:00Z', true, SOLO);
  await api(t.ctx, 'POST', '/api/habits', { name: 'Water', icon: '💧' });
  await api(t.ctx, 'POST', '/api/events', { title: 'Drink', time: '08:30', days: [1], category: 'h1' });
  await core.handleTelegramUpdate(t.ctx, upd(111, '/start ' + t.state.people[0].code));
  t.calls.length = 0;
  assert.equal(await core.tick(t.ctx), 1);
  assert.equal(sentTo(t.calls, 111)[0].params.text, '💧 Drink');
});

test('migration from the old two-person data (no habits)', async () => {
  const t = makeCtx();
  await t.ctx.store.transact((s) => { delete s.habits; delete s.nextHabitId; s.events[0].who = [1, 2]; s.events[1].who = [2]; });
  const r = await api(t.ctx, 'GET', '/api/state');
  assert.equal(r.body.people.length, 1);
  assert.equal(r.body.habits.length, 5);
  assert.deepEqual(r.body.events[0].who, [1]);
  assert.deepEqual(r.body.events[1].who, [1], 'events left with nobody go to the first person');
});

test('state has seed data and a deep link per unlinked person', async () => {
  const { ctx } = makeCtx();
  const r = await api(ctx, 'GET', '/api/state');
  assert.equal(r.status, 200);
  assert.equal(r.body.events.length, 6);
  assert.equal(r.body.people.length, 2);
  assert.match(r.body.people[0].link, /^https:\/\/t\.me\/testbot\?start=[0-9a-f]{8}$/);
  assert.equal(r.body.today, '2026-12-08');
});

test('event CRUD and validation', async () => {
  const { ctx } = makeCtx();
  const bad = [
    { title: '', time: '08:00', days: [1], who: [1] },
    { title: 't', time: '25:00', days: [1], who: [1] },
    { title: 't', time: '08:00', days: [], who: [1] },
    { title: 't', time: '08:00', days: [1], who: [9] },
    { title: 't', time: '08:00', date: '2026-02-31', who: [1] },
  ];
  for (const b of bad) assert.equal((await api(ctx, 'POST', '/api/events', b)).status, 400, JSON.stringify(b));
  const c = await api(ctx, 'POST', '/api/events', { title: 'Dishes <b>', time: '20:00', days: [0, 2], who: [1, 2, 2] });
  const ev = c.body.events.at(-1);
  assert.deepEqual([c.status, ev.id, ev.who, ev.title], [200, 7, [1, 2], 'Dishes <b>']);
  const u = await api(ctx, 'PUT', '/api/events/7', { title: 'Dishes', time: '20:30', date: '2026-12-25', who: [2] });
  const ev2 = u.body.events.at(-1);
  assert.deepEqual([ev2.date, ev2.days, ev2.time, ev2.who], ['2026-12-25', [], '20:30', [2]]);
  assert.equal((await api(ctx, 'PUT', '/api/events/99', { title: 'x', time: '08:00', days: [1], who: [1] })).status, 404);
  const d = await api(ctx, 'DELETE', '/api/events/7');
  assert.ok(d.body.events.every((e) => e.id !== 7));
});

test('rename person', async () => {
  const { ctx } = makeCtx();
  const r = await api(ctx, 'PUT', '/api/people/2', { name: 'Her' });
  assert.equal(r.body.people[1].name, 'Her');
  assert.equal((await api(ctx, 'PUT', '/api/people/2', { name: '  ' })).status, 400);
});

test('without a Telegram token: calendar fully works, no links, no sends', async () => {
  const t = makeCtx('2026-12-08T07:30:00Z', false);
  const s = await api(t.ctx, 'GET', '/api/state');
  assert.deepEqual(s.body.telegram, { configured: false, username: '' });
  assert.ok(s.body.people.every((p) => p.link === null && !p.linked));
  const c = await api(t.ctx, 'POST', '/api/events', { title: 'Walk', time: '08:30', days: [1], who: [1] });
  assert.equal(c.status, 200);
  assert.equal(await core.tick(t.ctx), 0);
  assert.deepEqual(t.calls, [], 'no Telegram call at all');
  assert.deepEqual(t.state.sent, {}, 'nothing marked as sent, so reminders will fire once the bot exists');
});

test('adding the bot token later activates reminders and links', async () => {
  const t = makeCtx('2026-12-08T07:30:00Z', false);
  assert.equal((await api(t.ctx, 'POST', '/api/telegram', {})).status, 400); // nothing to activate
  assert.equal((await api(t.ctx, 'POST', '/api/telegram', { token: 'garbage' })).status, 400);
  assert.equal((await api(t.ctx, 'POST', '/api/telegram', { token: BAD_TOKEN })).status, 400);
  assert.deepEqual(t.tgc, {}, 'rejected tokens are not saved');
  const ok = await api(t.ctx, 'POST', '/api/telegram', { token: TOKEN });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.telegram, { configured: true, username: 'testbot' });
  assert.match(ok.body.people[0].link, /^https:\/\/t\.me\/testbot\?start=[0-9a-f]{8}$/);
  const hook = t.calls.find((c) => c.method === 'setWebhook');
  assert.equal(hook.params.url, 'https://x.web.app/telegram');
  assert.equal(hook.params.secret_token, core.webhookSecret(TOKEN));
  assert.ok(!JSON.stringify(ok.body).includes(TOKEN), 'token never sent back to the browser');
});

test('re-activate with the stored token; switching bots unlinks chats; removing clears all', async () => {
  const t = await linked();
  assert.equal((await api(t.ctx, 'POST', '/api/telegram', {})).status, 200); // re-activate, same bot
  assert.deepEqual(t.state.people.map((p) => p.chatId), [111, 222], 'same bot keeps links');
  await api(t.ctx, 'POST', '/api/telegram', { token: NEW_TOKEN });
  assert.equal(t.tgc.username, 'newbot');
  assert.deepEqual(t.state.people.map((p) => p.chatId), [null, null], 'different bot: chats unlinked');
  const rm = await api(t.ctx, 'DELETE', '/api/telegram');
  assert.equal(rm.status, 200);
  assert.deepEqual(rm.body.telegram, { configured: false, username: '' });
  assert.ok(t.calls.some((c) => c.method === 'deleteWebhook'));
});

test('linking via /start code: single use, strangers ignored', async () => {
  const t = makeCtx();
  await t.ctx.store.transact(() => {}); // create state
  const codes = t.state.people.map((p) => p.code);
  await core.handleTelegramUpdate(t.ctx, upd(111, '/start ' + codes[0]));
  await core.handleTelegramUpdate(t.ctx, upd(222, '/start ' + codes[1]));
  assert.deepEqual(t.state.people.map((p) => p.chatId), [111, 222]);
  assert.match(sentTo(t.calls, 111)[0].params.text, /Connected/);
  await core.handleTelegramUpdate(t.ctx, upd(333, '/start ' + codes[0]));
  assert.equal(t.state.people[0].chatId, 111);
  assert.match(sentTo(t.calls, 333)[0].params.text, /no longer valid/);
  await core.handleTelegramUpdate(t.ctx, upd(444, '/today'));
  assert.match(sentTo(t.calls, 444)[0].params.text, /Open the link/);
});

async function linked() {
  const t = makeCtx();
  await t.ctx.store.transact(() => {});
  const codes = t.state.people.map((p) => p.code);
  await core.handleTelegramUpdate(t.ctx, upd(111, '/start ' + codes[0]));
  await core.handleTelegramUpdate(t.ctx, upd(222, '/start ' + codes[1]));
  t.calls.length = 0;
  return t;
}

test('reminders: right time, once only, both people, note and "with" line', async () => {
  const t = await linked();
  // 07:30Z = 08:30 local. Add a shared event at 08:30 local.
  await api(t.ctx, 'POST', '/api/events', { title: 'Walk', time: '08:30', days: [0, 1, 2, 3, 4, 5, 6], who: [1, 2], note: 'bring keys' });
  assert.equal(await core.tick(t.ctx), 2);
  const a = sentTo(t.calls, 111)[0].params;
  assert.match(a.text, /Walk\nbring keys\n\(with Partner\)/);
  assert.equal(a.reply_markup.inline_keyboard[0][0].callback_data, 'done:7:2026-12-08');
  assert.equal(sentTo(t.calls, 222).length, 1);
  t.calls.length = 0;
  assert.equal(await core.tick(t.ctx), 0, 'no duplicate on next tick');
  t.clock.t = new Date('2026-12-08T07:36:00Z'); // 6 min late: beyond grace
  assert.equal(await core.tick(t.ctx), 0);
});

test('reminders: inactive, wrong weekday and unlinked people are skipped', async () => {
  const t = await linked();
  await api(t.ctx, 'POST', '/api/events', { title: 'Off', time: '08:30', days: [0, 1, 2, 3, 4, 5, 6], who: [1], active: false });
  await api(t.ctx, 'POST', '/api/events', { title: 'Wed only', time: '08:30', days: [2], who: [1] }); // today is Tuesday
  assert.equal(await core.tick(t.ctx), 0);
  await api(t.ctx, 'POST', '/api/people/1/reset', {});
  await api(t.ctx, 'POST', '/api/events', { title: 'Now', time: '08:30', days: [1], who: [1] });
  assert.equal(await core.tick(t.ctx), 0, 'unlinked person gets nothing');
});

test('done button marks, edits the message and notifies the partner', async () => {
  const t = await linked();
  await api(t.ctx, 'POST', '/api/events', { title: 'Walk', time: '08:30', days: [1], who: [1, 2] });
  await core.tick(t.ctx);
  t.calls.length = 0;
  await core.handleTelegramUpdate(t.ctx, { callback_query: { id: 'q1', data: 'done:7:2026-12-08', message: { chat: { id: 222 }, message_id: 5, text: '📌 Walk' } } });
  assert.ok(t.calls.some((c) => c.method === 'editMessageText' && c.params.text === '✅ 📌 Walk'));
  assert.match(sentTo(t.calls, 111)[0].params.text, /Partner did: Walk/);
  const s = await api(t.ctx, 'GET', '/api/state');
  assert.ok(s.body.done.includes('7:2'));
  await core.handleTelegramUpdate(t.ctx, upd(222, '/today'));
  assert.match(sentTo(t.calls, 222).at(-1).params.text, /✅ 08:30 📌 Walk/);
  // a stranger tapping a button does nothing
  const before = JSON.stringify(t.state.done);
  await core.handleTelegramUpdate(t.ctx, { callback_query: { id: 'q2', data: 'done:7:2026-12-08', message: { chat: { id: 999 }, message_id: 6, text: 'x' } } });
  assert.equal(JSON.stringify(t.state.done), before);
});

test('old sent/done entries are pruned after 60 days', async () => {
  const t = await linked();
  await t.ctx.store.transact((s) => { s.sent['1:1'] = '2026-01-01'; s.done['1:1:2026-01-01'] = '08:00'; s.done['1:1:2026-12-01'] = '08:00'; });
  await core.tick(t.ctx);
  assert.equal(t.state.sent['1:1'], undefined);
  assert.equal(t.state.done['1:1:2026-01-01'], undefined);
  assert.ok(t.state.done['1:1:2026-12-01']);
});

test('bot: /add /list /del with times, days, dates and #habit', async () => {
  const t = makeCtx('2026-12-08T07:30:00Z', true, SOLO);
  await t.ctx.store.transact(() => {});
  await core.handleTelegramUpdate(t.ctx, upd(111, '/start ' + t.state.people[0].code));
  const say = async (txt) => { t.calls.length = 0; await core.handleTelegramUpdate(t.ctx, upd(111, txt)); return sentTo(t.calls, 111)[0].params.text; };
  assert.match(await say('/add 18:30 Drink water'), /Added ✅ #7: 18:30 📌 Drink water \(every day\)/);
  assert.match(await say('/add 8:05 mon-fri Gym #meal'), /#8: 08:05 🍽️ Gym \(Mon,Tue,Wed,Thu,Fri\)/);
  assert.match(await say('/add 09:00 25/12 Call mum'), /#9: 09:00 📌 Call mum \(2026-12-25\)/);
  assert.match(await say('/add 09:00 01/01 New year'), /2027-01-01/);
  assert.match(await say('/add 09:00 2026-01-01 Old'), /in the past/);
  assert.match(await say('/add soon water'), /Start with the time/);
  assert.match(await say('/add 18:30'), /What should I remind/);
  assert.match(await say('/add 18:30 weekend #bible Read'), /📖 Read \(Sat,Sun\)/);
  const list = await say('/list');
  assert.match(list, /7\. 18:30 📌 Drink water \(every day\)/);
  assert.match(await say('/del 7'), /Removed: 18:30 Drink water/);
  assert.match(await say('/del 7'), /No reminder with that number/);
  const help = await say('/help');
  assert.match(help, /\/add 18:30 Drink water/);
  assert.match(help, /#pills 💊 Pills \/ vitamins/);
  assert.match(help, /#bible 📖 Bible reading plan/);
  assert.match(await say('hello?'), /Commands/);
  const s = await api(t.ctx, 'GET', '/api/state');
  assert.ok(s.body.events.some((e) => e.title === 'Gym' && e.category === 'meal'));
});
