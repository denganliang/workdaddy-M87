'use strict';

// 账号列表排序回归。
//
// 锁定的行为：
//   1. 当前账号始终置顶，不参与排序；身份过期排在有效账号后。
//   2. 默认积分过期排序：每张卡积分分段里最近的到期时间越早越前，无到期信息排最后。
//   3. 积分存量排序：剩余积分越高越前，不限量排最前。
//   4. 后台刷新只做置顶与过期分组，不改动相对顺序，避免列表跳动。
//   5. 账号设置里不再有排序方式与固定顺序拖拽，账号页也不再认固定顺序。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return injectSource.slice(start, end);
}

const SORT_SOURCE = slice('function nearestCreditExpiry(account) {', 'function reorderAccountCards() {');

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();

function makeAccounts() {
  return [
    { uid: 'far', credits: 100, creditSegments: [{ remaining: 100, expiresAt: NOW + 30 * DAY }] },
    { uid: 'soon', credits: 50, creditSegments: [{ remaining: 50, expiresAt: NOW + 2 * DAY }] },
    { uid: 'rich', credits: 900, creditSegments: [{ remaining: 900, expiresAt: NOW + 60 * DAY }] },
    { uid: 'no-expiry', credits: 10, creditSegments: [{ remaining: 10, expiresAt: null }] },
    { uid: 'unlimited', creditUnlimited: true, creditSegments: [] },
    { uid: 'expired', credits: null, creditSegments: [], identityExpired: true },
  ];
}

function sort(accounts, options) {
  const opts = options || {};
  const state = {
    accounts: accounts.slice(),
    current: opts.current ? { uid: opts.current } : null,
    accountSortMode: opts.mode === 'stock' ? 'stock' : 'expiry',
    accountOrder: opts.accountOrder,
  };
  const sandbox = {
    state,
    isIdentityExpired: (account) => !!(account && account.identityExpired),
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SORT_SOURCE, sandbox);
  sandbox.sortAccountsByCreditExpiry(opts.preserveOrder === true);
  return state.accounts.map((account) => account.uid);
}

test('默认积分过期排序：越快过期越前，无到期信息排最后，过期账号垫底', () => {
  assert.deepEqual(sort(makeAccounts()), ['soon', 'far', 'rich', 'no-expiry', 'unlimited', 'expired']);
});

test('积分存量排序：积分越高越前，不限量排最前', () => {
  assert.deepEqual(sort(makeAccounts(), { mode: 'stock' }), ['unlimited', 'rich', 'far', 'soon', 'no-expiry', 'expired']);
});

test('当前账号两种排序下都置顶，不参与排序', () => {
  assert.equal(sort(makeAccounts(), { current: 'rich' })[0], 'rich');
  assert.equal(sort(makeAccounts(), { current: 'soon', mode: 'stock' })[0], 'soon');
  assert.deepEqual(sort(makeAccounts(), { current: 'expired', mode: 'stock' }), ['expired', 'unlimited', 'rich', 'far', 'soon', 'no-expiry']);
});

test('后台刷新只做置顶与过期分组，不改动相对顺序', () => {
  assert.deepEqual(sort(makeAccounts(), { preserveOrder: true, current: 'no-expiry' }),
    ['no-expiry', 'far', 'soon', 'rich', 'unlimited', 'expired']);
});

test('账号页不再认固定顺序，旧的 sort 序号不影响排序', () => {
  const accounts = makeAccounts();
  accounts.forEach((account, index) => { account.sort = accounts.length - index; });
  const sorted = sort(accounts, { accountOrder: { mode: 'fixed' } });
  assert.deepEqual(sorted, ['soon', 'far', 'rich', 'no-expiry', 'unlimited', 'expired']);
});

test('积分存量取值：不限量最大，读不到余额排最后', () => {
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(SORT_SOURCE, sandbox);
  assert.equal(sandbox.accountCreditStock({ creditUnlimited: true }), Infinity);
  assert.equal(sandbox.accountCreditStock({ credits: 12.5 }), 12.5);
  assert.equal(sandbox.accountCreditStock({ credits: 0 }), 0);
  assert.equal(sandbox.accountCreditStock({ credits: null }), -1);
  assert.equal(sandbox.accountCreditStock({}), -1);
  assert.equal(sandbox.accountCreditStock(null), -1);
});

test('排序按钮只显示图标，悬浮文字说明当前口径，并排在用量统计之前', () => {
  const toolbar = slice('\'<div class="wbs-acct-actions">\' +', 'root.querySelector(\'[data-act="account-more"]\')');
  const sortAt = toolbar.indexOf('data-act="account-sort"');
  const statsAt = toolbar.indexOf('data-act="token-stats"');
  assert.ok(sortAt > 0 && statsAt > sortAt, '排序按钮必须在用量统计之前');
  assert.match(toolbar, /data-act="account-sort" title="积分过期排序" aria-label="排序方式"/);
  assert.match(toolbar, /ACCOUNT_SORT_ICON/, '按钮只显示图标');

  const handler = slice('var accountSortButton = root.querySelector(\'[data-act="account-sort"]\');', 'root.querySelector(\'[data-act="import"]\')');
  assert.match(handler, /state\.accountSortMode = state\.accountSortMode === 'stock' \? 'expiry' : 'stock';/);
  assert.match(handler, /'积分存量排序' : '积分过期排序'/);
  assert.match(handler, /sortAccountsByCreditExpiry\(\);\s*reorderAccountCards\(\);/);
});

test('账号设置里不再有排序方式与固定顺序拖拽', () => {
  assert.doesNotMatch(injectSource, /name="wbs-account-order"/, '排序方式单选已删除');
  assert.doesNotMatch(injectSource, /data-fixed-order/, '固定顺序容器已删除');
  assert.doesNotMatch(injectSource, /wbs-account-order-row|wbs-account-order-list/, '拖拽列表与样式已删除');
  assert.doesNotMatch(injectSource, /api\('\/api\/accounts\/order'/, '面板不再写账号顺序');
  assert.doesNotMatch(injectSource, /state\.accountOrder/, '账号页不再认固定顺序');
});

test('排序口径在英文界面有对应译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  for (const value of ['积分过期排序', '积分存量排序', '排序方式']) {
    assert.doesNotMatch(sandbox.wbsTranslateString(value, 'en'), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
});
