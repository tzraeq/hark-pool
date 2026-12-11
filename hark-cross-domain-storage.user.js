// ==UserScript==
// @name         Hark OMM -> 注册
// @namespace    https://hark.com/
// @version      1.7.8
// @description  跨域同步邮箱和生日记录，可配置首次问名回复延迟，在 Hark 右下角实时显示 Token 额度。
// @match        https://hark.com/*
// @match        https://mail.agent.xubi.org/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_setClipboard
// @grant        GM_getResourceText
// @grant        unsafeWindow
// @resource     harkMaleFirstNames https://cdn.jsdelivr.net/npm/@stdlib/datasets-male-first-names-en@0.2.3/data/names.json
// @resource     harkFemaleFirstNames https://cdn.jsdelivr.net/npm/@stdlib/datasets-female-first-names-en@0.2.3/data/names.json
// @sandbox      raw
// @inject-into  page
// ==/UserScript==

(() => {
  'use strict';

  const FIRST_NAME_REPLY_DELAY_SECONDS = 8; // 自动回复姓名前等待的秒数，可手动修改。

  // 两个域名都运行本脚本，因此访问的是本脚本自己的同一份 GM 存储。
  const HISTORY_KEY = 'hark.birthdays.copy-history.v1';
  const SELECTED_EMAIL_KEY = 'hark.mail.selected-email.v1';

  if (location.hostname === 'hark.com') {
    if (location.pathname.startsWith('/framed-sign-in')) {
      initPageCollector();
      initEmailAutofill();
    } else if (window.top === window.self) {
      const loadModule = createPageModuleLoader();
      initTokenSummary(loadModule);
      initChatNameReply(loadModule);
    }
    return;
  }

  if (window.top !== window.self) return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initHistoryPanel, { once: true });
  } else {
    initHistoryPanel();
  }

  function createPageModuleLoader() {
    let main;

    function isUiAsset(url) {
      return (url.origin === location.origin || url.origin === 'https://assets.hark.com')
        && /^\/assets\/[^/]+\.js$/.test(url.pathname);
    }

    async function readMain() {
      const entry = await new Promise((resolve) => {
        const findEntry = (entries) => {
          for (const item of entries) {
            const url = new URL(item.name);
            if (!isUiAsset(url) || !/^\/assets\/main-[\w-]+\.js$/.test(url.pathname)) continue;
            resources.disconnect();
            resolve(url);
            return;
          }
        };
        const resources = new PerformanceObserver((list) => findEntry(list.getEntries()));
        resources.observe({ type: 'resource', buffered: true });
        findEntry(performance.getEntriesByType('resource'));
      });
      const response = await fetch(entry.href, {
        credentials: 'omit', cache: 'force-cache', redirect: 'error',
      });
      if (!response.ok) throw new Error('无法读取 Hark 主程序。');
      const source = await response.text();
      const bindings = new Map();
      for (const match of source.matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        for (const part of match[1].split(',')) {
          const [name, alias = name] = part.trim().split(/\s+as\s+/);
          bindings.set(alias, { file: match[2], name });
        }
      }
      return { entry, source, bindings };
    }

    return async (pattern) => {
      if (!main) main = readMain().catch((error) => { main = null; throw error; });
      const { entry, source, bindings } = await main;
      const binding = bindings.get(source.match(pattern)?.[1]);
      if (!binding) throw new Error('未识别此版本的网页接口。');
      const url = new URL(binding.file, entry);
      if (!isUiAsset(url)) throw new Error('网页模块地址不匹配。');
      const module = await import(url.href);
      return module[binding.name];
    };
  }

  function initTokenSummary(loadModule) {
    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    const timeFormat = new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hour12: false,
    });
    const log = (...args) => console.log('[Hark额度]', timeFormat.format(new Date()), ...args);
    log('v1.7.8 已加载，监听页面自发的 summary；仅手动刷新时主动查询。');
    if (page.__harkTokenSummaryWatcher) {
      log('检测到已有额度监听，复用原监听；请检查是否同时启用了多个版本。');
      return;
    }
    page.__harkTokenSummaryWatcher = true;
    const originalFetch = page.fetch;
    const onAppPage = () => /^\/(?:chat|settings|projects?)(?:\/|$)/.test(location.pathname);
    const numberFormat = new Intl.NumberFormat('en-US');
    const dateFormat = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short',
    });
    let requested = 0;
    let received = 0;
    let tokens;
    let updatedAt;
    let panel;
    let loading = false;
    let callingSource;
    let status = '等待页面查询额度，可手动刷新';

    function render() {
      try { renderPanel(); } catch (error) { console.warn('[Hark额度] 浮窗显示失败：', error.message); }
    }

    function renderPanel() {
      if (!document.body || !onAppPage()) return;
      if (!panel) {
        panel = document.createElement('aside');
        panel.id = 'hark-token-summary';
        panel.style.cssText = 'position:fixed!important;right:16px!important;bottom:16px!important;'
          + 'width:min(320px,calc(100vw - 32px))!important;max-height:calc(100vh - 32px)!important;'
          + 'overflow:auto!important;z-index:2147483646!important;';
        const shadow = panel.attachShadow({ mode: 'open' });
        const style = new CSSStyleSheet();
        style.replaceSync('*{box-sizing:border-box;}'
          + '.panel{padding:12px 14px;border:1px solid #d7dfe7;border-radius:12px;'
          + 'background:#fff;color:#17212b;box-shadow:0 8px 28px #17212b26;'
          + 'font:13px/1.6 "Microsoft YaHei UI","Segoe UI",sans-serif;user-select:text;}'
          + 'header{display:flex;align-items:center;justify-content:space-between;gap:12px;font-weight:650;}'
          + '.hint,.reset,.updated{font-size:11px;color:#66727d;font-weight:400;overflow-wrap:anywhere;}'
          + '.meter{padding:9px 0;border-bottom:1px solid #edf1f4;}'
          + '.row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;}'
          + '.value{font-weight:650;font-variant-numeric:tabular-nums;}'
          + '.updated{padding-top:6px;}'
          + 'button{border:1px solid #d7dfe7;border-radius:5px;background:#fff;color:#17212b;'
          + 'padding:2px 7px;font:inherit;font-size:11px;cursor:pointer;}'
          + 'button:disabled{opacity:.5;cursor:default;}');
        const group = document.createElement('section');
        group.className = 'panel';
        group.setAttribute('aria-label', 'Hark Token 额度');
        group.setAttribute('aria-live', 'polite');
        group.innerHTML = '<header>Hark Tokens<span class="hint">已用 / 上限</span></header>'
          + '<div class="meter" data-meter="daily"><div class="row">每日<span class="value"></span></div>'
          + '<div class="reset"></div></div>'
          + '<div class="meter" data-meter="pool"><div class="row">总池<span class="value"></span></div>'
          + '<div class="reset"></div></div><div class="updated"></div>';
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.textContent = '刷新';
        refresh.setAttribute('aria-label', '刷新额度');
        refresh.addEventListener('click', load);
        group.querySelector('header').append(refresh);
        shadow.adoptedStyleSheets = [style];
        shadow.append(group);
        document.body.append(panel);
      }
      const amount = (value) => Number.isFinite(value) && value >= 0 ? numberFormat.format(value) : '—';
      for (const prefix of ['daily', 'pool']) {
        const meter = panel.shadowRoot.querySelector(`[data-meter="${prefix}"]`);
        const reset = tokens?.[`${prefix}ResetsAt`];
        const date = typeof reset === 'string' ? new Date(reset) : null;
        meter.querySelector('.value').textContent = `${amount(tokens?.[`${prefix}Used`])} / ${amount(tokens?.[`${prefix}Limit`])}`;
        meter.querySelector('.reset').textContent = '刷新：'
          + (date && Number.isFinite(date.getTime()) ? dateFormat.format(date) : '—');
      }
      panel.shadowRoot.querySelector('.updated').textContent = status;
      panel.shadowRoot.querySelector('button').disabled = loading || requested > received;
    }

    page.fetch = function (...args) {
      const source = callingSource ?? '页面或其他脚本';
      const request = originalFetch.apply(this, args);
      let url;
      try { url = new URL(args[0]?.url ?? args[0], location.origin); } catch { return request; }
      if (url.origin !== location.origin || url.pathname !== '/api/billing/summary') return request;
      const version = ++requested;
      log(`[${source}] summary 请求 #${version}`, url.href);
      if (!callingSource) log('外部请求发起栈：', new Error().stack);
      status = '正在读取额度…';
      render();
      // 只读响应副本，原请求的 Promise、响应正文和错误仍交给 Hark 自己处理。
      request.then(async (response) => {
        if (!response.ok) {
          if (version >= received && (response.status === 401 || response.status === 403)) {
            tokens = undefined;
            updatedAt = undefined;
          }
          throw new Error(`HTTP ${response.status}`);
        }
        const value = (await response.clone().json())?.meters?.harkTokens;
        if (version < received) return;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('额度响应格式不匹配');
        received = version;
        tokens = value;
        updatedAt = new Date();
        status = `更新于 ${dateFormat.format(updatedAt)} · ${source}`;
        log(`[${source}] summary 响应 #${version}`, JSON.stringify(value));
        render();
      }).catch((error) => {
        if (version < received) return;
        received = version;
        status = '额度读取失败，请点击刷新重试';
        console.warn('[Hark额度]', timeFormat.format(new Date()), `[${source}]`, error.message);
        render();
      });
      return request;
    };

    async function load() {
      const source = '手动刷新';
      if (loading || requested > received) {
        log(`[${source}] 已有 summary 请求进行中，复用其响应。`);
        return;
      }
      log(`[${source}] 准备查询 summary。`);
      loading = true;
      status = '正在读取额度…';
      render();
      const version = requested;
      try {
        const api = await loadModule(/([$\w]+)\.billing\./);
        if (typeof api?.billing?.summary?.query !== 'function') throw new Error('Hark 额度接口已变化。');
        if (!onAppPage()) { log(`[${source}] 已离开应用页面，取消查询。`); return; }
        if (requested !== version) {
          log(`[${source}] 已有新的 summary 请求，复用其响应。`);
          return;
        }
        // 调用网页自身的查询函数，URL、请求头、凭据和超时均由 Hark 生成。
        log(`[${source}] 调用网页原生 billing.summary.query()。`);
        let querying;
        callingSource = source;
        try { querying = api.billing.summary.query(); }
        finally { callingSource = undefined; }
        await querying;
      } catch (error) {
        // 已发出的请求由上面的响应监听按顺序处理，避免旧错误覆盖新结果。
        if (requested === version) {
          status = '额度读取失败，请点击刷新重试';
          console.warn('[Hark额度]', timeFormat.format(new Date()), `[${source}]`, error.message);
        }
      } finally {
        loading = false;
        render();
      }
    }

    function start() {
      if (!document.body || !onAppPage()) return;
      render();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
    window.navigation?.addEventListener('currententrychange', start);
    window.addEventListener('popstate', start);
  }

  function initChatNameReply(loadModule) {
    const REPLY_KEY = 'hark.onboarding.first-name.v1.';
    const timeFormat = new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hour12: false,
    });
    const log = (...args) => console.log('[Hark姓名]', timeFormat.format(new Date()), ...args);
    const onChat = () => /^\/chat\/?$/.test(location.pathname);
    let run;
    let firstNames;
    const attempted = new Set();

    function nameFromEmail(email) {
      // 与生日脚本的“复制名”相同：去掉尾部数字，优先匹配最长的英文名。
      const fullName = email.split('@')[0].replace(/\d+$/, '');
      if (!fullName) throw new Error('邮箱用户名中没有可用的姓名。');
      if (!firstNames) {
        const names = ['harkMaleFirstNames', 'harkFemaleFirstNames'].flatMap((resource) => {
          const data = JSON.parse(GM_getResourceText(resource));
          if (!Array.isArray(data) || data.length === 0
            || !data.every((name) => typeof name === 'string' && name.length > 0)) {
            throw new Error('姓名词库未能加载，请更新或重新安装脚本后重试。');
          }
          return data;
        });
        firstNames = [...new Set(names)].sort((a, b) => b.length - a.length)
          .map((name) => ({ name, lower: name.toLowerCase() }));
      }
      const lower = fullName.toLowerCase();
      return firstNames.find((item) => lower.startsWith(item.lower))?.name || fullName;
    }

    function nameQuestion(store) {
      const state = store.getState();
      if (!onChat() || !state.conversationId || state.initialSnapshotIds == null
        || state.pending?.length || !state.confirmed?.log) return null;
      const messages = state.confirmed.log.filter((row) => row.kind === 'message')
        .map((row) => state.confirmed.messages[row.id]);
      const [greeting, question] = messages;
      if (greeting?.role !== 'assistant' || greeting.onboarding?.step !== 'launchGreeting'
        || question?.role !== 'assistant' || question.onboarding?.awaitsReply !== true
        || typeof question.content !== 'string' || !question.content.trim() || !question.id
        || messages.some((row) => !row || row.role === 'user')
        || Object.values(state.projection?.messages ?? {}).some((row) => row?.role === 'user')
        || document.querySelector('textarea[data-testid="chat-input"]')?.value.trim()) return null;
      return { conversationId: state.conversationId, questionId: question.id };
    }

    async function reply(current, store, api, auth) {
      const target = nameQuestion(store);
      if (run !== current || current.busy || !target) return;
      const attemptKey = `${target.conversationId}.${target.questionId}`;
      if (attempted.has(attemptKey)) return;
      current.busy = true;
      try {
        log(`检测到第二条问名消息，开始等待 ${FIRST_NAME_REPLY_DELAY_SECONDS} 秒：`, target.questionId);
        // 首次问名后按顶部配置等待，让开场消息先显示完毕。
        await new Promise((resolve) => setTimeout(resolve, FIRST_NAME_REPLY_DELAY_SECONDS * 1000));
        if (run !== current) return;
        // 使用 Hark 的实际登录账号，避免 mail 勾选其他账号后串用姓名。
        const { data, error } = await auth.getSession();
        const user = data?.user;
        if (error || !user?.id || user.isAnonymous || !/^[^\s@]+@[^\s@]+$/.test(user.email ?? '')) {
          throw new Error('无法确认当前登录账号的邮箱。');
        }
        const key = REPLY_KEY + user.id + '.' + target.conversationId;
        if (GM_getValue(key, null)?.sent) return;
        const name = nameFromEmail(user.email);
        // 固定请求键让刷新、重连和多个标签页都指向同一次发送。
        const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',
          new TextEncoder().encode(key + '.' + target.questionId))).slice(0, 16);
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        const idempotencyKey = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
          + `-${hex.slice(16, 20)}-${hex.slice(20)}`;
        // 等待期间可能出现手动回复、切换页面或输入草稿，发送前再确认一次。
        const latest = nameQuestion(store);
        if (run !== current || latest?.conversationId !== target.conversationId
          || latest.questionId !== target.questionId || GM_getValue(key, null)?.sent) return;
        attempted.add(attemptKey);
        log('开始发送 FirstName：', name);
        await api.messages.sendMessage.mutate({
          conversationId: target.conversationId,
          expectedUserId: user.id,
          message: name,
          idempotencyKey,
        });
        GM_setValue(key, { sent: true, name });
        log('已回复 FirstName：', name);
      } catch (error) {
        attempted.add(attemptKey);
        log('自动回复未完成，刷新页面可重试：', error.message);
      } finally {
        current.busy = false;
      }
    }

    async function connect(current) {
      try {
        // 从本页主程序识别实际模块，不固定构建文件名；与额度浮窗共用解析结果。
        const patterns = [
          /([$\w]+)\s*\.\s*getState\s*\(\s*\)\s*\.\s*projection\s*\.\s*activeActivity\b/,
          /([$\w]+)\.messages\.sendMessage\.mutate\b/,
          /([$\w]+)\.getSession\(/,
        ];
        const [store, api, auth] = await Promise.all(patterns.map(loadModule));
        if (typeof store?.subscribe !== 'function' || typeof store.getState !== 'function'
          || typeof api?.messages?.sendMessage?.mutate !== 'function' || typeof auth?.getSession !== 'function') {
          throw new Error('Hark 聊天接口已变化。');
        }
        if (run !== current) return;
        const printed = new Map();
        current.check = (source = '状态更新') => {
          const state = store.getState();
          const rows = state.confirmed?.log?.filter((row) => row.kind === 'message') ?? [];
          for (const [index, row] of rows.entries()) {
            const message = state.confirmed.messages[row.id];
            if (!message) continue;
            const key = `${state.conversationId}.${row.id}`;
            const value = JSON.stringify(message);
            if (printed.get(key) === value) continue;
            printed.set(key, value);
            // 输出当时的完整 JSON，避免控制台展开对象时看到后来变化的内容。
            console.log('[Hark消息]', timeFormat.format(new Date()), source,
              `会话 ${state.conversationId} / 第 ${index + 1} 条`, value);
          }
          void reply(current, store, api, auth).catch((error) => log('无法读取会话消息：', error.message));
        };
        current.off = store.subscribe(() => current.check());
        log('已监听首次问名消息。');
        // 首次快照里的两条消息也检查，避免订阅建立之前已收到开场消息。
        current.check('初始读取');
      } catch (error) {
        if (run === current) log('无法监听首次问名消息：', error.message);
      }
    }

    function leave() {
      const current = run;
      run = null;
      current?.off?.();
    }

    function syncRoute() {
      if (!onChat()) { leave(); return; }
      if (!run) {
        run = { busy: false };
        void connect(run);
      }
      run?.check?.('路由检查');
    }

    window.navigation?.addEventListener('currententrychange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('pageshow', syncRoute);
    window.addEventListener('pagehide', leave);
    syncRoute();
  }

  function initPageCollector() {
    const ENTRY_SELECTOR = 'input[data-testid="entry-input"]';
    const FORM_SELECTOR = 'form[data-testid="confirm-age"]';
    const CONTINUE_SELECTOR = 'button[data-testid="confirm-age-continue"]';
    const CONFIRMATION_SELECTOR = '[data-testid="confirmation-sent"]';
    let activeEmail = '';
    let pending;

    function readEmail() {
      const input = document.querySelector(ENTRY_SELECTOR);
      if (!input) return;
      const value = input.value.trim();
      const email = /^[^\s@]+@[^\s@]+$/.test(value) ? value : '';
      if (activeEmail !== email) pending = null;
      activeEmail = email;
    }

    function cacheSubmission(form) {
      pending = null;
      if (!activeEmail || !form) return;
      const button = form.querySelector(CONTINUE_SELECTOR);
      if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
      const fields = ['year', 'month', 'day'].map(
        (key) => form.querySelector(`select[data-testid="confirm-age-${key}"]`),
      );
      if (fields.some((field) => !field || field.disabled || !/^\d+$/.test(field.value))) return;
      const [year, month, day] = fields.map((field) => Number(field.value));
      const date = new Date(0);
      date.setFullYear(year, month - 1, day);
      date.setHours(0, 0, 0, 0);
      if (year < 1 || year > 9999 || date.getFullYear() !== year
        || date.getMonth() !== month - 1 || date.getDate() !== day || date > new Date()) return;
      if (!form.checkValidity()) return;
      const birthday = String(year).padStart(4, '0')
        + String(month).padStart(2, '0') + String(day).padStart(2, '0');
      // 表单可能在点击后立即消失，此处只暂存，确认进入下一步后才写入。
      pending = { email: activeEmail, text: `${activeEmail}----${birthday}` };
    }

    function isVisible(element) {
      return element && element.getClientRects().length > 0
        && getComputedStyle(element).visibility !== 'hidden';
    }

    function finishSubmission() {
      readEmail();
      if (!pending) return;
      const confirmation = document.querySelector(CONFIRMATION_SELECTOR);
      const email = confirmation?.querySelector('strong')?.textContent.trim();
      if (!isVisible(confirmation) || !email
        || email.toLowerCase() !== pending.email.toLowerCase()
        || isVisible(document.querySelector(CONTINUE_SELECTOR))) return;
      const { text } = pending;
      pending = null;
      const history = GM_getValue(HISTORY_KEY, '');
      GM_setValue(HISTORY_KEY, history ? `${history}\n${text}` : text);
      GM_setClipboard(text, 'text');
    }

    function handlePageEvent(event) {
      // 捕获阶段先读邮箱，早于网站替换邮箱表单。
      readEmail();
      if (event.type === 'input' || event.type === 'change') {
        if (event.target.closest?.(FORM_SELECTOR)
          || event.target.matches?.(ENTRY_SELECTOR)) pending = null;
        return;
      }
      const button = event.type === 'click' ? event.target.closest?.(CONTINUE_SELECTOR) : null;
      const form = button?.closest(FORM_SELECTOR)
        || (event.type === 'submit' && event.target.matches?.(FORM_SELECTOR) ? event.target : null)
        || (event.type === 'keydown' && event.key === 'Enter'
          ? event.target.closest?.(FORM_SELECTOR) : null);
      if (!form) return;
      cacheSubmission(form);
      setTimeout(finishSubmission, 0);
    }

    for (const type of ['input', 'change', 'submit', 'click', 'keydown']) {
      document.addEventListener(type, handlePageEvent, true);
    }
    new MutationObserver(finishSubmission).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'style', 'class'],
    });
    readEmail();
  }

  function initEmailAutofill() {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initEmailAutofill, { once: true });
      return;
    }
    let email = GM_getValue(SELECTED_EMAIL_KEY, '');
    let filledInput;
    let filledEmail = '';
    let timer;
    const readyAt = Date.now() + 1000;
    const submittedForms = new WeakMap();
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;

    function fillEmail() {
      timer = undefined;
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) return;
      const input = document.querySelector('input[data-testid="entry-input"]');
      if (!input || input.disabled || input.readOnly) return;
      // 同一条选择只填一次，后续 DOM 更新不覆盖用户手动修改。
      if (input !== filledInput || email !== filledEmail) {
        filledInput = input;
        filledEmail = email;
        input.focus();
        // 即使框内已有相同邮箱，也让 React 收到一次实际的值变化。
        nativeValueSetter.call(input, '');
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
        nativeValueSetter.call(input, email);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: email }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        scheduleFill();
        return;
      }
      if (input.value !== email) return;
      const form = input.closest('form');
      const button = form?.querySelector('button[data-testid="entry-continue"]');
      if (!form || submittedForms.get(form) === email || !button || button.matches(':disabled')
        || button.getAttribute('aria-disabled') === 'true' || button.getClientRects().length === 0
        || getComputedStyle(button).visibility === 'hidden' || !form.checkValidity()) return;
      submittedForms.set(form, email);
      button.click();
    }

    function scheduleFill() {
      if (timer !== undefined) return;
      // 首次等待1秒；后续留出100毫秒，让页面处理输入并显示或启用 Continue。
      timer = setTimeout(fillEmail, Math.max(100, readyAt - Date.now()));
    }

    GM_addValueChangeListener(SELECTED_EMAIL_KEY, (_key, _oldValue, newValue) => {
      email = newValue;
      filledEmail = '';
      scheduleFill();
    });
    new MutationObserver(scheduleFill).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'readonly', 'aria-disabled', 'hidden', 'style', 'class'],
    });
    scheduleFill();
  }

  function initMailSelectionSync() {
    let timer;

    function syncSelectedEmail() {
      timer = undefined;
      if (location.hash !== '#accounts' || !document.querySelector('.account-table')) return;
      const checkbox = Array.from(document.querySelectorAll(
        '.account-table .account-row-select input[type="checkbox"]:checked',
      )).pop();
      const value = checkbox?.closest('.account-row')
        ?.querySelector('.account-identity strong')?.textContent.trim() || '';
      const email = /^[^\s@]+@[^\s@]+$/.test(value) ? value : '';
      if (GM_getValue(SELECTED_EMAIL_KEY, '') !== email) GM_setValue(SELECTED_EMAIL_KEY, email);
    }

    function scheduleSync() {
      if (timer !== undefined) return;
      // 等页面完成复选框和全选状态的更新后，再读取当前列表。
      timer = setTimeout(syncSelectedEmail, 0);
    }

    document.addEventListener('change', (event) => {
      if (event.target.matches?.('input[type="checkbox"]')) scheduleSync();
    }, true);
    window.addEventListener('hashchange', scheduleSync);
    window.addEventListener('focus', scheduleSync);
    new MutationObserver(scheduleSync).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['checked'],
    });
    syncSelectedEmail();
  }

  function initHistoryPanel() {
    if (document.querySelector('#hark-birthday-history[data-owner="cross-domain-storage"]')) return;
    const panel = document.createElement('div');
    panel.id = 'hark-birthday-history';
    panel.dataset.owner = 'cross-domain-storage';
    // 外层也约束尺寸，防止页面样式把浮动框压缩。
    panel.style.cssText = 'position:fixed!important;right:16px!important;bottom:16px!important;'
      + 'width:min(400px,calc(100% - 32px))!important;'
      + 'min-width:min(360px,calc(100% - 32px))!important;max-width:calc(100% - 32px)!important;'
      + 'height:75vh!important;min-height:min(360px,calc(100vh - 32px))!important;'
      + 'max-height:calc(100vh - 32px)!important;z-index:2147483646!important;';
    const shadow = panel.attachShadow({ mode: 'open' });
    // mail 的 CSP 禁止内联 <style>，使用构造样式表保留完整布局。
    const style = new CSSStyleSheet();
    style.replaceSync('*{box-sizing:border-box;}'
      + '.panel{height:100%;display:flex;flex-direction:column;overflow:hidden;'
      + 'border:1px solid var(--line,#ccd4db);border-radius:8px;'
      + 'background:var(--surface,#fff);color:var(--ink,#17212b);'
      + 'font:13px/1.5 "Microsoft YaHei UI","Segoe UI",sans-serif;'
      + 'box-shadow:0 8px 28px #17212b1f;}'
      + '.header{display:flex;flex-shrink:0;align-items:center;gap:10px;min-height:48px;padding:8px 12px;}'
      + '.title{font-weight:650;white-space:nowrap;}'
      + '.count{padding:1px 6px;border-radius:4px;background:#e2f0fb;'
      + 'color:var(--blue,#0866b3);font-size:11px;white-space:nowrap;}'
      + '.actions{display:flex;gap:6px;margin-left:auto;}'
      + 'button{display:inline-flex;align-items:center;justify-content:center;'
      + 'min-height:30px;padding:0 9px;border:1px solid var(--line,#ccd4db);'
      + 'border-radius:5px;background:var(--surface,#fff);color:var(--ink,#17212b);'
      + 'font:inherit;font-size:12px;white-space:nowrap;cursor:pointer;}'
      + 'button:hover:not(:disabled){background:#edf1f4;}'
      + '.copy{min-width:70px;background:var(--blue,#0866b3);border-color:var(--blue,#0866b3);color:#fff;}'
      + '.copy:hover:not(:disabled){background:#005a9e;border-color:#005a9e;}'
      + 'button:disabled{opacity:.45;cursor:default;}'
      + 'button:focus-visible,textarea:focus-visible{outline:2px solid #0866b366;outline-offset:2px;}'
      + '.notice{flex-shrink:0;margin:0 12px 10px;padding:8px 10px;'
      + 'border:1px solid #e8c864;border-radius:5px;background:#fff8df;color:#745000;line-height:1.6;}'
      + 'textarea{display:block;flex:1;width:calc(100% - 24px);'
      + 'min-height:0;'
      + 'margin:0 12px;padding:10px;border:1px solid var(--line,#ccd4db);'
      + 'border-radius:5px;resize:none;outline:none;background:#f8fafc;'
      + 'color:var(--ink,#17212b);font:13px/1.75 "Cascadia Code",Consolas,monospace;'
      + 'white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;}'
      + 'textarea::placeholder{color:var(--muted,#66727d);}'
      + '.footer{display:flex;flex-shrink:0;justify-content:space-between;gap:12px;padding:8px 12px;'
      + 'color:var(--muted,#66727d);font-size:11px;}');
    const group = document.createElement('section');
    group.className = 'panel';
    group.setAttribute('aria-label', '邮箱与生日记录');
    const header = document.createElement('div');
    header.className = 'header';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = '邮箱与生日';
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = '0 条';
    count.setAttribute('aria-live', 'polite');
    const notice = document.createElement('p');
    notice.id = 'hark-incognito-storage-notice';
    notice.className = 'notice';
    notice.setAttribute('role', 'note');
    notice.textContent = '必须在油猴设置中先将「配置模式」选为「高级」，再将「在隐身模式中保存数据」选为「永久」。';
    const textarea = document.createElement('textarea');
    textarea.id = 'history-records';
    textarea.readOnly = true;
    textarea.spellcheck = false;
    textarea.wrap = 'soft';
    textarea.placeholder = '暂无记录\n在 Hark 提交生日后，记录会自动显示在这里。';
    textarea.setAttribute('aria-label', '邮箱与生日复制记录');
    const actions = document.createElement('div');
    actions.className = 'actions';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'copy';
    copy.textContent = '复制全部';
    copy.disabled = true;
    let copyTimer;
    copy.addEventListener('click', () => {
      GM_setClipboard(textarea.value, 'text');
      copy.textContent = '已复制';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copy.textContent = '复制全部'; }, 1500);
    });
    const footer = document.createElement('div');
    footer.className = 'footer';
    const hint = document.createElement('span');
    hint.textContent = '只读 · 可选择复制';
    const shortcut = document.createElement('span');
    shortcut.textContent = 'Ctrl+A 全选';
    footer.append(hint, shortcut);
    actions.append(copy);
    header.append(title, count, actions);
    group.append(header, notice, textarea, footer);
    shadow.adoptedStyleSheets = [style];
    shadow.append(group);

    const updateHistory = (value) => {
      if (textarea.value === value) return;
      const { selectionStart, selectionEnd, scrollTop, scrollHeight, clientHeight } = textarea;
      const followLatest = scrollTop + clientHeight >= scrollHeight - 2;
      textarea.value = value;
      // 更新时保留正在选中的文字；原本在底部时才自动滚动到新记录。
      textarea.setSelectionRange(selectionStart, selectionEnd);
      textarea.scrollTop = followLatest ? textarea.scrollHeight : scrollTop;
      count.textContent = `${value ? value.split('\n').length : 0} 条`;
      copy.disabled = !value;
    };
    const syncPanel = () => {
      // 清理旧版或重复脚本插入的同名面板，只保留本实例。
      for (const duplicate of document.querySelectorAll('#hark-birthday-history')) {
        if (duplicate !== panel) duplicate.remove();
      }
      document.documentElement.removeAttribute('data-hark-history-open');
      if (!panel.isConnected) (document.body || document.documentElement).append(panel);
      panel.style.setProperty('display', location.hash === '#accounts' ? 'block' : 'none', 'important');
      updateHistory(GM_getValue(HISTORY_KEY, ''));
    };
    GM_addValueChangeListener(HISTORY_KEY, (_key, _oldValue, newValue) => {
      updateHistory(newValue);
    });
    window.addEventListener('hashchange', syncPanel);
    window.addEventListener('focus', syncPanel);
    new MutationObserver(syncPanel).observe(document.body || document.documentElement, { childList: true });
    syncPanel();
    initMailSelectionSync();
  }
})();
