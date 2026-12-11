const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

// Run with: node --test tests/hark-token-summary.test.cjs (Windows with Edge).
const browser = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const source = fs.readFileSync(path.join(__dirname, '..', 'hark-cross-domain-storage.user.js'), 'utf8');

async function browserChecks(source, viewportWidth, bootstrap, unavailable) {
  const checks = [];
  const check = (condition, message) => { if (!condition) throw new Error(message); checks.push(message); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const until = async (condition) => {
    for (let i = 0; i < 100; i += 1) {
      if (condition()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for the response body to update the panel');
  };
  const summary = (changes = {}) => ({ meters: { harkTokens: {
    dailyLimit: 8000000, dailyResetsAt: '2026-12-12T07:50:12Z', dailyUsed: 0,
    poolLimit: 40000000, poolResetsAt: '2027-01-11T07:45:16Z', poolUsed: 0, ...changes,
  }, perFeature: [] } });
  const calls = [];
  const mainCalls = [];
  const imports = [];
  const nativeCalls = [];
  const nativeRequests = [];
  const logs = [];
  const sentNames = [];
  const replyTimers = [];
  const values = new Map();
  const messages = {
    greeting: { id: 'greeting', role: 'assistant', onboarding: { step: 'launchGreeting' } },
    question: { id: 'question', role: 'assistant', content: '你叫什么名字？', onboarding: { awaitsReply: true } },
  };
  const chat = {
    conversationId: 'conversation', initialSnapshotIds: new Set(Object.keys(messages)), pending: [],
    confirmed: { messages, log: Object.keys(messages).map(id => ({ id, kind: 'message' })) },
    projection: { messages },
  };
  const page = bootstrap ? {} : window;
  const sandboxFetch = window.fetch;
  const fixtureLocation = {
    hostname: 'hark.com', origin: 'https://hark.com', pathname: bootstrap ? '/login' : '/settings',
  };
  let next;
  let nativeError;
  page.fetch = function (...args) { calls.push({ receiver: this, args }); return next; };
  const api = { billing: { summary: { query(...args) {
    nativeCalls.push({ receiver: this, args });
    if (nativeError) throw nativeError;
    const config = {
      headers: new Headers({ 'X-Fixture-Request': String(nativeCalls.length) }),
      credentials: 'include', signal: AbortSignal.timeout(10000),
    };
    nativeRequests.push(config);
    return page.fetch('https://hark.com/api/billing/summary', config).then(async response => {
      if (!response.ok) throw new Error(`Native API: HTTP ${response.status}`);
      return response.json();
    });
  } } }, messages: { sendMessage: { mutate(request) {
    sentNames.push(request);
    return Promise.resolve({ messageId: 'sent' });
  } } } };
  const modules = {
    'chat.js': { s: { getState: () => chat, subscribe: () => () => {} } },
    'api.js': { t: api }, 'auth.js': { ot: { getSession: async () => ({
      data: { user: { id: 'user', email: 'marie123@example.com' } },
    }) } },
  };
  const entry = 'https://assets.hark.com/assets/main-fixture.js';
  const main = 'import {s as Ft} from "./chat.js"; import {t as Lu} from "./api.js";'
    + 'import {ot as ue} from "./auth.js"; function page() {'
    + 'Ft.getState().projection.activeActivity; Lu.messages.sendMessage.mutate({}); ue.getSession();'
    + 'Lu.billing.autoTopup.get.query(); }';
  const fetchEntry = async (url, config) => {
    check(url === entry, 'the userscript fetch only reads the page entry module');
    mainCalls.push(config);
    return { ok: true, text: async () => unavailable ? 'export {};' : main };
  };
  // VM tests exercise import() itself; this UI fixture supplies the same exported objects.
  const install = () => new Function('location', 'unsafeWindow', 'performance', 'PerformanceObserver',
    'fetch', 'importFixture', 'setTimeout', 'GM_getValue', 'GM_setValue', 'GM_getResourceText', 'console',
    source.replace('await import(url.href)', 'await importFixture(url.href)'))(
    fixtureLocation, page, { getEntriesByType: () => [{ name: entry }] },
    class { observe() {} disconnect() {} }, fetchEntry, async url => {
      imports.push(url);
      check(new URL(url).origin === 'https://assets.hark.com', 'imports use the page asset origin');
      return modules[new URL(url).pathname.split('/').pop()];
    },
    (callback, milliseconds) => replyTimers.push({ callback, milliseconds }),
    (key, fallback) => values.has(key) ? values.get(key) : fallback,
    (key, value) => values.set(key, value), () => JSON.stringify(['Marie']),
    { log: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) },
  );
  const panel = () => document.querySelector('#hark-token-summary');
  const field = (prefix, selector) => panel().shadowRoot.querySelector(`[data-meter="${prefix}"] ${selector}`).textContent;
  const usage = () => field('daily', '.value');
  const receive = async (input, body, status = 200) => {
    const response = new Response(JSON.stringify(body), { status });
    next = Promise.resolve(response);
    const result = page.fetch(input);
    check(result === next, 'fetch returns the original Promise');
    check(await result === response, 'fetch returns the original Response');
    await result.then(value => value.json());
    await settle();
    return response;
  };

  try {
    install();
    check(calls.length === 0 && !panel(), 'initialization waits for DOM readiness');
    // An immediate response while the parser is still in <head> must survive until body exists.
    check(document.body === null, 'fixture starts before body is available');
    if (!bootstrap) {
      next = Promise.resolve({ ok: true, clone: () => ({ json: async () => summary() }) });
      page.fetch('/api/billing/summary');
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      check(!panel(), 'an early response does not mount into a missing body');
    }
    await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    await settle();
    check(innerWidth <= viewportWidth, `layout width ${innerWidth} fits screenshot width ${viewportWidth}`);
    if (unavailable) {
      fixtureLocation.pathname = '/settings/billing';
      window.dispatchEvent(new Event('popstate'));
      const button = panel().shadowRoot.querySelector('button');
      check(calls.length === 0 && !button.disabled, 'entering settings waits for a manual refresh');
      button.click();
      await until(() => panel()?.shadowRoot.querySelector('.updated').textContent.includes('读取失败'));
      check(calls.length === 0 && nativeCalls.length === 0 && imports.length === 0,
        'an unknown frontend shows a failure without constructing a fallback HTTP request');
      check(!button.disabled && usage() === '— / —', 'an unavailable native API leaves a visible retry control');
      button.click();
      await until(() => !button.disabled);
      check(calls.length === 0, 'retrying an unknown frontend never fabricates request headers or quota fetches');
      document.getElementById('result').textContent = 'PASS ' + checks.length + '\n' + checks.join('\n');
      return;
    }
    if (bootstrap) {
      check(window.fetch === sandboxFetch, 'the page fetch is hooked through unsafeWindow, separately from the userscript fetch');
      check(calls.length === 0 && !panel(), 'the login page does not request or show account quotas');
      let finishInitial;
      next = new Promise(resolve => { finishInitial = resolve; });
      fixtureLocation.pathname = '/chat';
      window.dispatchEvent(new Event('popstate'));
      check(usage() === '— / —' && panel().shadowRoot.querySelector('.updated').textContent.includes('等待页面查询'),
        'the panel is visible while waiting for the website summary response');
      const button = panel().shadowRoot.querySelector('button');
      await until(() => replyTimers.length === 1);
      check(calls.length === 0 && nativeCalls.length === 0 && !button.disabled,
        'entering chat does not query quotas before sending the name');
      check(!logs.some(line => line.includes('调用网页原生 billing.summary.query()')),
        'startup logs do not claim a script-originated summary query');
      check(replyTimers[0].milliseconds === 8000, 'the default name reply delay is eight seconds');
      const early = page.fetch('/api/billing/summary');
      check(logs.some(line => line.includes('[页面或其他脚本] summary 请求')),
        'an early request outside this script is labelled separately');
      replyTimers[0].callback();
      await until(() => values.get('hark.onboarding.first-name.v1.user.conversation')?.sent);
      check(sentNames.length === 1 && sentNames[0].message === 'Marie',
        'sending the name still succeeds after its configured delay');
      check(nativeCalls.length === 0 && calls.length === 1,
        'sending the name reuses the website request without issuing an extra summary query');
      button.click();
      check(button.disabled && calls.length === 1, 'manual refresh does not duplicate an in-flight request');
      check(mainCalls.length === 1, 'quota and chat share one main-module inspection');
      finishInitial(new Response(JSON.stringify(summary())));
      await early; await settle();
      await until(() => usage() === '0 / 8,000,000');
      check(usage() === '0 / 8,000,000'
        && panel().shadowRoot.querySelector('.updated').textContent.includes('页面或其他脚本'),
        'the panel displays the website own quota response and identifies its source');
      check(nativeCalls.length === 0 && calls.length === 1,
        'a successful website response does not trigger a supplementary query');
    } else {
      check(calls.length === 1 && usage() === '0 / 8,000,000', 'an early response is displayed without an extra bootstrap request');
      check(panel().shadowRoot.querySelector('.updated').textContent.includes('页面或其他脚本')
        && logs.some(line => line.includes('外部请求发起栈')),
        'the panel and console identify an early externally-triggered query');
    }

    const config = { headers: { 'X-Fixture': 'unchanged' }, credentials: 'include' };
    const response = new Response(JSON.stringify(summary()));
    next = Promise.resolve(response);
    const receiver = { tag: 'original receiver' };
    const result = page.fetch.call(receiver, 'https://hark.com/api/billing/summary', config);
    check(result === next && calls.at(-1).receiver === receiver && calls.at(-1).args[1] === config,
      'the Promise, receiver and request options are preserved');
    check(await result === response, 'the response identity is preserved');
    check((await response.json()).meters.harkTokens.dailyLimit === 8000000,
      'Hark can still consume the original response body');
    await settle();
    check(field('pool', '.value') === '0 / 40,000,000', 'total pool and zero usage are displayed');
    const dateFormat = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hour12: false, timeZoneName: 'short',
    });
    check(field('daily', '.reset') === '刷新：' + dateFormat.format(new Date('2026-12-12T07:50:12Z')),
      'daily reset uses local time and shows its time zone');
    check(field('pool', '.reset') === '刷新：' + dateFormat.format(new Date('2027-01-11T07:45:16Z')),
      'pool reset keeps its full date and time');

    const rect = panel().getBoundingClientRect();
    check(getComputedStyle(panel()).position === 'fixed'
      && Math.abs(rect.right - (innerWidth - 16)) < 1 && Math.abs(rect.bottom - (innerHeight - 16)) < 1,
    'one compact panel floats at the bottom right');
    check(Math.abs(rect.width - Math.min(320, innerWidth - 32)) < 1
      && rect.height > 130 && rect.height <= innerHeight - 32 && rect.left >= 16,
    'panel remains readable and within desktop or narrow viewport');
    check(panel().shadowRoot.querySelector('.panel').getBoundingClientRect().width === rect.width
      && getComputedStyle(panel().shadowRoot.querySelector('.panel')).paddingTop === '12px',
    'constructed styles keep the layout intact with style-src self');

    await receive('/api/billing/summary?refresh=1', summary({ dailyUsed: 123456, poolUsed: 234567 }));
    check(usage() === '123,456 / 8,000,000' && field('pool', '.value') === '234,567 / 40,000,000',
      'subsequent responses update both meters');
    await receive(new URL('https://hark.com/api/billing/summary'), summary({ dailyUsed: 7 }));
    check(usage() === '7 / 8,000,000', 'URL object requests are observed');
    await receive(new Request('https://hark.com/api/billing/summary'), summary({ dailyUsed: 8 }));
    check(usage() === '8 / 8,000,000', 'Request object requests are observed');

    for (const url of ['/api/billing/options', 'https://other.example/api/billing/summary']) {
      let cloned = false;
      next = Promise.resolve({ ok: true, clone: () => { cloned = true; throw new Error('unrelated'); } });
      await page.fetch(url); await settle();
      check(!cloned && usage() === '8 / 8,000,000', 'unrelated endpoints or origins are not read');
    }
    await receive('/api/billing/summary', summary({ dailyUsed: 999 }), 500);
    await receive('/api/billing/summary', { meters: { harkTokens: 'invalid' } });
    check(usage() === '8 / 8,000,000', 'failed HTTP responses and invalid data keep the last valid display');
    const invalidJson = new Response('not json');
    next = Promise.resolve(invalidJson);
    await page.fetch('/api/billing/summary'); await settle();
    check(await invalidJson.text() === 'not json' && usage() === '8 / 8,000,000',
      'a parse failure does not consume or modify the original body');
    const failure = new TypeError('network unavailable');
    next = Promise.reject(failure);
    let caught;
    try { await page.fetch('/api/billing/summary'); } catch (error) { caught = error; }
    check(caught === failure, 'the original network error is preserved');
    await settle();
    check(panel().shadowRoot.querySelector('.updated').textContent.includes('读取失败')
      && !panel().shadowRoot.querySelector('button').disabled, 'a failure shows a visible retry prompt');

    let finishOlder;
    next = new Promise(resolve => { finishOlder = resolve; });
    const older = page.fetch('/api/billing/summary?older');
    await receive('/api/billing/summary?newer', summary({ dailyUsed: 200 }));
    finishOlder(new Response(JSON.stringify(summary({ dailyUsed: 100 }))));
    await older; await settle();
    check(usage() === '200 / 8,000,000', 'a late older response cannot overwrite newer data');
    const watcher = page.fetch;
    install();
    check(page.fetch === watcher && document.querySelectorAll('#hark-token-summary').length === 1,
      'repeated script execution adds neither duplicate hooks nor panels');
    let finishNative;
    next = new Promise(resolve => { finishNative = resolve; });
    const beforeRace = nativeRequests.length;
    panel().shadowRoot.querySelector('button').click();
    await until(() => nativeRequests.length > beforeRace);
    await receive('/api/billing/summary?newest', summary({ dailyUsed: 300 }));
    finishNative(new Response('older failure', { status: 500 }));
    await until(() => !panel().shadowRoot.querySelector('button').disabled);
    check(usage() === '300 / 8,000,000' && panel().shadowRoot.querySelector('.updated').textContent.includes('更新于'),
      'an older native query failure cannot replace the status or data of a newer website response');
    check(panel().shadowRoot.querySelector('.updated').textContent.includes('页面或其他脚本'),
      'a page request during a pending native query keeps its correct source label');
    await receive('/api/billing/summary', summary({ dailyLimit: null, dailyResetsAt: null, poolResetsAt: 'invalid' }));
    check(usage() === '0 / —' && field('daily', '.reset') === '刷新：—' && field('pool', '.reset') === '刷新：—',
      'missing limits or invalid reset dates are shown without invented values');
    await receive('/api/billing/summary', summary(), 401);
    check(usage() === '— / —' && field('pool', '.value') === '— / —', 'losing authentication clears previous account quotas');
    const beforeRefresh = calls.length;
    const beforeNative = nativeCalls.length;
    nativeError = new Error('Native API unavailable');
    panel().shadowRoot.querySelector('button').click();
    await until(() => !panel().shadowRoot.querySelector('button').disabled);
    check(calls.length === beforeRefresh && nativeCalls.length === beforeNative + 1,
      'a native API failure never falls back to a separately constructed HTTP request');
    nativeError = undefined;
    next = Promise.resolve(new Response(JSON.stringify(summary({ dailyUsed: 123456, poolUsed: 234567 }))));
    panel().shadowRoot.querySelector('button').click();
    await next; await until(() => usage() === '123,456 / 8,000,000');
    check(calls.length === beforeRefresh + 1 && usage() === '123,456 / 8,000,000', 'manual refresh replaces failed data with exact latest values');
    check(panel().shadowRoot.querySelector('.updated').textContent.includes('手动刷新')
      && logs.some(line => line.includes('[手动刷新] summary 请求')), 'manual queries are labelled in the panel and console');
    check(nativeCalls.length === beforeNative + 2 && nativeCalls.at(-1).args.length === 0
      && calls.at(-1).args[1] === nativeRequests.at(-1), 'manual refresh also uses the native query and its original request options');
    check(nativeCalls.at(-1).receiver === api.billing.summary
      && calls.at(-1).args[1].credentials === 'include' && calls.at(-1).args[1].headers instanceof Headers
      && calls.at(-1).args[1].signal === nativeRequests.at(-1).signal && !('cache' in calls.at(-1).args[1]),
      'manual refresh preserves native headers, login credentials, timeout and cache policy');
    window.dispatchEvent(new Event('popstate'));
    check(calls.length === beforeRefresh + 1, 'route events do not repeatedly bootstrap the quota request');
    await receive('/api/billing/summary', summary({ dailyUsed: 123456, poolUsed: 234567 }));
    document.getElementById('result').textContent = 'PASS ' + checks.length + '\n' + checks.join('\n');
  } catch (error) {
    if (!document.body) await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    document.getElementById('result').textContent = 'FAIL ' + error.stack + '\n' + checks.join('\n');
  }
}

