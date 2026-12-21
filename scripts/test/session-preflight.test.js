'use strict';

// U1 预检返回值回归：session_model_switch_events 表缺失/存在两条路径都必须返回
// { ok: true } 形状；否则 preflight 把 undefined 当失败项，调用方取 failed[0].error
// 会抛 TypeError，所有会话删除与导入直接 500。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const sessionOps = require('../session-ops.js');

function slice(from, to) {
  const start = daemonSource.indexOf(from);
  assert.ok(start > 0, '起点不存在: ' + from);
  const end = daemonSource.indexOf(to, start + from.length);
  assert.ok(end > start, '终点不存在: ' + to);
  return daemonSource.slice(start, end);
}

function makePreflightSandbox(t, setupSql) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'workbuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec(setupSql);
  db.close();
  const preflightSrc = slice('async function sessionDataPreflight(options = {}) {', '// 预检失败文案统一兜底');
  const helperSrc = slice('function sessionPreflightErrorMessage(ready) {', '\n}\n') + '\n}\n';
  const hasTableSrc = slice('async function hasSessionModelSwitchEventsTable() {', '// 删除范围 = 当前账号');
  const sandbox = {
    DATA_DIR: dir,
    PROFILE: { kind: 'workbuddy', dataRoot: dir },
    codeBuddyFiles: null,
    sessionOps,
    log: () => {},
    sqliteQuery: async (sql) => {
      const conn = new DatabaseSync(dbPath, { readOnly: true });
      try { return conn.prepare(sql).all(); }
      finally { conn.close(); }
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    preflightSrc + '\n' + helperSrc + '\n' + hasTableSrc +
    '\nthis.sessionDataPreflight = sessionDataPreflight; this.sessionPreflightErrorMessage = sessionPreflightErrorMessage;',
    sandbox
  );
  return sandbox;
}

const BASE_SCHEMA = 'CREATE TABLE sessions (id TEXT, user_id TEXT, cwd TEXT);';

test('U1 旧库没有事件表：预检通过，不再把 undefined 当失败项', async (t) => {
  const sb = makePreflightSandbox(t, BASE_SCHEMA);
  const ready = await sb.sessionDataPreflight();
  assert.equal(ready.ok, true, '缺事件表的旧库必须通过预检');
  const eventCheck = ready.checks.find((item) => item && item.name === '表结构 session_model_switch_events');
  assert.ok(eventCheck, '事件表检查项仍要出现在报告里');
  assert.equal(eventCheck.ok, true);
});

test('U1 事件表存在且列完整：预检通过（原实现 await 后也没有 return）', async (t) => {
  const sb = makePreflightSandbox(t, BASE_SCHEMA +
    'CREATE TABLE session_model_switch_events (session_id TEXT, user_id TEXT);');
  const ready = await sb.sessionDataPreflight();
  assert.equal(ready.ok, true);
});

test('U1 事件表缺列：预检失败且失败文案可读，不会在 failed[0] 上取 undefined', async (t) => {
  const sb = makePreflightSandbox(t, BASE_SCHEMA +
    'CREATE TABLE session_model_switch_events (session_id TEXT);');
  const ready = await sb.sessionDataPreflight();
  assert.equal(ready.ok, false);
  assert.ok(ready.failed[0], '失败项必须存在');
  assert.match(ready.failed[0].error, /缺少列 user_id/);
  assert.match(sb.sessionPreflightErrorMessage(ready), /缺少列 user_id/);
});

test('U1 预检失败文案兜底：失败项缺少 error 时返回固定文案', () => {
  const helperSrc = slice('function sessionPreflightErrorMessage(ready) {', '\n}\n') + '\n}\n';
  const sb = { out: null };
  vm.createContext(sb);
  vm.runInContext(helperSrc + 'this.message = sessionPreflightErrorMessage;', sb);
  assert.equal(sb.message({ ok: false, failed: [] }), '会话数据预检失败');
  assert.equal(sb.message({ ok: false, failed: [{}] }), '会话数据预检失败');
  assert.equal(sb.message(null), '会话数据预检失败');
  assert.equal(sb.message({ ok: false, failed: [{ error: '真的失败' }] }), '真的失败');
});

test('U1 删除/导入两条路由都使用统一失败文案兜底', () => {
  assert.doesNotMatch(daemonSource, /ready\.failed\[0\]\.error/, '不能再裸取 failed[0].error');
  assert.match(daemonSource, /new Error\(sessionPreflightErrorMessage\(ready\)\)/);
  assert.match(daemonSource, /error: sessionPreflightErrorMessage\(ready\)/);
});
