'use strict';

// 去重中断后「会话消失」的原地修复。
//
// 真实事故：开启共享池时先 DELETE 了 21 条重复副本行（stage=DB_COMMITTED），
// 随后进程中断。主库 39 行、备份库 60 行，官方客户端里就少了 21 条会话；用户被
// 要求「恢复备份」，而恢复要退出客户端并整体回滚。本测试用真实 SQLite 文件验证
// 行级补回能把这些会话原样插回去，且可重复执行。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const rowRestore = require('../shared-pool-row-restore.js');

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-row-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function createDb(file, rows, options = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, cwd TEXT, space_id TEXT, updated_at INTEGER);');
  if (options.extraColumn) db.exec('ALTER TABLE sessions ADD COLUMN brand_new TEXT;');
  const insert = db.prepare('INSERT INTO sessions (id, user_id, title, cwd, space_id, updated_at) VALUES (?,?,?,?,?,?);');
  for (const row of rows) insert.run(row.id, row.user_id, row.title, row.cwd, row.space_id, row.updated_at);
  db.close();
}

function sessionIds(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const ids = db.prepare('SELECT id FROM sessions ORDER BY id;').all().map((row) => String(row.id));
  db.close();
  return ids;
}

function readRow(file, id) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?;').get(id);
  db.close();
  return row;
}

const ALL_ROWS = [
  { id: 'keep-1', user_id: 'uid-a', title: '保留的会话', cwd: 'D:/proj', space_id: 'space-1', updated_at: 100 },
  { id: 'gone-1', user_id: 'uid-a', title: '被删掉的副本一', cwd: 'D:/proj', space_id: 'space-1', updated_at: 90 },
  { id: 'gone-2', user_id: 'uid-b', title: '被删掉的副本二', cwd: 'D:/other', space_id: '', updated_at: 80 },
  { id: 'gone-3', user_id: 'uid-b', title: '被删掉的副本三', cwd: '', space_id: '', updated_at: 70 },
];

// 线上现场：主库少了 3 条 对应 journal.remove），备份库仍是完整 4 条。
function interruptedPair(t) {
  const root = tempDir(t);
  const backupDb = path.join(root, 'backup.db');
  const liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS);
  createDb(liveDb, ALL_ROWS.filter((row) => row.id === 'keep-1'));
  return { root, backupDb, liveDb };
}

test('按 id 从备份库补回主库缺失的会话行，保留其余字段原样', (t) => {
  const { backupDb, liveDb } = interruptedPair(t);
  const plan = rowRestore.planRowRestore({
    backupDbPath: backupDb,
    liveDbPath: liveDb,
    ids: ALL_ROWS.map((row) => row.id),
  });
  assert.equal(plan.error, '');
  assert.deepEqual(plan.missing, ['gone-1', 'gone-2', 'gone-3'], '只补主库没有的 id');
  assert.equal(plan.rows.length, 3);
  assert.equal(plan.columns.includes('id'), true);

  const applied = rowRestore.applyRowRestore({ plan, liveDbPath: liveDb });
  assert.equal(applied.inserted, 3);
  assert.deepEqual(sessionIds(liveDb), ['gone-1', 'gone-2', 'gone-3', 'keep-1']);
  const restored = readRow(liveDb, 'gone-2');
  assert.equal(String(restored.title), '被删掉的副本二');
  assert.equal(String(restored.user_id), 'uid-b');
  assert.equal(String(restored.cwd), 'D:/other');
  assert.equal(Number(restored.updated_at), 80);
});

test('补回可重复执行：第二次计划为空，不会重复插入或覆盖', (t) => {
  const { backupDb, liveDb } = interruptedPair(t);
  const ids = ALL_ROWS.map((row) => row.id);
  rowRestore.applyRowRestore({ plan: rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids }), liveDbPath: liveDb });
  const again = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids });
  assert.equal(again.error, '');
  assert.deepEqual(again.missing, []);
  assert.equal(rowRestore.applyRowRestore({ plan: again, liveDbPath: liveDb }).inserted, 0);
});