for (const [size, bootstrap, unavailable = false] of [['1440,1000', false], ['600,650', true], ['1440,1000', true, true]]) {
  test(`native billing API and floating panel at ${size}${unavailable ? ', unknown frontend' : ''}`, { skip: !fs.existsSync(browser) }, () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-token-summary-'));
    const html = path.join(directory, 'fixture.html');
    fs.writeFileSync(path.join(directory, 'fixture.css'),
      'body{margin:0;background:#f4f6f9;color:#17212b;font:16px Segoe UI,sans-serif}'
      + 'main{max-width:720px;margin:90px auto;padding:24px}p{color:#66727d}', 'utf8');
    fs.writeFileSync(html, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
      + '<meta http-equiv="Content-Security-Policy" content="style-src \'self\'">'
      + '<link rel="stylesheet" href="fixture.css"><script>('
      + browserChecks.toString() + ')(' + JSON.stringify(source).replace(/</g, '\\u003c') + ',' + size.split(',')[0] + ',' + bootstrap + ',' + unavailable
      + ');</script></head><body><main><h1>Hark 额度预览</h1>'
      + '<p>本地示例数据 · 面板随响应更新</p></main><pre id="result" hidden>RUNNING</pre></body></html>', 'utf8');
    const result = spawnSync(browser, [
      '--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
      '--force-device-scale-factor=1', '--window-size=' + size, '--user-data-dir=' + path.join(directory, 'profile'),
      '--virtual-time-budget=10000', '--screenshot=' + path.join(directory, 'preview.png'), '--dump-dom', pathToFileURL(html).href,
    ], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    fs.writeFileSync(path.join(directory, 'browser.log'), result.stderr ?? '', 'utf8');
    fs.writeFileSync(path.join(directory, 'dom.html'), result.stdout ?? '', 'utf8');
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    const report = (result.stdout ?? '').match(/<pre id="result"[^>]*>([\s\S]*?)<\/pre>/)?.[1];
    assert.match(report ?? 'No report', /^PASS /);
    console.log(`${report.split('\n')[0]}; preview: ${path.join(directory, 'preview.png')}`);
  });
}
