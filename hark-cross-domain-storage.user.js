// ==UserScript==
// @name         Hark 跨域记录存储
// @namespace    https://hark.com/
// @version      1.6.1
// @description  跨域同步邮箱和生日记录，Hark 首次问名3秒后按生日脚本的规则自动回复 FirstName。
// @match        https://hark.com/*
// @match        https://mail.agent.xubi.org/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_setClipboard
// @grant        GM_getResourceText
// @resource     harkMaleFirstNames https://cdn.jsdelivr.net/npm/@stdlib/datasets-male-first-names-en@0.2.3/data/names.json
// @resource     harkFemaleFirstNames https://cdn.jsdelivr.net/npm/@stdlib/datasets-female-first-names-en@0.2.3/data/names.json
// @sandbox      raw
// @inject-into  page
// ==/UserScript==

(() => {
  'use strict';

  // 两个域名都运行本脚本，因此访问的是本脚本自己的同一份 GM 存储。
  const HISTORY_KEY = 'hark.birthdays.copy-history.v1';
  const SELECTED_EMAIL_KEY = 'hark.mail.selected-email.v1';

  if (location.hostname === 'hark.com') {
    if (location.pathname.startsWith('/framed-sign-in')) {
      initPageCollector();
      initEmailAutofill();
    } else if (window.top === window.self) {
      initChatNameReply();
    }
    return;
  }

  if (window.top !== window.self) return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initHistoryPanel, { once: true });
  } else {
    initHistoryPanel();
  }

  function initChatNameReply() {
    const REPLY_KEY = 'hark.onboarding.first-name.v1.';
    const log = (...args) => console.log('[Hark姓名]', ...args);
    const onChat = () => /^\/chat\/?$/.test(location.pathname);
    let entry;
    let resources;
    let run;
    let firstNames;
    const attempted = new Set();

    function isUiAsset(url) {
      return (url.origin === location.origin || url.origin === 'https://assets.hark.com')
        && /^\/assets\/[^/]+\.js$/.test(url.pathname);
    }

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
        // 首次问名后等待3秒，让开场消息先显示完毕。
        await new Promise((resolve) => setTimeout(resolve, 3000));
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
        // 沿用聊天事件脚本的方式，从本页主程序识别实际模块，不固定构建文件名。
        const response = await fetch(entry.href, {
          credentials: 'omit', cache: 'force-cache', redirect: 'error', signal: current.controller.signal,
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
        const patterns = [
          /([$\w]+)\s*\.\s*getState\s*\(\s*\)\s*\.\s*projection\s*\.\s*activeActivity\b/,
          /([$\w]+)\.messages\.sendMessage\.mutate\b/,
          /([$\w]+)\.getSession\(/,
        ];
        const [store, api, auth] = await Promise.all(patterns.map(async (pattern) => {
          const binding = bindings.get(source.match(pattern)?.[1]);
          if (!binding) throw new Error('未识别此版本的聊天接口。');
          const url = new URL(binding.file, entry);
          if (!isUiAsset(url)) throw new Error('聊天模块地址不匹配。');
          const module = await import(url.href);
          return module[binding.name];
        }));
        if (typeof store?.subscribe !== 'function' || typeof store.getState !== 'function'
          || typeof api?.messages?.sendMessage?.mutate !== 'function' || typeof auth?.getSession !== 'function') {
          throw new Error('Hark 聊天接口已变化。');
        }
        if (run !== current) return;
        current.check = () => {
          void reply(current, store, api, auth).catch((error) => log('无法读取会话消息：', error.message));
        };
        current.off = store.subscribe(current.check);
        log('已监听首次问名消息。');
        // 首次快照里的两条消息也检查，避免订阅建立之前已收到开场消息。
        current.check();
      } catch (error) {
        if (run === current) log('无法监听首次问名消息：', error.message);
      }
    }

    function leave() {
      const current = run;
      run = null;
      current?.controller.abort();
      current?.off?.();
    }

    function syncRoute() {
      if (!onChat()) { leave(); return; }
      if (!run && entry) {
        run = { controller: new AbortController(), busy: false };
        void connect(run);
      }
      run?.check?.();
    }

    function findEntry(entries) {
      for (const item of entries) {
        const url = new URL(item.name);
        if (!isUiAsset(url) || !/^\/assets\/main-[\w-]+\.js$/.test(url.pathname)) continue;
        entry = url;
        resources?.disconnect();
        syncRoute();
        return;
      }
    }

    function start() {
      if (!entry && !resources) {
        resources = new PerformanceObserver((list) => findEntry(list.getEntries()));
        resources.observe({ type: 'resource', buffered: true });
        findEntry(performance.getEntriesByType('resource'));
      }
      syncRoute();
    }

    window.navigation?.addEventListener('currententrychange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    window.addEventListener('pageshow', start);
    window.addEventListener('pagehide', () => {
      resources?.disconnect();
      resources = null;
      leave();
    });
    start();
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
      + 'textarea{display:block;flex:1;width:calc(100% - 24px);'
      + 'min-height:min(240px,calc(100vh - 128px));'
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
    group.append(header, textarea, footer);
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
