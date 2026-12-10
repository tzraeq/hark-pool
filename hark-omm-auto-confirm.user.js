// ==UserScript==
// @name         Hark OMM 自动打开确认邮件
// @namespace    https://hark.com/
// @version      1.1.1
// @description  确认提示出现后，主动同步 OMM 收件箱并在新标签页打开 Hark 验证链接。
// @match        https://hark.com/framed-sign-in*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      mail.agent.xubi.org
// ==/UserScript==

(() => {
  'use strict';

  // 在 Tampermonkey 中填入 API Token（不含 Bearer 前缀）。
  // Token 需要 mail:read、otp:read 权限，并可访问目标邮箱。
  // 如更换服务域名，同时修改上面的 @connect。
  const OMM_BASE_URL = '';
  const OMM_API_TOKEN = '';

  const CONFIG = {
    pollIntervalMs: 10000,       // 每 10 秒查询一次。
    syncWaitSeconds: 5,         // 每轮从请求同步开始至少等满 5 秒再查信（范围 1～30）。
    timeoutMs: 180000,          // 最长等待 3 分钟。
    requestTimeoutMs: 15000,
    limit: 20,
    clockSkewMs: 5000,         // 兼容收信时间按秒记录及少量时钟误差。
    sender: 'noreply@hark.com',
  };
  const CONFIRMATION = '[data-testid="confirmation-sent"]';
  const SESSION_KEY = 'hark.omm.confirmation-flow.v1';
  const OPENED_KEY = 'hark.omm.opened-links.v1';
  const STOPPED = Symbol('stopped');
  const completed = new Set();
  let flow = readFlow();
  let job;
  let paused = false;
  let scanTimer;
  let panel;
  let statusText;
  let stopButton;

  function readFlow() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY));
      return saved && typeof saved.id === 'string' && Number.isFinite(saved.startedAt)
        ? saved : null;
    } catch {
      return null;
    }
  }

  function saveFlow() {
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(flow)); } catch { /* 可仅在内存中运行。 */ }
  }

  function newFlow(email = '', startedAt = Date.now()) {
    flow = { id: crypto.randomUUID(), startedAt, email };
    saveFlow();
  }

  function confirmationEmail() {
    const email = document.querySelector(`${CONFIRMATION} strong`)?.textContent.trim();
    return email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : '';
  }

  function ensurePanel() {
    if (!panel) {
      panel = document.createElement('aside');
      panel.id = 'hark-omm-confirmation-tools';
      panel.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483646;'
        + 'width:min(300px,calc(100vw - 32px));';
      const shadow = panel.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = '.box{padding:12px;border-radius:10px;background:#202124;'
        + 'color:#fff;box-shadow:0 2px 12px #0005;font:13px/1.5 system-ui,sans-serif;}'
        + '.title{font-weight:600;margin-bottom:6px;}'
        + '.status{overflow-wrap:anywhere;}'
        + 'button{margin-top:10px;padding:6px 12px;border:1px solid #ffffff50;'
        + 'border-radius:6px;background:#34373c;color:#fff;cursor:pointer;font:inherit;}'
        + 'button:focus-visible{outline:2px solid #8ab4f8;outline-offset:2px;}'
        + 'button[hidden]{display:none;}';
      const box = document.createElement('div');
      box.className = 'box';
      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = 'OMM 确认邮件';
      statusText = document.createElement('div');
      statusText.className = 'status';
      statusText.setAttribute('role', 'status');
      stopButton = document.createElement('button');
      stopButton.type = 'button';
      stopButton.addEventListener('click', () => {
        if (paused) resume();
        else {
          paused = true;
          cancelJob();
          showStatus('已停止查信，点击“继续查信”可恢复。');
        }
      });
      box.append(title, statusText, stopButton);
      shadow.append(style, box);
    }
    if (!panel.isConnected) (document.body || document.documentElement).append(panel);
  }

  function showStatus(message, running = false) {
    ensurePanel();
    statusText.textContent = message;
    stopButton.hidden = !running && !paused;
    stopButton.textContent = paused ? '继续查信' : '停止查信';
  }

  function cancelJob() {
    if (!job) return;
    job.stopped = true;
    for (const request of job.requests) request.abort();
    job.requests.clear();
    job.wake?.();
    job = null;
  }

  function assertRunning(current) {
    if (current.stopped || job !== current || paused
      || confirmationEmail().toLowerCase() !== current.email.toLowerCase()) throw STOPPED;
  }

  function requestJSON(path, current, requestTimeoutMs = CONFIG.requestTimeoutMs) {
    assertRunning(current);
    const url = new URL(path, new URL('/api/v1/', OMM_BASE_URL.trim()));
    return new Promise((resolve, reject) => {
      let request;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        current.requests.delete(request);
        if (error) reject(error);
        else resolve(value);
      };
      request = GM_xmlhttpRequest({
        method: 'GET',
        url: url.href,
        anonymous: true,
        headers: { accept: 'application/json', Authorization: `Bearer ${OMM_API_TOKEN.trim()}` },
        timeout: Math.max(1, Math.min(requestTimeoutMs, current.deadline - Date.now())),
        onload(response) {
          if (response.status < 200 || response.status >= 300) {
            const error = new Error(`OMM 返回 HTTP ${response.status}`);
            error.status = response.status;
            error.fatal = [400, 401, 403].includes(response.status);
            const retryAfter = response.responseHeaders?.match(/^Retry-After:\s*(.+)$/mi)?.[1]?.trim();
            if (retryAfter) {
              const seconds = Number(retryAfter);
              error.retryAfterMs = Number.isFinite(seconds)
                ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
            }
            finish(error);
            return;
          }
          try { finish(null, JSON.parse(response.responseText)); }
          catch { finish(new Error('OMM 响应不是有效的 JSON')); }
        },
        onerror: () => finish(new Error('无法连接 OMM 服务')),
        ontimeout: () => finish(new Error('OMM 请求超时')),
        onabort: () => finish(STOPPED),
      });
      if (!settled) current.requests.add(request);
    });
  }

  function collection(payload) {
    let value = payload;
    for (let depth = 0; depth < 4; depth += 1) {
      if (Array.isArray(value)) return value;
      if (!value || typeof value !== 'object') break;
      for (const key of ['messages', 'items', 'results', 'hydra:member']) {
        if (Array.isArray(value[key])) return value[key];
      }
      value = value.data;
    }
    throw new Error('OMM 邮件列表格式与预期不符');
  }

  function messageObject(payload) {
    let value = payload;
    for (let depth = 0; depth < 4 && value && typeof value === 'object'; depth += 1) {
      if (value.data && typeof value.data === 'object' && !Array.isArray(value.data)) value = value.data;
      else if (value.message && typeof value.message === 'object') value = value.message;
      else return value;
    }
    return value;
  }

  function address(value) {
    if (typeof value === 'string') {
      return value.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+/i)?.[0].toLowerCase() || '';
    }
    if (Array.isArray(value)) return value.map(address).find(Boolean) || '';
    if (value && typeof value === 'object') {
      return address(value.address || value.email || value.emailAddress || value.value);
    }
    return '';
  }

  function sender(payload) {
    const value = messageObject(payload);
    if (!value || typeof value !== 'object') return '';
    for (const key of ['from', 'from_address', 'from_email', 'fromAddress', 'sender', 'sender_address', 'sender_email']) {
      const result = address(value[key]);
      if (result) return result;
    }
    return '';
  }

  function receivedAt(payload) {
    const value = messageObject(payload);
    const raw = value?.received_at || value?.receivedAt || value?.receivedDateTime || value?.date;
    return typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw || '');
  }

  function magicLink(payload) {
    const strings = [];
    function collect(value, depth = 0) {
      if (typeof value === 'string') strings.push(value);
      else if (value && typeof value === 'object' && depth < 8) {
        for (const child of Object.values(value)) collect(child, depth + 1);
      }
    }
    collect(payload);
    for (const text of strings) {
      const decoded = text.replace(/\\\//g, '/').replace(/&amp;|&#0*38;|&#x0*26;/gi, '&');
      const matches = decoded.match(/https:\/\/auth\.hark\.com\/api\/auth\/magic-link\/verify\?[^\s"'<>]+/g) || [];
      for (const candidate of matches) {
        try {
          const url = new URL(candidate.replace(/[)\].,;]+$/, ''));
          if (url.origin !== 'https://auth.hark.com' || url.pathname !== '/api/auth/magic-link/verify'
            || !url.searchParams.get('token')) continue;
          const callback = url.searchParams.get('callbackURL');
          if (callback) {
            const target = new URL(callback);
            if (target.origin !== 'https://hark.com' || target.pathname !== '/set-password') continue;
          }
          return url.href;
        } catch { /* 忽略正文中不完整或不匹配的链接。 */ }
      }
    }
    return null;
  }

  async function linkHash(url) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
    return Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, '0')).join('');
  }

  function wait(current, milliseconds) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { current.wake = null; resolve(); }, milliseconds);
      current.wake = () => { clearTimeout(timer); current.wake = null; resolve(); };
    });
  }

  async function refreshInbox(current) {
    const seconds = Math.min(30, Math.max(1, Math.floor(Number(CONFIG.syncWaitSeconds) || 5)));
    const query = new URLSearchParams({
      account: current.email, sender: CONFIG.sender, wait_seconds: String(seconds),
    });
    const requestedAt = performance.now();
    let response;
    try {
      // OMM 文档：wait_seconds > 0 会将该账号加入高优先级同步队列。
      // 验证码为空也可继续查询邮件列表，从正文提取 magic link。
      response = await requestJSON(`otp/latest?${query}`, current,
        Math.max(CONFIG.requestTimeoutMs, (seconds + 5) * 1000));
    } catch (error) {
      if (error !== STOPPED && [401, 403].includes(error.status)) {
        error.userMessage = 'OMM 主动同步鉴权失败，请使用具备 mail:read、otp:read 权限的 Token。';
      }
      if (error !== STOPPED && error.status === 404) {
        error.fatal = true;
        error.userMessage = 'OMM 同步接口无法访问该邮箱，请检查服务版本和 Token 的邮箱授权范围。';
      }
      throw error;
    }
    assertRunning(current);
    const metadata = messageObject(response);
    if (metadata?.account_status === 'reauth_required') {
      const error = new Error('OMM 中的邮箱需要重新授权');
      error.fatal = true;
      error.userMessage = '该邮箱在 OMM 中需要重新授权，请完成授权后继续查信。';
      throw error;
    }
    current.retryAfterMs = Math.max(0, Number(metadata?.retry_after_seconds) || 0) * 1000;
    // 接口可能提前返回；补足从发起同步开始的等待时间，给后台收信留出时间。
    const remainingWaitMs = Math.max(0, Math.ceil(seconds * 1000 - (performance.now() - requestedAt)));
    if (remainingWaitMs > 0) {
      showStatus(`同步请求已返回，等待满 ${seconds} 秒后检查邮件。`, true);
      await wait(current, Math.max(0, Math.min(remainingWaitMs, current.deadline - Date.now())));
      assertRunning(current);
    }
  }

  async function poll(current) {
    let lastError = '';
    let attempt = 0;
    while (Date.now() < current.deadline) {
      const cycleStartedAt = Date.now();
      current.retryAfterMs = 0;
      try {
        assertRunning(current);
        attempt += 1;
        showStatus(`正在请求 OMM 同步 ${current.email}，第 ${attempt} 次。`, true);
        await refreshInbox(current);
        if (Date.now() >= current.deadline) break;
        showStatus(`正在检查 ${current.email} 的邮件。`, true);
        const query = new URLSearchParams({ account: current.email, limit: String(CONFIG.limit) });
        const messages = collection(await requestJSON(`messages?${query}`, current));
        messages.sort((a, b) => (receivedAt(b) || 0) - (receivedAt(a) || 0));
        for (const item of messages) {
          assertRunning(current);
          if (Date.now() >= current.deadline) break;
          const id = item?.public_id || item?.publicId;
          if (!id || current.ignored.has(id)) continue;
          const from = sender(item);
          const time = receivedAt(item);
          if ((from && from !== CONFIG.sender)
            || (Number.isFinite(time) && time < current.startedAt - CONFIG.clockSkewMs)) {
            current.ignored.add(id);
            continue;
          }
          let full;
          try { full = await requestJSON(`messages/${encodeURIComponent(id)}`, current); }
          catch (error) {
            if (error === STOPPED || error.fatal) throw error;
            lastError = error.message;
            continue;
          }
          const fullTime = receivedAt(full);
          if ((sender(full) || from) !== CONFIG.sender
            || (Number.isFinite(fullTime) && fullTime < current.startedAt - CONFIG.clockSkewMs)) {
            current.ignored.add(id);
            continue;
          }
          const url = magicLink(full);
          if (!url) continue;
          const hash = await linkHash(url);
          const saved = GM_getValue(OPENED_KEY, []);
          const opened = Array.isArray(saved) ? saved : [];
          if (opened.includes(hash)) { current.ignored.add(id); continue; }
          assertRunning(current);
          GM_openInTab(url, { active: true, insert: true, setParent: true });
          completed.add(current.key);
          current.stopped = true;
          try { GM_setValue(OPENED_KEY, [...opened, hash].slice(-100)); } catch { /* 当前页面仍会防止重复打开。 */ }
          showStatus(`已在新标签页打开 ${current.email} 的验证链接。`);
          return;
        }
        lastError = '';
      } catch (error) {
        if (error === STOPPED) {
          current.stopped = true;
          if (job === current) {
            job = null;
            scheduleScan();
          }
          return;
        }
        lastError = error.message;
        current.retryAfterMs = Math.max(current.retryAfterMs, error.retryAfterMs || 0);
        if (error.fatal) {
          paused = true;
          current.stopped = true;
          showStatus(error.userMessage || `${lastError}，请检查 OMM 服务地址、Token 和邮箱权限。`);
          return;
        }
      }
      if (current.stopped || paused || job !== current) return;
      const remaining = current.deadline - Date.now();
      if (remaining <= 0) break;
      showStatus(lastError ? `${lastError}，稍后重试。` : '尚未找到新的 Hark 确认邮件，继续等待。', true);
      const delay = Math.max(0, CONFIG.pollIntervalMs - (Date.now() - cycleStartedAt), current.retryAfterMs);
      await wait(current, Math.min(delay, remaining));
    }
    if (current.stopped || paused || job !== current) return;
    current.stopped = true;
    completed.add(current.key);
    showStatus('等待确认邮件超时，可点网页的 resend the email，或用脚本菜单重新查信。');
  }

  function scan() {
    const email = confirmationEmail();
    if (!email) { cancelJob(); panel?.remove(); return; }
    if (panel) ensurePanel();
    if (paused) return;
    // 中途启用时无法获知发送时刻，检查该邮箱最新的匹配邮件。
    // 正常从生日提交开始的流程会使用已记录的提交时间排除旧邮件。
    if (!flow || (flow.email && flow.email.toLowerCase() !== email.toLowerCase())) newFlow(email, 0);
    flow.email = email;
    saveFlow();
    const key = `${flow.id}:${email.toLowerCase()}`;
    if (job?.key === key || completed.has(key)) return;
    cancelJob();
    try {
      const base = new URL(OMM_BASE_URL.trim());
      if (!['http:', 'https:'].includes(base.protocol) || !OMM_API_TOKEN.trim()) throw new Error();
    } catch {
      completed.add(key);
      showStatus('请先在脚本顶部填写 OMM_BASE_URL 和 OMM_API_TOKEN，然后刷新页面。');
      return;
    }
    job = {
      key, email, startedAt: flow.startedAt, deadline: Date.now() + CONFIG.timeoutMs,
      stopped: false, requests: new Set(), ignored: new Set(), wake: null,
    };
    void poll(job);
  }

  function scheduleScan() {
    if (scanTimer !== undefined) return;
    scanTimer = setTimeout(() => { scanTimer = undefined; scan(); }, 100);
  }

  function resume() {
    paused = false;
    cancelJob();
    if (flow) completed.delete(`${flow.id}:${(flow.email || '').toLowerCase()}`);
    scheduleScan();
  }

  // 只记录提交时间；真正查信由 confirmation-sent 出现触发。
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-testid="confirm-age-continue"], [data-testid="resend-confirmation"]');
    if (button && !button.matches(':disabled')) { newFlow(confirmationEmail()); scheduleScan(); }
  }, true);
  document.addEventListener('submit', (event) => {
    if (event.target.matches?.('form[data-testid="confirm-age"]')) { newFlow(); scheduleScan(); }
  }, true);
  new MutationObserver(scheduleScan).observe(document.documentElement, {
    childList: true, subtree: true, characterData: true,
  });
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('停止 OMM 查信', () => {
      paused = true;
      cancelJob();
      if (confirmationEmail()) showStatus('已停止查信，点击“继续查信”可恢复。');
    });
    GM_registerMenuCommand('重新检查确认邮件', resume);
  }
  scheduleScan();
})();