test('备份库多出的新列不写主库，缺列时仍能补回', (t) => {
  const root = tempDir(t);
  const backupDb = path.join(root, 'backup.db');
  const liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS, { extraColumn: true });
  createDb(liveDb, []);
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ['gone-1', 'keep-1'] });
  assert.equal(plan.error, '');
  assert.equal(plan.columns.includes('brand_new'), false, '主库没有的列必须跳过');
  assert.equal(rowRestore.applyRowRestore({ plan, liveDbPath: liveDb }).inserted, 2);
});

test('读不到备份库时明确报错，调用方才能保留恢复状态', (t) => {
  const { liveDb, root } = interruptedPair(t);
  const plan = rowRestore.planRowRestore({
    backupDbPath: path.join(root, 'missing.db'),
    liveDbPath: liveDb,
    ids: ['gone-1'],
  });
  assert.equal(plan.error, 'backup-db-missing');
  assert.equal(rowRestore.applyRowRestore({ plan, liveDbPath: liveDb }).inserted, 0);

  const noIds = rowRestore.planRowRestore({ backupDbPath: path.join(root, 'missing.db'), liveDbPath: liveDb, ids: [] });
  assert.equal(noIds.error, '', '没有 id 时不需要读库');
  assert.equal(rowRestore.applyRowRestore({ plan: noIds, liveDbPath: liveDb }).inserted, 0);
});

// CodeDaddy 的会话库是 conversations 表，补回逻辑必须按真实表名工作。
function createConversationsDb(file, rows) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, workspace TEXT, updated_at INTEGER);');
  const insert = db.prepare('INSERT INTO conversations (id, user_id, title, workspace, updated_at) VALUES (?,?,?,?,?);');
  for (const row of rows) insert.run(row.id, row.user_id, row.title, row.workspace, row.updated_at);
  db.close();
}

test('CodeDaddy 的 conversations 表同样能补回缺失行，不因表名不同误报', (t) => {
  const root = tempDir(t);
  const backupDb = path.join(root, 'backup.db');
  const liveDb = path.join(root, 'live.db');
  const rows = [
    { id: 'c-keep', user_id: 'uid-a', title: '保留', workspace: 'D:/proj', updated_at: 100 },
    { id: 'c-gone', user_id: 'uid-b', title: '被删副本', workspace: 'D:/proj', updated_at: 90 },
  ];
  createConversationsDb(backupDb, rows);
  createConversationsDb(liveDb, rows.filter((row) => row.id === 'c-keep'));
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: rows.map((row) => row.id) });
  assert.equal(plan.error, '');
  assert.deepEqual(plan.missing, ['c-gone']);
  const applied = rowRestore.applyRowRestore({ plan, liveDbPath: liveDb });
  assert.equal(applied.inserted, 1);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(liveDb, { readOnly: true });
  const restored = db.prepare('SELECT id, title, workspace FROM conversations WHERE id = ?;').get('c-gone');
  db.close();
  assert.equal(String(restored.title), '被删副本');
  assert.equal(String(restored.workspace), 'D:/proj');
});

