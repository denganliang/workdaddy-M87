'use strict';

// CodeDaddy 的官方定时任务不在会话库里：它放在用户数据目录的
// automations/automations.db，表结构也不一样（user_id 而不是 owner_user_id，
// 没有 deleted_at 等软删列）。这份测试用真实 schema 跑引擎，锁住「四产品
// 都能读、能复制、能设执行范围、能删除」，避免功能只对 WorkDaddy 生效。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync } = require('../official-automation-sync.js');

const NOW = new Date(2026, 11, 10, 10, 0, 0, 0).getTime();
const LATER = new Date(2026, 11, 11, 8, 30, 0, 0).getTime();
const UID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const UID_B = 'bbbbbbbb-2222-4222-8222-222222222222';

// 取自真实 CodeBuddy automations 表：没有 owner_user_id / deleted_at /
// owner_status / expert_id，账号归属列叫 user_id。
const COLUMNS = [
  'id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at',
  'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'skills_json',
  'model_id', 'model_is_thinking', 'model_effort', 'model_context_length',
  'last_conversation_id_map', 'created_at', 'updated_at', 'push_to_wechat',
  'permission_mode', 'user_id',
];

function openCodeBuddyDatabase(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codebuddy-automation-'));
  const file = path.join(dir, 'automations.db');
  const raw = new DatabaseSync(file);
  if (options.createTable !== false) {
    raw.exec(`CREATE TABLE automations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      schedule_type TEXT NOT NULL DEFAULT 'recurring',
      next_run_at INTEGER,
      last_run_at INTEGER,
      cwds TEXT NOT NULL DEFAULT '[]',
      rrule TEXT NOT NULL DEFAULT '',
      scheduled_at TEXT,
      valid_from TEXT,
      valid_until TEXT,
      skills_json TEXT NOT NULL DEFAULT '[]',
      model_id TEXT,
      model_is_thinking INTEGER NOT NULL DEFAULT 0,
      model_effort TEXT,
      model_context_length TEXT,
      last_conversation_id_map TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      push_to_wechat INTEGER NOT NULL DEFAULT 0,
      permission_mode TEXT NOT NULL DEFAULT '',
      user_id TEXT
    )`);
  }
  const db = {
    async all(sql, params = []) {
      return raw.prepare(sql).all(...params).map(row => ({ ...row }));
    },
    async transaction(statements) {
      raw.exec('BEGIN');
      try {
        for (const statement of statements) raw.prepare(statement.sql).run(...statement.params);
        raw.exec('COMMIT');
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, raw, dir, file };
}

function makeRow(overrides = {}) {
  return {
    id: 'task-a', name: '每日 AI 新闻推送', prompt: '关注当天 AI 领域的重要动态',
    status: 'ACTIVE', schedule_type: 'recurring', next_run_at: LATER, last_run_at: null,
    cwds: '[]', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30', scheduled_at: null,
    valid_from: null, valid_until: null, skills_json: '[]', model_id: null,
    model_is_thinking: 0, model_effort: null, model_context_length: null,
    last_conversation_id_map: '{}', created_at: 1000, updated_at: 1000,
    push_to_wechat: 0, permission_mode: 'fullAccess', user_id: UID_A,
    ...overrides,
  };
}

function insertRow(raw, row) {
  raw.prepare(`INSERT INTO automations (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
    .run(...COLUMNS.map(column => row[column]));
}

function createEngine(fixture, options = {}) {
  return createOfficialAutomationSync({
    dataDir: fixture.dir,
    db: fixture.db,
    now: () => NOW,
    idFactory: () => 'cccccccc-3333-4333-8333-333333333333',
    getAccountUids: () => [UID_A, UID_B],
    getScope: () => options.scope || 'per-account',
  });
}

test('CodeDaddy 的独立任务库能被识别，缺表时如实返回不支持', async () => {
  const fixture = openCodeBuddyDatabase();
  insertRow(fixture.raw, makeRow());
  const engine = createEngine(fixture);
  assert.equal(await engine.supports(), true, 'user_id 表必须被识别为可用的官方任务库');

  const empty = openCodeBuddyDatabase({ createTable: false });
  const missing = createEngine(empty);
  assert.equal(await missing.supports(), false, '没有 automations 表时必须返回不支持，不能抛出');
  fixture.raw.close();
  empty.raw.close();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
  fs.rmSync(empty.dir, { recursive: true, force: true });
});

test('切号同步会在 user_id 表里复制副本，不写入该产品不存在的列', async () => {
  const fixture = openCodeBuddyDatabase();
  insertRow(fixture.raw, makeRow());
  const engine = createEngine(fixture);
  const result = await engine(UID_A, UID_B);
  assert.equal(result.copied, 1, '目标账号必须得到一份副本');

  const rows = fixture.raw.prepare('SELECT * FROM automations WHERE user_id = ?').all(UID_B);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, '每日 AI 新闻推送');
  assert.equal(rows[0].rrule, 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30');
  assert.equal(rows[0].permission_mode, 'fullAccess');
  assert.equal(rows[0].id, 'cccccccc-3333-4333-8333-333333333333');
  fixture.raw.close();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

test('CodeDaddy 定义列 model_effort / model_context_length 会复制并参与更新，本地索引列不同步', async () => {
  const fixture = openCodeBuddyDatabase();
  insertRow(fixture.raw, makeRow({
    model_effort: 'high',
    model_context_length: '200000',
    last_conversation_id_map: '{"local-a":"conv-a"}',
  }));
  const engine = createEngine(fixture);
  const first = await engine(UID_A, UID_B);
  assert.equal(first.copied, 1);
  const copied = fixture.raw.prepare('SELECT * FROM automations WHERE user_id = ?').get(UID_B);
  assert.equal(copied.model_effort, 'high', '非空 model_effort 必须原样复制');
  assert.equal(copied.model_context_length, '200000', '非空 model_context_length 必须原样复制');
  assert.equal(copied.last_conversation_id_map, '{}', '本地会话索引列不能随任务定义复制');

  // 目标账号本地索引独立保留；源账号修改模型参数后，同步要更新目标副本。
  fixture.raw.prepare('UPDATE automations SET last_conversation_id_map = ? WHERE user_id = ?')
    .run('{"local-b":"conv-b"}', UID_B);
  fixture.raw.prepare('UPDATE automations SET model_effort = ?, updated_at = ? WHERE user_id = ?')
    .run('low', 2000, UID_A);
  const second = await engine(UID_A, UID_B);
  assert.equal(second.updated, 1, '模型参数变化必须被指纹识别并更新目标副本');
  const updated = fixture.raw.prepare('SELECT * FROM automations WHERE user_id = ?').get(UID_B);
  assert.equal(updated.model_effort, 'low');
  assert.equal(updated.last_conversation_id_map, '{"local-b":"conv-b"}', '同步更新不能覆盖本地索引列');
  fixture.raw.close();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

test('任务列表按同步组合并两个账号的副本', async () => {
  const fixture = openCodeBuddyDatabase();
  insertRow(fixture.raw, makeRow());
  const engine = createEngine(fixture);
  await engine(UID_A, UID_B);
  const listed = await engine.list(UID_B);
  assert.equal(listed.groups.length, 1, '同一任务的两个账号副本只能算一组');
  const group = listed.groups[0];
  assert.equal(group.name, '每日 AI 新闻推送');
  assert.deepEqual(group.accounts.map(account => account.uid).sort(), [UID_A, UID_B].sort());
  assert.equal(group.scope, 'per-account');
  fixture.raw.close();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

test('执行范围改成就跑一次时会推齐 next_run_at，删除走物理删除', async () => {
  const fixture = openCodeBuddyDatabase();
  insertRow(fixture.raw, makeRow());
  const engine = createEngine(fixture);
  await engine(UID_A, UID_B);
  // 再补一个更靠后的槽位，验证共享执行时两个账号不会被各跑一次。
  fixture.raw.prepare('UPDATE automations SET next_run_at = ? WHERE user_id = ?').run(NOW + 86400000, UID_B);

  const listed = await engine.list(UID_A);
  await engine.setGroupScope(listed.groups[0].id, 'once', UID_A);
  const slots = fixture.raw.prepare('SELECT DISTINCT next_run_at FROM automations').all().map(row => row.next_run_at);
  assert.deepEqual(slots, [NOW + 86400000], '共享执行只能留一个水位，否则两个账号各跑一次');

  const removed = await engine.removeGroup(listed.groups[0].id, UID_A);
  assert.equal(removed.deleted, 2);
  const left = fixture.raw.prepare('SELECT COUNT(*) AS n FROM automations').get();
  assert.equal(left.n, 0, '没有 deleted_at 的表必须物理删除，否则任务会残留在官方列表里');
  fixture.raw.close();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});
