'use strict';

// #62 官方定时任务「错过」标注、补跑与对齐日志的回归。
// 用真实 SQLite 跑引擎：错过判定必须基于宿主数据库里的执行槽位，
// 补跑只能改 next_run_at（共享执行只推一份），对齐写入必须留下可追溯的日志。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync, MISSED_GRACE_MS, lastScheduledSlot, stampText } = require('../official-automation-sync.js');

const NOW = new Date(2026, 11, 15, 10, 0, 0, 0).getTime();
const TODAY_SLOT = new Date(2026, 11, 15, 9, 0, 0, 0).getTime();
const YESTERDAY_SLOT = new Date(2026, 11, 14, 9, 0, 0, 0).getTime();
const UID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const UID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const COLUMNS = [
  'id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at',
  'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'skills_json',
  'model_id', 'model_is_thinking', 'created_at', 'updated_at', 'user_id',
];

function openDatabase(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-automation-missed-'));
  const raw = new DatabaseSync(path.join(dir, 'automations.db'));
  raw.exec(`CREATE TABLE automations (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
    schedule_type TEXT NOT NULL DEFAULT 'recurring', next_run_at INTEGER, last_run_at INTEGER,
    cwds TEXT NOT NULL DEFAULT '[]', rrule TEXT NOT NULL DEFAULT '', scheduled_at TEXT,
    valid_from TEXT, valid_until TEXT, skills_json TEXT NOT NULL DEFAULT '[]', model_id TEXT,
    model_is_thinking INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, user_id TEXT
  )`);
  if (options.runtimeTable || options.runtimeColumns) {
    const columns = options.runtimeColumns || ['automation_id', 'running', 'last_run_at'];
    raw.exec('CREATE TABLE automation_runtime_state (' +
      columns.map(column => `${column} ${column === 'running' ? 'INTEGER' : 'TEXT'}`).join(', ') + ')');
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
  return { dir, raw, db };
}

function row(overrides = {}) {
  return {
    id: 'task-a', name: '每日 AI 新闻推送', prompt: '关注当天 AI 领域的重要动态',
    status: 'ACTIVE', schedule_type: 'recurring', next_run_at: NOW, last_run_at: null,
    cwds: '[]', rrule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0', scheduled_at: null,
    valid_from: null, valid_until: null, skills_json: '[]', model_id: null,
    model_is_thinking: 0, created_at: 1000, updated_at: 1000, user_id: UID_A,
    ...overrides,
  };
}

function insert(raw, value) {
  raw.prepare(`INSERT INTO automations (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
    .run(...COLUMNS.map(column => value[column]));
}

function engineFor(fixture, options = {}) {
  const logs = [];
  const engine = createOfficialAutomationSync({
    dataDir: fixture.dir,
    db: fixture.db,
    now: () => NOW,
    idFactory: () => 'cccccccc-3333-4333-8333-333333333333',
    getAccountUids: () => options.accounts || [UID_A, UID_B],
    getScope: () => options.scope || 'per-account',
    log: (message) => logs.push(message),
  });
  engine.logs = logs;
  return engine;
}

function cleanup(fixture) {
  try { fixture.raw.close(); } catch (_) {}
  fs.rmSync(fixture.dir, { recursive: true, force: true });
}

test('执行槽位过去超过宽限期才算已错过，刚过去几十秒不算', async () => {
  const fixture = openDatabase();
  insert(fixture.raw, row({ id: 'task-late', name: '错过很久', next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  insert(fixture.raw, row({ id: 'task-recent', name: '刚过一点', next_run_at: NOW - 30 * 1000 }));
  const engine = engineFor(fixture);
  const listed = await engine.list(UID_A);
  const byName = Object.fromEntries(listed.groups.map(group => [group.name, group]));
  assert.equal(byName['错过很久'].missed, true, '槽位过去超过宽限期必须标已错过');
  assert.equal(byName['刚过一点'].missed, false, '宽限期内的延迟交给宿主调度器，不算错过');
  cleanup(fixture);
});

test('任务正在执行时不标已错过', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  insert(fixture.raw, row({ next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running) VALUES (?, 1)').run('task-a');
  const engine = engineFor(fixture);
  const listed = await engine.list(UID_A);
  assert.equal(listed.groups[0].running, true);
  assert.equal(listed.groups[0].missed, false, '正在跑的任务不能同时标成错过');
  cleanup(fixture);
});

test('共享执行补跑只推一份副本，避免所有账号一起补跑', async () => {
  const fixture = openDatabase();
  insert(fixture.raw, row({ id: 'task-a', user_id: UID_A, next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  insert(fixture.raw, row({ id: 'task-a-copy', user_id: UID_B, next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  const engine = engineFor(fixture, { scope: 'once' });
  const listed = await engine.list(UID_A);
  const groupId = listed.groups[0].id;
  const result = await engine.runNow(groupId, UID_A);
  assert.equal(result.updated, 1, '共享执行只允许一份副本补跑');
  const pushed = fixture.raw.prepare('SELECT id FROM automations WHERE next_run_at = ?').all(NOW);
  assert.equal(pushed.length, 1, '只有一份副本的执行时间被改到现在');
  const after = await engine.list(UID_A);
  assert.equal(after.groups[0].missed, false, '补跑后不再显示已错过');
  assert.equal(engine.logs.some(line => line.includes('手动补跑')), true, '补跑必须留日志');
  cleanup(fixture);
});

test('共享执行补跑优先当前登录账号副本，即使另一账号副本更新', async () => {
  const fixture = openDatabase();
  insert(fixture.raw, row({ id: 'task-a', user_id: UID_A, updated_at: 1000, next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  insert(fixture.raw, row({ id: 'task-a-copy', user_id: UID_B, updated_at: 5000, next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  const engine = engineFor(fixture, { scope: 'once' });
  const listed = await engine.list(UID_A);
  const result = await engine.runNow(listed.groups[0].id, UID_A);
  assert.equal(result.updated, 1);
  const pushed = fixture.raw.prepare('SELECT id, user_id FROM automations WHERE next_run_at = ?').all(NOW);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].user_id, UID_A, '补跑必须落到当前登录账号的副本');
  assert.equal(pushed[0].id, 'task-a');
  cleanup(fixture);
});

test('每账号各执行一次时补跑逐份推齐', async () => {
  const fixture = openDatabase();
  insert(fixture.raw, row({ id: 'task-a', user_id: UID_A, next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  insert(fixture.raw, row({ id: 'task-a-copy', user_id: UID_B, next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  const engine = engineFor(fixture, { scope: 'per-account' });
  const listed = await engine.list(UID_A);
  const result = await engine.runNow(listed.groups[0].id, UID_A);
  assert.equal(result.updated, 2);
  const pushed = fixture.raw.prepare('SELECT id FROM automations WHERE next_run_at = ?').all(NOW);
  assert.equal(pushed.length, 2);
  cleanup(fixture);
});

test('共享执行对齐会写清任务、账号与旧新槽位', async () => {
  const fixture = openDatabase();
  const early = NOW + 60 * 60 * 1000;
  const late = NOW + 3 * 60 * 60 * 1000;
  insert(fixture.raw, row({ id: 'task-a', user_id: UID_A, next_run_at: late }));
  insert(fixture.raw, row({ id: 'task-a-copy', user_id: UID_B, next_run_at: early }));
  const engine = engineFor(fixture, { scope: 'once' });
  const result = await engine.align(UID_A);
  assert.equal(result.aligned, 1, '落后的副本必须被推齐');
  const line = engine.logs.find(item => item.includes('共享执行对齐'));
  assert.ok(line, '对齐必须写日志');
  assert.ok(line.includes('每日 AI 新闻推送'), '日志要带任务名');
  assert.ok(line.includes(UID_B), '日志要带被改动的账号');
  assert.ok(line.includes(stampText(early)) && line.includes(stampText(late)), '日志要带旧值和新值');
  assert.ok(line.includes(`${UID_B} ${stampText(early)}`), '账号与时间之间必须有空格');
  cleanup(fixture);
});

test('RRULE 推导最近槽位：只承认能无歧义展开的写法', () => {
  assert.equal(lastScheduledSlot('FREQ=DAILY;BYHOUR=9;BYMINUTE=0', NOW), TODAY_SLOT);
  assert.equal(lastScheduledSlot('FREQ=DAILY;BYHOUR=20;BYMINUTE=0', NOW), TODAY_SLOT - 13 * 60 * 60 * 1000);
  const today = new Date(NOW);
  const mondayOffset = (today.getDay() + 6) % 7;
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - mondayOffset, 9, 0, 0, 0).getTime();
  assert.equal(lastScheduledSlot('FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0', NOW), monday);
  assert.equal(lastScheduledSlot('FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0', NOW), new Date(today.getFullYear(), today.getMonth(), 1, 9, 0, 0, 0).getTime());
  // 展开有歧义或缺少必填项时不猜，避免误标。
  assert.equal(lastScheduledSlot('FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0', NOW), null);
  assert.equal(lastScheduledSlot('FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0', NOW), null);
  assert.equal(lastScheduledSlot('FREQ=MONTHLY;BYHOUR=9;BYMINUTE=0', NOW), null);
  assert.equal(lastScheduledSlot('', NOW), null);
});

test('宿主把执行时间推到下一天但没跑时也要标已错过', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  // 对应 #62 现象二：next_run_at 已变成明天 09:00，今天 09:00 没有运行记录。
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', YESTERDAY_SLOT);
  const listed = await engineFor(fixture).list(UID_A);
  assert.equal(listed.groups[0].missed, true, '槽位被推到未来也要标出漏跑的那一次');
  assert.equal(listed.groups[0].missedAt, TODAY_SLOT, '错过的时间应是今天 09:00 这个槽位');
  cleanup(fixture);
});

test('当天已经跑过不标已错过，没有运行记录时也不凭空标', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', TODAY_SLOT + 5000);
  let listed = await engineFor(fixture).list(UID_A);
  assert.equal(listed.groups[0].missed, false, '刚跑过的任务不能标成错过');
  fixture.raw.prepare('UPDATE automation_runtime_state SET last_run_at = NULL').run();
  listed = await engineFor(fixture).list(UID_A);
  assert.equal(listed.groups[0].missed, false, '从未运行过的任务不能凭空标成错过');
  cleanup(fixture);
});

test('带 INTERVAL 的任务即使很久没跑也不误标错过', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', YESTERDAY_SLOT - 24 * 60 * 60 * 1000);
  const listed = await engineFor(fixture).list(UID_A);
  assert.equal(listed.groups[0].missed, false, '隔天执行的任务不能被当成每天漏跑');
  cleanup(fixture);
});

test('对齐核对会回填 automations.last_run_at，且只增不减', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  // 宿主只更新运行时状态表，automations.last_run_at 一直是空值；另一个副本已经
  // 有比运行时状态更新的时间，回填不能把它改回去。
  insert(fixture.raw, row({ id: 'empty-col', name: '空值任务', prompt: '空值副本的提示词', last_run_at: null }));
  insert(fixture.raw, row({ id: 'newer-col', name: '已有值任务', prompt: '已有值副本的提示词', last_run_at: TODAY_SLOT + 60 * 1000 }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('empty-col', YESTERDAY_SLOT);
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('newer-col', YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const result = await engine.align(UID_A);
  assert.equal(result.lastRunFilled, 1, '只有空值那份需要回填');
  const rows = fixture.raw.prepare('SELECT id, last_run_at FROM automations ORDER BY id').all();
  assert.equal(rows.find(item => item.id === 'empty-col').last_run_at, YESTERDAY_SLOT, '空值要回填成运行时状态的时间');
  assert.equal(rows.find(item => item.id === 'newer-col').last_run_at, TODAY_SLOT + 60 * 1000, '已有的更新值不能被覆盖');
  assert.ok(engine.logs.some(line => line.includes('回填最近运行时间')), '回填要留下日志');
  cleanup(fixture);
});

test('槽位被跳过时写一条漏跑台账，同一槽位不重复记', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  // 对应 #62 现象二：next_run_at 已是明天，今天 09:00 没有任何运行记录。
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const first = await engine.align(UID_A);
  assert.equal(first.missed, 1, '跳过的槽位要记一次漏跑');
  assert.ok(engine.logs.some(line => line.includes('漏跑 1 次') && line.includes('没有运行记录')), '漏跑台账要写进日志');
  const second = await engine.align(UID_A);
  assert.equal(second.missed, 0, '同一个槽位不能每轮重复记');
  const mappingFile = path.join(fixture.dir, 'official-automation-sync.json');
  const saved = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
  assert.ok(Object.values(saved.__syncState.missedNotices).includes(TODAY_SLOT), '漏跑过的槽位要持久化，重启后不重复报');
  cleanup(fixture);
});

test('超时文本按本地时间生成，方便和面板显示对照', () => {
  assert.equal(stampText(null), '无');
  assert.equal(stampText(0), '无', '0 时间戳不能显示成 1970 年');
  assert.equal(stampText(-1), '无');
  assert.equal(stampText(undefined), '无');
  assert.match(stampText(NOW), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('修改定时规则或有效期后，不把旧规则或有效期外的槽位误标为已错过', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  // 今天 09:00 的槽位在任务修改时间（09:30）之前：属于旧规则，不能算错过。
  insert(fixture.raw, row({
    id: 'edited-after-slot', name: '改规则的任务', prompt: '改规则',
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    updated_at: TODAY_SLOT + 30 * 60 * 1000,
  }));
  // 有效期今天 08:00 截止，09:00 槽位不在有效期内。
  insert(fixture.raw, row({
    id: 'expired-before-slot', name: '已过期任务', prompt: '过期',
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    valid_until: new Date(2026, 11, 15, 8, 0, 0, 0).toISOString(),
  }));
  // 有效期今天 09:30 才开始，09:00 槽位同样不在有效期内。
  insert(fixture.raw, row({
    id: 'starts-after-slot', name: '未生效任务', prompt: '未生效',
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    valid_from: new Date(2026, 11, 15, 9, 30, 0, 0).toISOString(),
  }));
  for (const id of ['edited-after-slot', 'expired-before-slot', 'starts-after-slot']) {
    fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
      .run(id, YESTERDAY_SLOT);
  }
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const listed = await engine.list(UID_A);
  for (const group of listed.groups) {
    assert.equal(group.missed, false, group.name + ' 不应被标为已错过');
  }
  const aligned = await engine.align(UID_A);
  assert.equal(aligned.missed, 0, '旧规则/有效期外的槽位不能写漏跑台账');
  cleanup(fixture);
});

test('旧库运行时状态表缺少 last_run_at 列时仍保留运行中状态', async () => {
  const fixture = openDatabase({ runtimeColumns: ['automation_id', 'running'] });
  insert(fixture.raw, row({ next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running) VALUES (?, 1)').run('task-a');
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const listed = await engine.list(UID_A);
  assert.equal(listed.groups[0].running, true, '缺列回退查询仍要读到运行中状态');
  assert.equal(listed.groups[0].accounts[0].running, true);
  assert.equal(listed.groups[0].missed, false, '运行中的任务不能标成错过');
  cleanup(fixture);
});

test('事务失败时不提前持久化漏跑台账，下次核对仍会重试', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', YESTERDAY_SLOT);
  let failNext = true;
  const flakyDb = {
    all: (...args) => fixture.db.all(...args),
    transaction: async (statements) => {
      if (failNext) {
        failNext = false;
        throw new Error('simulated transaction failure');
      }
      return fixture.db.transaction(statements);
    },
  };
  const logs = [];
  const engine = createOfficialAutomationSync({
    dataDir: fixture.dir,
    db: flakyDb,
    now: () => NOW,
    idFactory: () => 'cccccccc-3333-4333-8333-333333333333',
    getAccountUids: () => [UID_A],
    getScope: () => 'per-account',
    log: (message) => logs.push(message),
  });
  await assert.rejects(() => engine.align(UID_A), /simulated transaction failure/);
  const mappingFile = path.join(fixture.dir, 'official-automation-sync.json');
  const failed = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
  const failedNotices = (failed.__syncState && failed.__syncState.missedNotices) || {};
  assert.equal(Object.values(failedNotices).includes(TODAY_SLOT), false, '事务失败不能提前落盘漏跑通知');
  assert.equal(logs.some(line => line.includes('漏跑')), false, '事务失败不能写漏跑日志');

  const retried = await engine.align(UID_A);
  assert.equal(retried.missed, 1, '下一次核对必须重试并记录同一次漏跑');
  const saved = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
  assert.ok(Object.values(saved.__syncState.missedNotices).includes(TODAY_SLOT), '事务成功后漏跑台账才持久化');
  assert.ok(logs.some(line => line.includes('漏跑 1 次')));
  cleanup(fixture);
});


test('同一分组同一错过槽位只补跑一次，重复补跑被拒绝且不改库', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const listed = await engine.list(UID_A);
  assert.equal(listed.groups[0].missed, true, '跳过今天的槽位要标已错过');
  const groupId = listed.groups[0].id;
  const first = await engine.runNow(groupId, UID_A);
  assert.equal(first.manualRerun, true);
  assert.equal(first.missedSlot, TODAY_SLOT);
  assert.equal(first.manualRerunAt, NOW);
  const after = await engine.list(UID_A);
  assert.equal(after.groups[0].manualRerunAt, NOW, '补跑后列表要带补跑标记');
  assert.equal(after.groups[0].missed, true, '宿主还没跑时本次槽位仍算错过');
  assert.equal(after.groups[0].rerunBlocked, true, '同一槽位已补跑，按钮要拦住');
  await assert.rejects(
    () => engine.runNow(groupId, UID_A),
    (error) => {
      assert.equal(error.code, 'WBS_RERUN_ALREADY_DONE');
      assert.match(error.message, /同一周期只补跑一次/);
      return true;
    }
  );
  const pushed = fixture.raw.prepare('SELECT next_run_at FROM automations WHERE id = ?').get('task-a');
  assert.equal(pushed.next_run_at, NOW, '重复补跑不能再次改库');
  const mappingFile = path.join(fixture.dir, 'official-automation-sync.json');
  const saved = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
  assert.equal(saved.__syncState.manualReruns[groupId].slot, TODAY_SLOT, '补跑记录要按分组与槽位持久化');
  cleanup(fixture);
});

test('补跑事务失败时不持久化补跑标记，下一次还能重试', async () => {
  const fixture = openDatabase({ runtimeTable: true });
  insert(fixture.raw, row({
    next_run_at: new Date(2026, 11, 16, 9, 0, 0, 0).getTime(),
    rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
  }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, 0, ?)')
    .run('task-a', YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const listed = await engine.list(UID_A);
  const groupId = listed.groups[0].id;
  const original = fixture.db.transaction;
  fixture.db.transaction = async () => { throw new Error('写库失败'); };
  await assert.rejects(() => engine.runNow(groupId, UID_A), /写库失败/);
  fixture.db.transaction = original;
  const mappingFile = path.join(fixture.dir, 'official-automation-sync.json');
  const saved = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
  const reruns = (saved.__syncState && saved.__syncState.manualReruns) || {};
  assert.equal(reruns[groupId], undefined, '事务失败不能留下已补跑记录');
  const retried = await engine.runNow(groupId, UID_A);
  assert.equal(retried.manualRerun, true);
  cleanup(fixture);
});

test('补跑去重错误码在 daemon 路由映射为 409', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8');
  assert.match(daemon, /error\.code === 'WBS_RERUN_ALREADY_DONE' \? 409 : 400/);
});
