'use strict';

// 账号互通手动同步回归：
//   1. 本产品已有账号过期或被服务端拒绝时，列表标记 localExpired 与 refreshable；
//   2. 导入接口对过期账号允许覆盖同步，并在换发成功后清掉内存里的拒绝标记；
//   3. 批量导入把过期账号纳入待同步队列；
//   4. 面板对已过期本产品账号显示「本产品已过期」与「同步登录」，而不是「已导入」；
//   5. 新增文案都有英文译文。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(root, 'scripts/daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

test('daemon：互通列表标记本产品已过期与可同步状态', () => {
  assert.match(
    daemonSource,
    /function localBridgeAccountStates\(\)[\s\S]{0,600}isAccountIdentityExpired\(account\)[\s\S]{0,200}localCredentialUsable\(DATA_DIR, account\.uid, wdCompatDecryptAuthJson\)/,
    '本产品过期判断必须覆盖服务端拒绝、凭据到期与本地读不出 token'
  );
  const start = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/accounts/bridge')");
  const end = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/accounts/bridge/import')", start);
  assert.ok(start > 0 && end > start);
  const body = daemonSource.slice(start, end);
  assert.match(body, /localExpired/);
  assert.match(body, /refreshable: localExpired && item\.usable !== false && item\.expired !== true/);
});

test('daemon：导入接口按本产品过期状态覆盖同步并清理拒绝标记', () => {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/accounts/bridge/import')");
  const end = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/accounts/bridge/import-all')", start);
  assert.ok(start > 0 && end > start);
  const single = daemonSource.slice(start, end);
  assert.match(single, /overwrite: !!\(localStates\.get\(requestedUid\) && localStates\.get\(requestedUid\)\.expired\)/);
  assert.match(single, /decrypt: wdCompatDecryptAuthJson/);
  assert.match(single, /if \(result\.separated\) \{\s*clearTokenRejected\(result\.uid\);/);

  const batchEnd = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/accounts/export')", end);
  const batch = daemonSource.slice(end, batchEnd);
  assert.match(batch, /localExpired: \(id\) => !!\(localStates\.get\(id\) && localStates\.get\(id\)\.expired\)/);
  assert.match(batch, /if \(item\.imported && item\.separated\) clearTokenRejected\(item\.uid\)/);
  assert.match(batch, /updated/);
});

test('面板：本产品已过期账号给出同步登录入口并计入批量队列', () => {
  const start = injectSource.indexOf('function openAccountBridgeModal()');
  const end = injectSource.indexOf('function openAccountOrderModal()', start);
  assert.ok(start > 0 && end > start);
  const body = injectSource.slice(start, end);
  assert.equal((body.match(/!item\.local \|\| item\.refreshable/g) || []).length, 2, '单条与批量队列都要包含可同步的过期账号');
  assert.match(body, /本产品已过期/);
  assert.match(body, /data-bridge-sync="1">同步登录</);
  assert.match(body, /item\.localExpired = false;/);
  assert.match(body, /result\.updated/);
  assert.match(body, /同步中/);
  assert.match(body, /已同步登录 /);
});

test('新增同步文案都有英文译文', () => {
  const dictStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const dictEnd = injectSource.indexOf('function wbsIsBuiltinAutomation(', dictStart);
  assert.ok(dictStart > 0 && dictEnd > dictStart);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(dictStart, dictEnd), sandbox);
  const en = (value) => sandbox.wbsTranslateString(value, 'en');
  for (const key of [
    '本产品已过期',
    '同步登录',
    '同步中',
    '已同步登录 3 个',
    '账号登录已同步 凭据已续期',
    '账号登录已同步 凭据续期失败 请重新登录',
    '账号登录已同步 部分需重新登录',
  ]) {
    const translated = en(key);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `${key} 必须有英文译文`);
    assert.notEqual(translated, key);
  }
});
