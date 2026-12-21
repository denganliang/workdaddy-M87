'use strict';

// 共享池备份里的会话表名随产品线不同：WorkBuddy 的 workbuddy.db 是 sessions，
// CodeBuddy 的 codebuddy.db 是 conversations。
//
// 历史缺陷：bootstrapOwnerPeriodsFromBackup 直接写死 `SELECT id, user_id FROM sessions`，
// CodeDaddy 每次启动都记一条「读取共享池备份失败 跳过历史归属恢复: no such table: sessions」，
// 迁移过的历史用量永远补不回来，而日志只有一行、界面完全正常。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const rowRestore = require('../shared-pool-row-restore.js');
const sharedPool = require('../shared-session-pool.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

// 只切出纯函数本体，用真实 sqlite 文件跑，不断言源码里「有没有某个词」。
function pickSessionTableSlice() {
  const start = daemonSource.indexOf('function pickSessionTable(');
  assert.notEqual(start, -1, '找不到 pickSessionTable');
  const end = daemonSource.indexOf('\nfunction ', start + 10);
  assert.notEqual(end, -1, '找不到 pickSessionTable 的结束位置');
  return daemonSource.slice(start, end);
}

const sandbox = { module: { exports: {} } };
vm.createContext(sandbox);
vm.runInContext(pickSessionTableSlice(), sandbox, { filename: 'pickSessionTable.extracted.js' });
const pickSessionTable = sandbox.pickSessionTable;
assert.equal(typeof pickSessionTable, 'function', 'pickSessionTable 必须可独立执行');

function makeDb(t, tables) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-owner-table-'));
  const file = path.join(dir, 'pool.db');
  const db = new DatabaseSync(file);
  for (const table of tables) db.exec('CREATE TABLE ' + table + ' (id TEXT PRIMARY KEY, user_id TEXT)');
  db.exec("INSERT INTO " + tables[0] + " (id, user_id) VALUES ('s1', 'account-a')");
  t.after(() => { try { db.close(); } catch (_) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  return db;
}

test('WorkBuddy 的备份库按 sessions 读', (t) => {
  const db = makeDb(t, ['sessions']);
  assert.equal(pickSessionTable(db), 'sessions');
  const rows = db.prepare('SELECT id, user_id FROM ' + pickSessionTable(db) + ';').all();
  assert.deepEqual(rows.map((row) => [row.id, row.user_id]), [['s1', 'account-a']]);
});

test('CodeDaddy 的 codebuddy.db 按 conversations 读，不再报 no such table', (t) => {
  const db = makeDb(t, ['conversations']);
  assert.equal(pickSessionTable(db), 'conversations');
  const rows = db.prepare('SELECT id, user_id FROM ' + pickSessionTable(db) + ';').all();
  assert.deepEqual(rows.map((row) => [row.id, row.user_id]), [['s1', 'account-a']],
    '两表同形，归属恢复只需要 id 与 user_id');
});

test('两个表都在时优先 sessions，一个都没有时返回空串由调用方跳过', (t) => {
  const both = makeDb(t, ['conversations', 'sessions']);
  assert.equal(pickSessionTable(both), 'sessions', '出现在 WorkBuddy 池里时仍按 sessions 读');
  const neither = makeDb(t, ['catalog_metadata']);
  assert.equal(pickSessionTable(neither), '', '没有会话表必须返回空串，不能拼出坏 SQL');
});

test('归属恢复必须按实际表名查询，不能再写死 sessions', () => {
  const start = daemonSource.indexOf('async function bootstrapOwnerPeriodsFromBackup()');
  assert.notEqual(start, -1, '找不到 bootstrapOwnerPeriodsFromBackup');
  const end = daemonSource.indexOf('\nasync function ', start + 10);
  const block = daemonSource.slice(start, end === -1 ? daemonSource.length : end);
  assert.match(block, /const table = pickSessionTable\(db\);/, '备份库表名必须由 pickSessionTable 决定');
  assert.match(block, /SELECT id, user_id FROM \$\{table\};/, '备份库查询必须使用解析出的表名');
  assert.doesNotMatch(block, /FROM sessions;\s*'\)\.all\(\)/, '备份库查询不能写死 sessions');
});

test('行级补回与 daemon 的会话表识别口径一致', (t) => {
  for (const tables of [['sessions'], ['conversations'], ['conversations', 'sessions'], ['catalog_metadata']]) {
    const db = makeDb(t, tables);
    assert.equal(
      rowRestore.pickSessionTable(db),
      pickSessionTable(db),
      '表组合必须同口径: ' + tables.join(',')
    );
  }
});

test('共享池与 daemon 的合法会话 id 判定口径一致', () => {
  const start = daemonSource.indexOf('const MAX_SESSION_ID_LENGTH = 200;');
  assert.notEqual(start, -1, '找不到 MAX_SESSION_ID_LENGTH');
  const fnStart = daemonSource.indexOf('function isValidSessionId(', start);
  assert.notEqual(fnStart, -1, '找不到 isValidSessionId');
  const fnEnd = daemonSource.indexOf('\nfunction ', fnStart + 10);
  const slice = daemonSource.slice(start, fnEnd === -1 ? daemonSource.length : fnEnd);
  const idSandbox = { module: { exports: {} }, path };
  vm.createContext(idSandbox);
  vm.runInContext(slice + '\nmodule.exports = isValidSessionId;', idSandbox, { filename: 'isValidSessionId.extracted.js' });
  const daemonIsValidSessionId = idSandbox.module.exports;
  assert.equal(typeof daemonIsValidSessionId, 'function');
  assert.equal(typeof sharedPool.isFingerprintableSessionId, 'function');

  const longValid = 'x'.repeat(200);
  const tooLong = 'x'.repeat(201);
  const cases = [
    null, undefined, 123, '', '.', '..', ' ', 'abc', '会话-1', 'a b', 'x'.repeat(10),
    longValid, tooLong, 'a/b', 'a\\b', 'a\u0000b', 'a\u001fb', 'a\u007fb',
    ' x', 'x ', '.x', 'x.', 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b',
    'con', 'CON', 'con.txt', 'prn', 'aux', 'nul', 'com1', 'com1.log', 'lpt9',
    'C:foo', 'C:', '/abs', '\\abs', 'console', 'com10', 'lpt0',
  ];
  for (const value of cases) {
    assert.equal(
      sharedPool.isFingerprintableSessionId(value),
      daemonIsValidSessionId(value),
      '合法会话 id 判定必须一致: ' + JSON.stringify(value)
    );
  }
});
