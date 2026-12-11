const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

// Run with: node --experimental-vm-modules --test tests/hark-first-name.test.cjs
const source = fs.readFileSync(path.join(__dirname, '..', 'hark-cross-domain-storage.user.js'), 'utf8');
const main = 'import {s as Ft} from "./chat.js"; import {t as Lu} from "./api.js";'
  + 'import {ot as ue} from "./auth.js";'
  + 'function page() { Ft.getState().projection.activeActivity; Lu.messages.sendMessage.mutate({}); ue.getSession(); Lu.billing.autoTopup.get.query(); }';
const greeting = { id: 'greeting', role: 'assistant', content: '嘿，我是 Hark。', onboarding: { step: 'launchGreeting' } };
const question = { id: 'question', role: 'assistant', content: '你叫什么名字？', onboarding: { awaitsReply: true } };
const answer = { id: 'answer', role: 'user', content: 'Marie' };
const snapshot = (rows = [greeting, question], extras = {}) => {
  const messages = Object.fromEntries(rows.map(row => [row.id, row]));
  return {
    conversationId: 'conversation', initialSnapshotIds: new Set(Object.keys(messages)), pending: [],
    confirmed: { messages, log: rows.map(row => ({ id: row.id, kind: 'message' })) },
    projection: { messages }, ...extras,
  };
};
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check) {
  const deadline = Date.now() + 6000;
  while (!check()) { assert.ok(Date.now() < deadline, 'timed out'); await pause(); }
}

function fixture(options = {}) {
  const values = options.values ?? new Map();
  const calls = [];
  const summaryCalls = [];
  const logs = [];
  const listeners = new Set();
  const draft = { value: options.draft ?? '' };
  let state = options.state ?? snapshot();
  const store = {
    getState: () => state,
    subscribe: callback => { listeners.add(callback); return () => listeners.delete(callback); },
  };
  const location = { hostname: 'hark.com', origin: 'https://hark.com', pathname: options.route ?? '/chat' };
  const window = new EventTarget();
  window.top = window.self = window;
  window.navigation = new EventTarget();
  window.fetch = async (url, config) => {
    assert.equal(url, 'https://hark.com/assets/main-fixture.js');
    assert.equal(config.credentials, 'omit');
    return { ok: true, text: async () => options.main ?? main };
  };
  const modules = {
    'chat.js': { s: store },
    'api.js': { t: { messages: { sendMessage: { mutate: async request => {
      calls.push({ ...request });
      return options.send?.(request) ?? { messageId: 'sent' };
    } } }, billing: { summary: { query: (...args) => {
      summaryCalls.push(args);
      return {};
    } } } } },
    'auth.js': { ot: { getSession: options.session ?? (async () => ({
      data: { user: { id: options.userId ?? 'user', email: options.email ?? 'annabellesmith123@example.com', isAnonymous: false } },
    })) } },
  };
  const context = vm.createContext({
    window, location, URL, TextEncoder, crypto: webcrypto, AbortController,
    // Fast-forward the delay in other cases; the timing test uses the real timer.
    setTimeout: options.setTimeout ?? ((callback) => setTimeout(callback, 0)),
    console: { log: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) },
    document: { querySelector: () => draft },
    performance: { getEntriesByType: () => [{ name: 'https://hark.com/assets/main-fixture.js' }] },
    PerformanceObserver: class { observe() {} disconnect() {} },
    fetch: (...args) => window.fetch(...args),
    GM_getValue: (key, fallback) => values.has(key) ? values.get(key) : fallback,
    GM_setValue: (key, value) => values.set(key, value),
    GM_getResourceText: name => options.resource ?? JSON.stringify(name === 'harkMaleFirstNames'
      ? ['Ann', 'Annabelle', 'John'] : ['Marie', 'Annabelle']),
  });
  const script = options.delaySeconds === undefined ? source : source.replace(
    /const FIRST_NAME_REPLY_DELAY_SECONDS = [\d.]+;/,
    `const FIRST_NAME_REPLY_DELAY_SECONDS = ${options.delaySeconds};`,
  );
  new vm.Script(script, {
    importModuleDynamically: async specifier => {
      const exports = modules[new URL(specifier).pathname.split('/').pop()];
      assert.ok(exports, `unexpected module: ${specifier}`);
      const module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      }, { context });
      await module.link(() => {});
      await module.evaluate();
      return module;
    },
  }).runInContext(context);
  return {
    values, calls, summaryCalls, logs, draft, listeners,
    ready: () => until(() => logs.some(line => line.includes('已监听') || line.includes('无法监听'))),
    sent: () => until(() => logs.some(line => line.includes('已回复') || line.includes('未完成'))),
    emit(next = state) { state = next; for (const callback of listeners) callback(next); },
    route(value) { location.pathname = value; window.navigation.dispatchEvent(new Event('currententrychange')); },
    page(type) { window.dispatchEvent(new Event(type)); },
  };
}

