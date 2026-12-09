// ==UserScript==
// @name         Hark 自动设置密码
// @namespace    https://auth.hark.com/
// @version      1.0.2
// @description  在邮箱验证后的设置密码页面，自动填入指定密码并提交。
// @match        https://auth.hark.com/api/auth/magic-link/verify*
// @match        https://hark.com/set-password*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  // 在下面两侧引号之间填写你的密码，至少 8 个字符。
  // 例如：const PASSWORD = 'YourPassword123';
  const PASSWORD = '';
  const SUBMIT_DELAY_MS = 500;

  let notice;
  let noticeTimer;

  function showStatus(message, error = false) {
    if (!notice) {
      notice = document.createElement('div');
      notice.setAttribute('role', 'status');
      notice.style.cssText = 'position:fixed;bottom:12px;left:12px;right:12px;'
        + 'z-index:2147483647;padding:10px 12px;border-radius:8px;'
        + 'color:#fff;font:13px/1.5 sans-serif;overflow-wrap:anywhere;'
        + 'box-shadow:0 2px 12px #0005;pointer-events:none;';
    }
    if (!notice.isConnected) (document.body || document.documentElement).append(notice);
    notice.textContent = message;
    notice.style.background = error ? '#873b28' : '#202124';
    notice.style.display = 'block';
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.style.display = 'none'; }, 8000);
  }

  if (typeof PASSWORD !== 'string' || PASSWORD.length < 8) {
    showStatus('请编辑脚本顶部的 PASSWORD，填写至少 8 个字符的密码，然后刷新页面。', true);
    return;
  }

  const nativeValueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  ).set;
  let state = 'waiting';
  let timer;

  function getFields() {
    const form = document.querySelector('form[data-testid="set-password"]');
    const input = form?.querySelector('input[data-testid="new-password"]');
    const button = form?.querySelector('button[data-testid="new-password-submit"]');
    return form && input && button ? { form, input, button } : null;
  }

  function writePassword(input) {
    // 用原生 setter 配合事件，让 React 等框架保存输入后的密码状态。
    nativeValueSetter.call(input, PASSWORD);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function fillAndSubmit(fields) {
    state = 'working';
    let lastInput = fields.input;
    try {
      writePassword(lastInput);
      let filledAt = performance.now();
      let ready;
      // 填写后至少等待 500 毫秒，并等待网页校验，最长约 3 秒。
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const current = getFields();
        if (!current) continue;

        // 页面重新创建输入框时，继续在新的控件上填写。
        if (current.input !== lastInput) {
          if (current.input.matches(':disabled') || current.input.readOnly) continue;
          lastInput = current.input;
          if (lastInput.value !== PASSWORD) {
            writePassword(lastInput);
            filledAt = performance.now();
            continue;
          }
        }
        if (current.input.value !== PASSWORD) {
          throw new Error('输入框内容发生了变化，请检查后手动提交。');
        }
        if (!current.input.checkValidity()) {
          throw new Error('密码未通过网页校验，请检查页面显示的密码要求。');
        }
        if (performance.now() - filledAt >= SUBMIT_DELAY_MS
          && !current.input.matches(':disabled') && !current.input.readOnly
          && !current.button.matches(':disabled')
          && current.button.getAttribute('aria-disabled') !== 'true'
          && current.input.getAttribute('aria-invalid') !== 'true') {
          ready = current;
          break;
        }
      }
      if (!ready) throw new Error('提交按钮尚未就绪，请检查网页后手动提交。');

      // 每次加载只自动点击一次，服务器返回错误后由用户检查并重试。
      state = 'submitted';
      observer.disconnect();
      clearTimeout(timer);
      showStatus('已填入密码，正在提交设置。');
      ready.button.click();
    } catch (error) {
      state = 'stopped';
      observer.disconnect();
      clearTimeout(timer);
      // 提示中只显示固定说明，不显示密码或网页抛出的错误内容。
      showStatus(error instanceof Error && error.message.startsWith('输入框内容')
        ? '输入框内容发生了变化，请检查后手动提交。'
        : '自动设置已暂停，请检查网页上的密码要求或按钮状态后手动重试。', true);
    }
  }

  function scan() {
    if (state !== 'waiting') return;
    const fields = getFields();
    if (!fields || fields.input.matches(':disabled') || fields.input.readOnly) return;
    void fillAndSubmit(fields);
  }

  function scheduleScan() {
    if (state !== 'waiting' || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      scan();
    }, 100);
  }

  // 表单可以在邮箱验证请求完成后才出现。
  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled', 'readonly', 'aria-disabled'],
  });
  scheduleScan();
})();
