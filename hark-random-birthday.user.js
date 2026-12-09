// ==UserScript==
// @name         Hark 随机填写出生日期
// @namespace    https://hark.com/
// @version      2.4.1
// @description  自动填写并提交生日，记住邮箱记录，提供复制 email、复制全部和复制名的浮动按钮。
// @match        https://hark.com/framed-sign-in*
// @run-at       document-idle
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_getResourceText
// @resource     harkMaleFirstNames https://cdn.jsdelivr.net/npm/@stdlib/datasets-male-first-names-en@0.2.3/data/names.json
// @resource     harkFemaleFirstNames https://cdn.jsdelivr.net/npm/@stdlib/datasets-female-first-names-en@0.2.3/data/names.json
// ==/UserScript==

(() => {
  'use strict';

  // 按当天实际周岁生成，包含 25 岁和 40 岁。已保存的生日始终复用。
  const CONFIG = {
    minAge: 25,
    maxAge: 40,
    autoSubmit: true,
    submitDelayMs: 500,
  };

  const FORM_SELECTOR = 'form[data-testid="confirm-age"]';
  const ENTRY_SELECTOR = 'input[data-testid="entry-input"]';
  const CONTINUE_SELECTOR = 'button[data-testid="confirm-age-continue"]';
  const STORAGE_PREFIX = 'hark.birthdays.v2.';
  const SESSION_KEY = 'hark.birthdays.active-email.v2';
  const CANCELLED = Symbol('email-changed');
  const SELECTORS = {
    year: 'select[data-testid="confirm-age-year"]',
    month: 'select[data-testid="confirm-age-month"]',
    day: 'select[data-testid="confirm-age-day"]',
  };

  const nativeValueSetter = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype,
    'value',
  ).set;

  let activeEmail = readSessionEmail();
  let revision = 0;
  let filling = false;
  let timer;
  let notice;
  let noticeTimer;
  let copyTools;
  let firstNames;
  const handledForms = new WeakMap();
  const submittedFlows = new Set();

  function cleanEmail(value) {
    const email = String(value ?? '').trim();
    return /^[^\s@]+@[^\s@]+$/.test(email) ? email : '';
  }

  function emailKey(email) {
    return email.toLowerCase();
  }

  function readSessionEmail() {
    try {
      // 当前标签页记住刚提交的邮箱，避免多个标签页的邮箱相互串用。
      return cleanEmail(sessionStorage.getItem(SESSION_KEY));
    } catch {
      return '';
    }
  }

  function rememberEmail(value) {
    activeEmail = cleanEmail(value);
    revision += 1;
    try {
      if (activeEmail) sessionStorage.setItem(SESSION_KEY, activeEmail);
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // 部分浏览器限制 sessionStorage；当前页面仍可正常使用。
    }
    scheduleFill();
  }

  function showStatus(message, error = false) {
    if (!notice) {
      notice = document.createElement('div');
      notice.setAttribute('role', 'status');
      notice.style.cssText = 'position:fixed;bottom:12px;left:12px;right:12px;'
        + 'z-index:2147483647;padding:10px 12px;border-radius:8px;'
        + 'background:#202124;color:#fff;font:13px/1.5 sans-serif;'
        + 'overflow-wrap:anywhere;box-shadow:0 2px 12px #0005;pointer-events:none;';
    }
    if (!notice.isConnected) (document.body || document.documentElement).append(notice);
    notice.textContent = message;
    notice.style.background = error ? '#873b28' : '#202124';
    notice.style.display = 'block';
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.style.display = 'none'; }, 6500);
  }

  function getFields() {
    const form = document.querySelector(FORM_SELECTOR);
    if (!form) return null;
    const fields = Object.fromEntries(
      Object.entries(SELECTORS).map(([key, selector]) => [
        key,
        form.querySelector(selector),
      ]),
    );
    return Object.values(fields).every((field) => field && !field.disabled)
      ? { form, ...fields }
      : null;
  }

  function availableNumbers(select) {
    return Array.from(select.options)
      .filter((option) => !option.disabled && /^\d+$/.test(option.value))
      .map((option) => Number(option.value));
  }

  function pick(values) {
    if (values.length === 0) {
      throw new Error('没有符合条件的选项，请检查年龄范围或页面控件。');
    }
    return values[Math.floor(Math.random() * values.length)];
  }

  function daysInMonth(year, month) {
    const date = new Date(0);
    date.setFullYear(year, month, 0);
    return date.getDate();
  }

  function formatBirthday({ year, month, day }) {
    return String(year).padStart(4, '0')
      + String(month).padStart(2, '0') + String(day).padStart(2, '0');
  }

  function parseBirthday(value) {
    if (typeof value !== 'string' || !/^\d{8}$/.test(value)) return null;
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6));
    const day = Number(value.slice(6, 8));
    if (year < 1 || month < 1 || month > 12 || day < 1
      || day > daysInMonth(year, month)) return null;
    const today = new Date();
    const todayText = formatBirthday({
      year: today.getFullYear(), month: today.getMonth() + 1, day: today.getDate(),
    });
    return value <= todayText ? { year, month, day } : null;
  }

  function newBirthday(fields) {
    const today = new Date();
    const currentYear = today.getFullYear();
    const currentMonth = today.getMonth() + 1;
    const currentDay = today.getDate();
    const years = availableNumbers(fields.year).filter((value) => (
      value >= currentYear - CONFIG.maxAge - 1
      && value <= currentYear - CONFIG.minAge
    )).sort((a, b) => a - b);
    const months = availableNumbers(fields.month)
      .filter((value) => value >= 1 && value <= 12).sort((a, b) => a - b);
    const days = availableNumbers(fields.day)
      .filter((value) => value >= 1 && value <= 31).sort((a, b) => a - b);
    const candidates = [];

    // 从控件提供的有效日期中筛选，避免只减出生年份造成周岁差一岁。
    for (const year of years) {
      for (const month of months) {
        const maxDay = daysInMonth(year, month);
        for (const day of days) {
          if (day > maxDay) continue;
          const birthdayNotPassed = month > currentMonth
            || (month === currentMonth && day > currentDay);
          const age = currentYear - year - (birthdayNotPassed ? 1 : 0);
          if (age >= CONFIG.minAge && age <= CONFIG.maxAge) {
            candidates.push({ year, month, day });
          }
        }
      }
    }
    return pick(candidates);
  }

  function storageKey(email) {
    return STORAGE_PREFIX + encodeURIComponent(emailKey(email));
  }

  function loadBirthday(email) {
    const value = GM_getValue(storageKey(email), null);
    if (value === null) return null;
    const birthday = parseBirthday(value);
    if (!birthday) throw new Error('该邮箱的生日记录无效，请检查脚本存储。');
    return birthday;
  }

  function sameValues(fields, birthday) {
    return fields && Object.entries(birthday).every(
      ([key, value]) => fields[key].value === String(value),
    );
  }

  function copyBirthday(email, birthday) {
    const text = `${email}----${formatBirthday(birthday)}`;
    // 使用管理器的剪贴板 API 自动复制。
    GM_setClipboard(text, 'text');
    return text;
  }

  function emailForCopy() {
    // 邮箱输入框还在时，以框内当前内容为准；表单切换后使用已提交的邮箱。
    const input = document.querySelector(ENTRY_SELECTOR);
    return input ? cleanEmail(input.value) : activeEmail;
  }

  function copyEmailOnly() {
    try {
      const email = emailForCopy();
      if (!email) throw new Error('请先输入或提交有效邮箱。');
      GM_setClipboard(email, 'text');
      showStatus(`已复制 email：${email}`);
    } catch (error) {
      showStatus(`复制失败：${error.message}`, true);
    }
  }

  function copyAllInformation() {
    try {
      const email = emailForCopy();
      if (!email) throw new Error('请先输入或提交有效邮箱。');
      const birthday = loadBirthday(email);
      if (!birthday) throw new Error('该邮箱尚未生成生日，请先提交邮箱并打开生日表单。');
      showStatus(`已复制全部：${copyBirthday(email, birthday)}`);
    } catch (error) {
      showStatus(`复制失败：${error.message}`, true);
    }
  }

  function nameFromEmail(email) {
    const fullName = email.split('@')[0].replace(/\d+$/, '');
    if (!fullName) throw new Error('邮箱用户名中没有可复制的姓名。');
    if (!firstNames) {
      // @stdlib 姓名词库（Apache-2.0），由油猴通过 CDN 下载并缓存。
      // 点击时才解析；较长的名字优先，避免把 Annabelle 匹配成 Ann。
      try {
        const names = ['harkMaleFirstNames', 'harkFemaleFirstNames'].flatMap((resource) => {
          const data = JSON.parse(GM_getResourceText(resource));
          if (!Array.isArray(data) || data.length === 0
            || !data.every((name) => typeof name === 'string' && name.length > 0)) {
            throw new Error('无效的姓名词库');
          }
          return data;
        });
        firstNames = [...new Set(names)].sort((a, b) => b.length - a.length)
          .map((name) => ({ name, lower: name.toLowerCase() }));
      } catch {
        throw new Error('姓名词库未能加载，请更新或重新安装脚本后重试。');
      }
    }
    const lower = fullName.toLowerCase();
    return firstNames.find((item) => lower.startsWith(item.lower))?.name || fullName;
  }

  function copyFirstName() {
    try {
      const email = emailForCopy();
      if (!email) throw new Error('请先输入或提交有效邮箱。');
      const name = nameFromEmail(email);
      GM_setClipboard(name, 'text');
      showStatus(`已复制名：${name}`);
    } catch (error) {
      showStatus(`复制失败：${error.message}`, true);
    }
  }

  function ensureCopyTools() {
    if (!copyTools) {
      copyTools = document.createElement('div');
      copyTools.id = 'hark-birthday-copy-tools';
      copyTools.style.cssText = 'position:fixed;right:16px;bottom:84px;'
        + 'z-index:2147483646;display:block;pointer-events:none;';
      // 隔离网站样式，避免网页按钮样式影响工具按钮。
      const shadow = copyTools.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = '.tools{display:flex;flex-direction:column;gap:8px;}'
        + 'button{all:unset;box-sizing:border-box;min-width:110px;min-height:40px;'
        + 'padding:9px 14px;border:1px solid #ffffff30;border-radius:10px;'
        + 'display:flex;align-items:center;justify-content:center;'
        + 'background:#202124;color:#fff;font:600 13px/1.4 system-ui,sans-serif;'
        + 'box-shadow:0 2px 10px #0004;cursor:pointer;pointer-events:auto;'
        + 'white-space:nowrap;user-select:none;touch-action:manipulation;}'
        + 'button:hover{background:#34373c;}'
        + 'button:active{transform:translateY(1px);}'
        + 'button:focus-visible{outline:2px solid #8ab4f8;outline-offset:3px;}';
      const group = document.createElement('div');
      group.className = 'tools';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', '生日信息复制工具');
      for (const [label, title, handler] of [
        ['复制 email', '复制当前邮箱', copyEmailOnly],
        ['复制全部', '复制 email----yyyymmdd', copyAllInformation],
        ['复制名', '匹配并复制 FirstName，未匹配时复制去掉末尾数字的姓名', copyFirstName],
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.title = title;
        button.addEventListener('click', handler);
        group.append(button);
      }
      shadow.append(style, group);
    }
    // 网站替换表单或页面内容后，重新挂回原来的工具栏，保留按钮事件。
    if (!copyTools.isConnected) (document.body || document.documentElement).append(copyTools);
  }

  async function setField(key, value, assertCurrent) {
    let field;
    // 允许页面在更新年份、月份后短暂重建控件或调整选项。
    for (let attempt = 0; attempt < 20; attempt += 1) {
      assertCurrent();
      field = getFields()?.[key];
      if (field && Array.from(field.options).some(
        (item) => item.value === String(value) && !item.disabled,
      )) break;
      field = null;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!field) throw new Error(`控件暂不可用或不支持已保存的选项：${key}=${value}`);

    nativeValueSetter.call(field, String(value));
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));

    // 给页面时间处理事件，避免连续更新时只保存了最后一项。
    await new Promise((resolve) => setTimeout(resolve, 50));
    assertCurrent();
  }

  function buttonReady(button) {
    return button && !button.matches(':disabled')
      && button.getAttribute('aria-disabled') !== 'true';
  }

  async function submitBirthday(birthday, token, assertCurrent) {
    // 填写完成后等待 500 毫秒，再重新检查表单、邮箱和按钮状态。
    await new Promise((resolve) => setTimeout(resolve, CONFIG.submitDelayMs));
    // 等待页面校验完日期并启用 Continue；一次邮箱提交流程只自动点击一次。
    for (let attempt = 0; attempt < 30; attempt += 1) {
      assertCurrent();
      if (submittedFlows.has(token)) return false;
      const fields = getFields();
      if (fields) {
        if (!sameValues(fields, birthday)) {
          throw new Error('生日内容发生变化，请检查后手动点击 Continue。');
        }
        const button = fields.form.querySelector(CONTINUE_SELECTOR);
        if (buttonReady(button) && fields.form.checkValidity() && button.isConnected) {
          submittedFlows.add(token);
          button.click();
          return true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Continue 尚未就绪，请检查页面后手动点击。');
  }

  async function fillBirthday(force = false) {
    if (filling) return;
    let fields = getFields();
    if (!fields) return;

    const email = activeEmail;
    const currentRevision = revision;
    const token = `${currentRevision}:${emailKey(email)}`;
    const initialForm = fields.form;
    if (!force && handledForms.get(initialForm) === token) return;
    if (!email) {
      handledForms.set(initialForm, token);
      showStatus('请先在邮箱输入页提交邮箱，脚本才能记住对应的生日。', true);
      return;
    }

    const assertCurrent = () => {
      if (revision !== currentRevision || emailKey(activeEmail) !== emailKey(email)) {
        throw CANCELLED;
      }
    };

    filling = true;
    try {
      let birthday = loadBirthday(email);
      const reused = birthday !== null;
      if (!birthday) {
        birthday = newBirthday(fields);
        // 先保存再填表，即使中途刷新，下次仍然使用这次生成的生日。
        GM_setValue(storageKey(email), formatBirthday(birthday));
        if (GM_getValue(storageKey(email), null) !== formatBirthday(birthday)) {
          throw new Error('生日未能保存，请通过脚本菜单重试。');
        }
      }

      // 顺序更新，确保年份和月份决定的日期选项已准备好。
      for (const key of ['year', 'month', 'day']) {
        await setField(key, birthday[key], assertCurrent);
      }

      fields = getFields();
      if (!sameValues(fields, birthday)) {
        throw new Error('页面未保留填写结果，可通过脚本菜单重试。');
      }
      assertCurrent();
      handledForms.set(initialForm, token);
      handledForms.set(fields.form, token);
      let text;
      try {
        text = copyBirthday(email, birthday);
        showStatus(`${reused ? '已复用生日' : '已记住生日'}并复制：${text}`);
      } catch (error) {
        showStatus(`生日已填入并保存；复制失败，请用脚本菜单重试：${error.message}`, true);
        return;
      }
      if (CONFIG.autoSubmit) {
        try {
          if (await submitBirthday(birthday, token, assertCurrent)) {
            showStatus(`已复制并点击 Continue：${text}`);
          }
        } catch (error) {
          if (error === CANCELLED) throw error;
          showStatus(`生日已保存并复制；自动提交未完成：${error.message}`, true);
        }
      }
    } catch (error) {
      if (error !== CANCELLED) {
        handledForms.set(initialForm, token);
        const currentForm = getFields()?.form;
        if (currentForm) handledForms.set(currentForm, token);
        showStatus(`填写失败：${error.message} 可通过脚本菜单重试。`, true);
        console.warn('[Hark 随机生日]', error);
      }
    } finally {
      filling = false;
      scheduleFill();
    }
  }

  function scheduleFill() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      ensureCopyTools();
      void fillBirthday();
    }, 100);
  }

  // 在事件捕获阶段读取邮箱，早于网站把邮箱表单替换成生日表单。
  document.addEventListener('submit', (event) => {
    const input = event.target.querySelector?.(ENTRY_SELECTOR);
    if (input) rememberEmail(input.value);
    else if (event.target.matches?.(FORM_SELECTOR) && activeEmail) {
      submittedFlows.add(`${revision}:${emailKey(activeEmail)}`);
    }
  }, true);

  // 兼容网站用 click 直接切换表单而不触发原生 submit 的实现。
  document.addEventListener('click', (event) => {
    const continueButton = event.target.closest?.(CONTINUE_SELECTOR);
    if (buttonReady(continueButton) && activeEmail) {
      submittedFlows.add(`${revision}:${emailKey(activeEmail)}`);
      return;
    }
    const button = event.target.closest?.('[data-testid="entry-continue"]');
    if (!button || button.disabled) return;
    const input = button.closest('form')?.querySelector(ENTRY_SELECTOR);
    if (input) rememberEmail(input.value);
  }, true);

  // 兼容在输入框按 Enter 后由页面直接切换表单的实现。
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target.matches?.(ENTRY_SELECTOR)) {
      rememberEmail(event.target.value);
    }
  }, true);

  // 只监听这个登录页面，处理邮箱表单被替换、控件动态加载和暂时禁用。
  new MutationObserver(scheduleFill).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('重新填入并复制（复用已保存生日）', () => {
      void fillBirthday(true);
    });
    GM_registerMenuCommand('复制当前邮箱与已记住的生日', copyAllInformation);
  }

  scheduleFill();
})();