test('the editable delay is expressed in seconds and accepts fractional or zero values', async () => {
  for (const seconds of [1.5, 0]) {
    let milliseconds;
    const h = fixture({ delaySeconds: seconds, setTimeout: (callback, ms) => {
      milliseconds = ms;
      return setTimeout(callback, 0);
    } });
    await h.sent();
    assert.equal(milliseconds, seconds * 1000);
    assert.equal(h.calls.length, 1);
  }
});

test('waits eight seconds before sending without resetting the timer or querying quotas', async () => {
  let sentAt;
  const startedAt = Date.now();
  const h = fixture({ setTimeout, send: () => { sentAt = Date.now(); } });
  await h.ready();
  h.emit(); h.emit();
  await new Promise(resolve => setTimeout(resolve, 7800));
  assert.equal(h.calls.length, 0);
  assert.equal(h.summaryCalls.length, 0);
  h.emit();
  await h.sent();
  assert.equal(h.calls.length, 1);
  assert.equal(h.summaryCalls.length, 0);
  assert.ok(sentAt - startedAt >= 8000);
  assert.ok(sentAt - startedAt < 10000, 'events must not restart the delay');
});

for (const change of ['manual answer', 'draft', 'route', 'conversation']) {
  test(`cancels sending if a ${change} appears during the delay`, async () => {
    let finishDelay;
    const h = fixture({ setTimeout: resolve => { finishDelay = resolve; } });
    await until(() => finishDelay);
    if (change === 'manual answer') h.emit(snapshot([greeting, question, answer]));
    if (change === 'draft') h.draft.value = 'Please wait';
    if (change === 'route') h.route('/settings');
    if (change === 'conversation') h.emit(snapshot(undefined, { conversationId: 'another' }));
    finishDelay();
    await pause();
    assert.equal(h.calls.length, 0);
    assert.equal(h.summaryCalls.length, 0);
  });
}

test('does not query quotas while the name send is pending or after it completes', async () => {
  let finishSend;
  const h = fixture({ send: () => new Promise(resolve => { finishSend = resolve; }) });
  await until(() => h.calls.length === 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.values.size, 0, 'the name send has not completed');
  h.emit(); h.emit(); await pause();
  assert.equal(h.summaryCalls.length, 0);
  finishSend({ messageId: 'sent' });
  await h.sent();
  assert.equal(h.summaryCalls.length, 0);
  assert.equal(h.values.get('hark.onboarding.first-name.v1.user.conversation').sent, true);
});

test('initial ready snapshot replies with the birthday script name, using the logged-in email', async () => {
  const h = fixture({ values: new Map([['hark.mail.selected-email.v1', 'john999@example.com']]) });
  await h.sent();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].message, 'Annabelle');
  assert.equal(h.calls[0].expectedUserId, 'user');
  assert.equal(h.calls[0].conversationId, 'conversation');
  assert.match(h.calls[0].idempotencyKey, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(h.values.get('hark.onboarding.first-name.v1.user.conversation').sent, true);
});

