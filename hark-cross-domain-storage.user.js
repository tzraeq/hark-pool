// ==UserScript==
// @name         Hark 跨域记录存储
// @namespace    https://hark.com/
// @version      1.5.0
// @description  Hark 加载1秒后自动填入并提交 mail 最后勾选的邮箱，生日确认后复制保存记录，在邮件账号页实时显示。
// @match        https://hark.com/framed-sign-in*
// @match        https://mail.agent.xubi.org/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_setClipboard
// ==/UserScript==

(() => {
  'use strict';

  // 两个域名都运行本脚本，因此访问的是本脚本自己的同一份 GM 存储。
  const HISTORY_KEY = 'hark.birthdays.copy-history.v1';
  const SELECTED_EMAIL_KEY = 'hark.mail.selected-email.v1';

  if (location.hostname === 'hark.com') {
    initPageCollector();
    initEmailAutofill();
    return;
  }

  if (window.top !== window.self) return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initHistoryPanel, { once: true });
  } else {
    initHistoryPanel();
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
