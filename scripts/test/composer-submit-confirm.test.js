'use strict';

// C3 回归：发送后确认输入框清空的窗口统一为 60 次 × 250ms（15 秒），
// store 主链路（5.13+ 纯文本）与旧 CDP 回退链路共用同一组常量。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(from, to) {
  const start = daemonSource.indexOf(from);
  assert.ok(start > 0, '起点不存在: ' + from);
  const end = daemonSource.indexOf(to, start + from.length);
  assert.ok(end > start, '终点不存在: ' + to);
  return daemonSource.slice(start, end);
}

test('C3 常量与两处循环：store 主链路和旧链路都使用 60×250ms，不再残留 30×100 / 20×100', () => {
  assert.match(daemonSource, /const COMPOSER_SUBMIT_CONFIRM_ATTEMPTS = 60;/);
  assert.match(daemonSource, /const COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS = 250;/);
  const storeFn = slice('function composerStoreTransferExpr(mode, text, options) {', 'async function sendStashToComposer(record) {');
  assert.match(storeFn, /for \(var t = 0; t < \$\{COMPOSER_SUBMIT_CONFIRM_ATTEMPTS\}; t\+\+\)/);
  assert.match(storeFn, /setTimeout\(resolve, \$\{COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS\}\)/);
  const sendFn = slice('async function sendStashToComposer(record) {', '// 读取当前会话输入框纯文本');
  assert.match(sendFn, /for \(let attempt = 0; attempt < COMPOSER_SUBMIT_CONFIRM_ATTEMPTS; attempt\+\+\)/);
  assert.match(sendFn, /setTimeout\(resolve, COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS\)/);
  assert.doesNotMatch(storeFn, /t < 30|resolve, 100\)/, '旧 3 秒窗口已移除');
  assert.doesNotMatch(sendFn, /attempt < 20|resolve, 100\)/, '旧 2 秒窗口已移除');
});

test('C3 store 主链路：草稿迟迟未清空时等满 60 次 × 250ms 才报未确认', async () => {
  const fnSrc = slice('function composerStoreTransferExpr(mode, text, options) {', 'async function sendStashToComposer(record) {');
  const waits = [];
  const blocks = [{ type: 'text', text: '待发送文本' }];
  const store = {
    api: {
      send: async () => ({ ok: true }),
      getDraft: () => ({ content: { blocks: blocks.map((block) => ({ ...block })) } }),
      isEmpty: () => false,
      setText: () => {},
      clear: () => {},
    },
  };
  const sandbox = {
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 60,
    COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 250,
    window: { __wbsComposerTransfer: { store, text: '待发送文本' } },
    document: { querySelectorAll: () => [] },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setTimeout: (resolve, delay) => { waits.push(delay); resolve(); return 0; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nthis.expr = composerStoreTransferExpr;', sandbox);
  const value = await vm.runInContext(sandbox.expr('submit', '待发送文本', {}), sandbox);
  assert.equal(value.ok, false);
  assert.match(value.error, /输入框仍有内容 未确认发送/);
  assert.equal(waits.length, 60, '慢渲染要等满 60 次');
  assert.deepEqual(Array.from(new Set(waits)), [250], '每次间隔 250ms');
});

test('C3 store 主链路：发送后一确认清空就立刻成功，不空等', async () => {
  const fnSrc = slice('function composerStoreTransferExpr(mode, text, options) {', 'async function sendStashToComposer(record) {');
  const waits = [];
  let blocks = [{ type: 'text', text: '快' }];
  const store = {
    api: {
      send: async () => { blocks = []; return { ok: true }; },
      getDraft: () => ({ content: { blocks: blocks.map((block) => ({ ...block })) } }),
      isEmpty: () => blocks.length === 0,
      setText: () => {},
      clear: () => {},
    },
  };
  const sandbox = {
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 60,
    COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 250,
    window: { __wbsComposerTransfer: { store, text: '快' } },
    document: { querySelectorAll: () => [] },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setTimeout: (resolve, delay) => { waits.push(delay); resolve(); return 0; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nthis.expr = composerStoreTransferExpr;', sandbox);
  const value = await vm.runInContext(sandbox.expr('submit', '快', {}), sandbox);
  assert.equal(value.ok, true);
  assert.equal(value.sent, true);
  assert.equal(waits.length, 0, '已经清空时不需要再等');
});