test('waits for the snapshot, both greetings, and pending operations to finish', async () => {
  const h = fixture({ state: snapshot([], { initialSnapshotIds: null }) });
  await h.ready(); await pause();
  assert.equal(h.calls.length, 0);
  h.emit(snapshot([greeting])); await pause();
  assert.equal(h.calls.length, 0);
  h.emit(snapshot(undefined, { pending: [{}] })); await pause();
  assert.equal(h.calls.length, 0);
  h.emit(snapshot()); await h.sent();
  assert.equal(h.calls.length, 1);
});

test('logs message snapshots, updates and send timing without repeating unchanged messages', async () => {
  let finishDelay;
  const h = fixture({ state: snapshot([greeting]), setTimeout: resolve => { finishDelay = resolve; } });
  const messageLogs = () => h.logs.filter(line => line.startsWith('[Hark消息]'));
  await h.ready();
  assert.equal(messageLogs().length, 1);
  assert.ok(messageLogs()[0].includes('初始读取') && messageLogs()[0].includes(JSON.stringify(greeting)));
  assert.match(messageLogs()[0], /\d{2}:\d{2}:\d{2}\.\d{3}/);
  assert.equal(finishDelay, undefined, 'one greeting must not start the name timer');
  h.emit(); h.emit();
  assert.equal(messageLogs().length, 1);
  h.emit(snapshot());
  assert.equal(messageLogs().length, 2);
  assert.ok(messageLogs()[1].includes('状态更新') && messageLogs()[1].includes(JSON.stringify(question)));
  const scheduled = h.logs.findIndex(line => line.includes('开始等待 8 秒'));
  assert.ok(scheduled > h.logs.indexOf(messageLogs()[1]));
  assert.equal(h.calls.length, 0);
  const updated = { ...question, content: '你的名字是什么？' };
  h.emit(snapshot([greeting, updated])); h.emit();
  assert.equal(messageLogs().length, 3);
  assert.ok(messageLogs()[2].includes(JSON.stringify(updated)));
  finishDelay();
  await h.sent();
  assert.equal(h.calls.length, 1);
  const sending = h.logs.findIndex(line => line.includes('开始发送 FirstName'));
  const sent = h.logs.findIndex(line => line.includes('已回复 FirstName'));
  assert.ok(sending > scheduled && sent > sending);
});

test('repeated events, route changes and restoring a page do not repeat the reply', async () => {
  const h = fixture(); await h.sent();
  for (let i = 0; i < 5; i += 1) h.emit();
  h.route('/settings'); assert.equal(h.listeners.size, 0);
  h.route('/chat'); await pause();
  h.page('pagehide'); assert.equal(h.listeners.size, 0);
  h.page('pageshow'); await pause();
  assert.equal(h.calls.length, 1);
});

test('persistent state suppresses a reply even if a refreshed snapshot still has no answer', async () => {
  const first = fixture(); await first.sent();
  const refresh = fixture({ values: first.values }); await refresh.ready(); await pause();
  assert.equal(refresh.calls.length, 0);
  assert.equal(refresh.summaryCalls.length, 0);
});

for (const [description, state] of [
  ['an existing answer', snapshot([greeting, question, answer])],
  ['a user reply still in the projection', snapshot(undefined, { projection: { messages: { answer } } })],
  ['an ordinary chat', snapshot([{ ...greeting, onboarding: undefined }, question])],
  ['a question that does not await a reply', snapshot([greeting, { ...question, onboarding: {} }])],
]) {
  test(`skips ${description}`, async () => {
    const h = fixture({ state }); await h.ready(); await pause();
    assert.equal(h.calls.length, 0);
  });
}