test('去重同时删掉的模型切换事件随会话行一起补回', (t) => {
  const root = tempDir(t);
  const backupDb = path.join(root, 'backup.db');
  const liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS);
  createDb(liveDb, ALL_ROWS.filter((row) => row.id === 'keep-1'));
  const { DatabaseSync } = require('node:sqlite');
  const seed = (file, events) => {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE session_model_switch_events (id INTEGER PRIMARY KEY, session_id TEXT, user_id TEXT, model TEXT);');
    const insert = db.prepare('INSERT INTO session_model_switch_events (id, session_id, user_id, model) VALUES (?,?,?,?);');
    for (const event of events) insert.run(event.id, event.session_id, event.user_id, event.model);
    db.close();
  };
  seed(backupDb, [
    { id: 1, session_id: 'keep-1', user_id: 'uid-a', model: 'm-keep' },
    { id: 2, session_id: 'gone-1', user_id: 'uid-a', model: 'm-1' },
    { id: 3, session_id: 'gone-2', user_id: 'uid-b', model: 'm-2' },
  ]);
  seed(liveDb, [{ id: 1, session_id: 'keep-1', user_id: 'uid-a', model: 'm-keep' }]);

  const ids = ALL_ROWS.map((row) => row.id);
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids });
  assert.equal(plan.error, '');
  assert.equal(plan.eventRows.length, 2, '只补主库缺失的模型切换事件');
  const applied = rowRestore.applyRowRestore({ plan, liveDbPath: liveDb });
  assert.equal(applied.inserted, 3);
  assert.equal(applied.eventsInserted, 2);
  const db = new DatabaseSync(liveDb, { readOnly: true });
  const events = db.prepare('SELECT id, session_id, model FROM session_model_switch_events ORDER BY id;').all();
  db.close();
  assert.deepEqual(events.map((row) => [Number(row.id), String(row.session_id), String(row.model)]), [
    [1, 'keep-1', 'm-keep'],
    [2, 'gone-1', 'm-1'],
    [3, 'gone-2', 'm-2'],
  ]);
  const again = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids });
  assert.equal(again.eventRows.length, 0, '补回后再次计划不应重复补事件');
});

test('备份有事件表而主库缺表时明确报错，不静默宣称全部恢复', (t) => {
  const root = tempDir(t);
  const backupDb = path.join(root, 'backup.db');
  const liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS);
  createDb(liveDb, ALL_ROWS.filter((row) => row.id === 'keep-1'));
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(backupDb);
  db.exec('CREATE TABLE session_model_switch_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT);');
  db.prepare('INSERT INTO session_model_switch_events (id, session_id, model) VALUES (1, ?, ?);').run('gone-1', 'm');
  db.close();
  const plan = rowRestore.planRowRestore({
    backupDbPath: backupDb,
    liveDbPath: liveDb,
    ids: ALL_ROWS.map((row) => row.id),
  });
  assert.equal(plan.eventError, 'event-table-missing');
  assert.equal(plan.error, 'event-table-missing', '调用方看到 error 必须保留恢复状态');
});

test('补回时主库文件不存在直接返回 live-db-missing，不能创建空 SQLite 文件', (t) => {
  const { backupDb, liveDb, root } = interruptedPair(t);
  const missingLive = path.join(root, 'not-created.db');
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ALL_ROWS.map((row) => row.id) });
  const applied = rowRestore.applyRowRestore({ plan, liveDbPath: missingLive });
  assert.equal(applied.inserted, 0);
  assert.equal(applied.error, 'live-db-missing');
  assert.equal(fs.existsSync(missingLive), false, '缺失主库不得被 DatabaseSync 创建成空文件');

  const emptyPlan = { columns: ['id'], rows: [{ id: 'x' }] };
  assert.equal(rowRestore.applyRowRestore({ plan: emptyPlan, liveDbPath: '' }).error, 'live-db-missing');
});

test('补回写入失败时整批回滚，返回明确错误且不留下半截行', (t) => {
  const root = tempDir(t);
  const backupDb = path.join(root, 'backup.db');
  const liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(liveDb);
  // INSERT OR IGNORE 会吞掉 CHECK/NOT NULL 冲突，这里用触发器强制抛出硬错误，
  // 验证事务中途失败时整批回滚。
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, cwd TEXT, space_id TEXT, updated_at INTEGER);');
  db.exec("CREATE TRIGGER block_bad BEFORE INSERT ON sessions WHEN NEW.id = 'gone-2' BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  db.close();
  const plan = rowRestore.planRowRestore({
    backupDbPath: backupDb,
    liveDbPath: liveDb,
    ids: ['gone-1', 'gone-2', 'gone-3'],
  });
  assert.equal(plan.error, '');
  assert.equal(plan.rows.length, 3);
  const applied = rowRestore.applyRowRestore({ plan, liveDbPath: liveDb });
  assert.equal(applied.inserted, 0);
  assert.match(applied.error, /boom/, '失败原因必须返回给调用方');
  assert.deepEqual(sessionIds(liveDb), [], '事务必须整体回滚，不能留下已插入的行');
});
