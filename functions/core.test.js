'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('./core');

function makeCtx(startIso = '2026-12-08T07:30:00Z') {
  let state = null;
  const calls = [];
  const clock = { t: new Date(startIso) };
  const ctx = {
    store: {
      async transact(fn) {
        const s = state ? JSON.parse(JSON.stringify(state)) : core.defaultState();
        const res = fn(s);
        state = s;
        return res;
      },
    },
    tg: async (method, params) => { calls.push({ method, params }); return {}; },
    now: () => clock.t,
    cfg: { password: 'pw', tz: 'Africa/Porto-Novo', token: '123:abc' },
    botUsername: async () => 'testbot',
  };
  return { ctx, calls, clock, get state() { return state; } };
}

const api = (ctx, method, path, body, session = core.sessionToken('pw')) =>
  core.handleApi(ctx, { method, path, body, contentType: 'application/json', session, host: 'x.web.app' });

const upd = (chat, text) => ({ message: { chat: { id: chat, type: 'private' }, text } });
const sentTo = (calls, chat) => calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === chat);

test('timezone conversion: 07:30Z is 08:30 in Porto-Novo (UTC+1)', () => {
  const z = core.zoned(new Date('2026-12-08T07:30:00Z'), 'Africa/Porto-Novo');
  assert.deepEqual([z.date, z.hhmm, z.weekday], ['2026-12-08', '08:30', 1]); // Tuesday
  const late = core.zoned(new Date('2026-12-08T23:30:00Z'), 'Africa/Porto-Novo');
  assert.deepEqual([late.date, late.hhmm, late.weekday], ['2026-12-09', '00:30', 2]);
});

test('auth: login, wrong password, protected routes, CSRF guard', async () => {
  const { ctx } = makeCtx();
  assert.equal((await api(ctx, 'GET', '/api/state', null, '')).status, 401);
  const bad = await api(ctx, 'POST', '/api/login', { password: 'nope' }, '');
  assert.equal(bad.status, 401);
  const good = await api(ctx, 'POST', '/api/login', { password: 'pw' }, '');
  assert.equal(good.status, 200);
  assert.equal(good.session, core.sessionToken('pw'));
  const noJson = await core.handleApi(ctx, { method: 'POST', path: '/api/events', body: {}, contentType: 'text/plain', session: good.session });
  assert.equal(noJson.status, 415);
  assert.equal((await api(ctx, 'POST', '/api/logout', {})).session, '');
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

test('rename person and webhook setup', async () => {
  const { ctx, calls } = makeCtx();
  const r = await api(ctx, 'PUT', '/api/people/2', { name: 'Her' });
  assert.equal(r.body.people[1].name, 'Her');
  assert.equal((await api(ctx, 'PUT', '/api/people/2', { name: '  ' })).status, 400);
  const w = await api(ctx, 'POST', '/api/setup-webhook', {});
  assert.equal(w.body.url, 'https://x.web.app/telegram');
  const call = calls.find((c) => c.method === 'setWebhook');
  assert.equal(call.params.secret_token, core.webhookSecret('123:abc'));
  assert.equal((await api(ctx, 'POST', '/api/setup-webhook', {}, 'bad')).status, 401);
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