test('skips a manual draft and never replaces its text', async () => {
  const h = fixture({ draft: 'My name is...' }); await h.ready(); await pause();
  assert.equal(h.calls.length, 0);
  assert.equal(h.draft.value, 'My name is...');
});

for (const route of ['/project/example', '/chat/example', '/settings']) {
  test(`does not send on ${route}`, async () => {
    const h = fixture({ route }); await pause();
    assert.equal(h.listeners.size, 0);
    assert.equal(h.calls.length, 0);
    if (route === '/settings') { h.route('/chat'); await h.sent(); assert.equal(h.calls.length, 1); }
  });
}

for (const change of ['manual answer', 'draft', 'route', 'conversation']) {
  test(`rechecks a ${change} that appears while reading the session`, async () => {
    let finish;
    const h = fixture({ session: () => new Promise(resolve => { finish = resolve; }) });
    await until(() => finish);
    if (change === 'manual answer') h.emit(snapshot([greeting, question, answer]));
    if (change === 'draft') h.draft.value = 'Please wait';
    if (change === 'route') h.route('/settings');
    if (change === 'conversation') h.emit(snapshot(undefined, { conversationId: 'another' }));
    finish({ data: { user: { id: 'user', email: 'john123@example.com' } } });
    await pause();
    assert.equal(h.calls.length, 0);
  });
}

test('failed sends retry only on refresh and reuse the same server idempotency key', async () => {
  const first = fixture({ send: () => { throw new TypeError('network unavailable'); } });
  await first.sent(); first.emit(); first.emit(); await pause();
  assert.equal(first.calls.length, 1);
  assert.equal(first.values.size, 0);
  const refresh = fixture({ values: first.values }); await refresh.sent();
  assert.equal(refresh.calls[0].idempotencyKey, first.calls[0].idempotencyKey);
});

test('concurrent tabs generate the same request key and the server admits one delivery', async () => {
  const delivered = new Set();
  const options = { send: request => delivered.add(request.idempotencyKey) };
  const first = fixture(options); const second = fixture(options);
  await Promise.all([first.sent(), second.sent()]);
  assert.equal(delivered.size, 1);
});

test('account markers and request keys are separate for each logged-in account', async () => {
  const first = fixture(); await first.sent();
  const second = fixture({ values: first.values, userId: 'another-user', email: 'mariearcher6872@outlook.com' });
  await second.sent();
  assert.equal(second.calls[0].message, 'Marie');
  assert.equal(second.calls[0].expectedUserId, 'another-user');
  assert.notEqual(second.calls[0].idempotencyKey, first.calls[0].idempotencyKey);
});

test('preserves the birthday script fallback when no dictionary name matches', async () => {
  const h = fixture({ email: 'xyzsmith456@example.com' }); await h.sent();
  assert.equal(h.calls[0].message, 'xyzsmith');
});

for (const [description, options] of [
  ['an invalid dataset', { resource: '[]' }],
  ['an empty name', { email: '123@example.com' }],
  ['an unavailable session', { session: async () => ({ data: null }) }],
  ['an anonymous account', { session: async () => ({ data: { user: { id: 'user', email: 'john@example.com', isAnonymous: true } } }) }],
]) {
  test(`does not send with ${description}`, async () => {
    const h = fixture(options); await h.sent();
    assert.equal(h.calls.length, 0);
    assert.equal(h.values.size, 0);
  });
}

test('unknown frontend versions stop without sending', async () => {
  const h = fixture({ main: 'export {};' }); await h.ready();
  assert.ok(h.logs.some(line => line.includes('未识别此版本')));
  assert.equal(h.calls.length, 0);
});

test('resource URLs and versions match the birthday script', () => {
  const birthday = fs.readFileSync(path.join(__dirname, '..', 'hark-random-birthday.user.js'), 'utf8');
  const resources = text => text.split('\n').filter(line => line.startsWith('// @resource')).map(line => line.trim());
  assert.deepEqual(resources(source), resources(birthday));
});
