// ==UserScript==
// @name         GM 跨域存储测试
// @namespace    https://hark.com/
// @version      1.0.0
// @description  手动验证 Hark 与 mail 页面之间，以及普通窗口与 InPrivate 之间的 GM 存储读写。
// @match        https://hark.com/*
// @match        https://mail.agent.xubi.org/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// ==/UserScript==

(() => {
  'use strict';

  // 独立的测试键，不改动邮箱与生日记录。
  const TEST_KEY = 'hark.cross-domain-storage.probe.v1';
  if (document.getElementById('gm-cross-domain-test')) return;

  const panel = document.createElement('div');
  panel.id = 'gm-cross-domain-test';
  panel.style.cssText = 'position:fixed!important;top:16px!important;left:16px!important;'
    + 'width:min(360px,calc(100vw - 32px))!important;height:auto!important;'
    + 'min-height:0!important;max-height:calc(100vh - 32px)!important;'
    + 'overflow:auto!important;z-index:2147483647!important;';
  const shadow = panel.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host{all:initial;}
      section{box-sizing:border-box;padding:12px;border:1px solid #ccd4db;
        border-radius:8px;background:#fff;color:#17212b;box-shadow:0 4px 20px #0003;
        font:13px/1.5 "Microsoft YaHei UI","Segoe UI",sans-serif;}
      strong{font-size:14px;}
      p{margin:8px 0;overflow-wrap:anywhere;}
      .actions{display:flex;gap:8px;margin:8px 0;}
      button{padding:6px 10px;border:1px solid #0866b3;border-radius:4px;
        background:#0866b3;color:#fff;font:inherit;cursor:pointer;}
      textarea{box-sizing:border-box;display:block;width:100%;height:112px;min-height:112px;
        padding:8px;border:1px solid #ccd4db;border-radius:4px;resize:none;
        background:#f8fafc;color:#17212b;font:12px/1.6 Consolas,monospace;}
      #status{color:#66727d;}
    </style>
    <section aria-label="GM 跨域存储测试">
      <strong>GM 跨域存储测试</strong>
      <p id="page"></p>
      <div class="actions">
        <button type="button" id="write">写入测试值</button>
        <button type="button" id="read">重新读取</button>
      </div>
      <textarea readonly spellcheck="false" aria-label="当前测试值"></textarea>
      <p id="status" role="status"></p>
    </section>`;
  shadow.getElementById('page').textContent = `当前页面：${location.hostname}`;
  const textarea = shadow.querySelector('textarea');
  const status = shadow.getElementById('status');

  function show(value, reason) {
    textarea.value = value || '（尚无测试值）';
    status.textContent = `${reason} · ${value ? '已读到测试值' : '当前存储为空'}`;
  }

  function read(reason) {
    show(GM_getValue(TEST_KEY, ''), reason);
  }

  shadow.getElementById('write').addEventListener('click', () => {
    const value = `编号：${crypto.randomUUID().slice(0, 8)}\n来源：${location.hostname}`
      + `\n时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`;
    GM_setValue(TEST_KEY, value);
    read('写入后读取');
  });
  shadow.getElementById('read').addEventListener('click', () => read('手动读取'));
  GM_addValueChangeListener(TEST_KEY, (_key, _oldValue, newValue, remote) => {
    show(newValue, remote ? '自动更新：其他页面写入' : '自动更新：本页面写入');
  });
  document.body.append(panel);
  read('启动读取');
})();
