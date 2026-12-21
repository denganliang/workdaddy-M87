'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ops = require('../session-ops.js');
const quarantine = require('../session-quarantine.js');

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-ops-' + label + '-'));
  return dir;
}

// 模拟：写 COMMITTED 日志失败（rename 目标失败）且旧日志清理失败（rm 失败）。
function commitFailureFixture(label) {
  const dir = tempDir(label);
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  op.beginApply();
  op.recordRows('sessions', [{ id: 's1' }]);
  const journalFile = path.join(ops.opsDir(dir), 'op-' + op.id + '.json');
  const originalRename = fs.renameSync;
  const originalRm = fs.rmSync;
  fs.renameSync = function patchedRename(from, to) {
    if (path.resolve(String(to)) === path.resolve(journalFile)) {
      const error = new Error('simulated journal write failure');
      error.code = 'EIO';
      throw error;
    }
    return originalRename.apply(fs, arguments);
  };
  fs.rmSync = function patchedRm(target, options) {
    if (path.resolve(String(target)) === path.resolve(journalFile)) {
      const error = new Error('simulated journal remove failure');
      error.code = 'EBUSY';
      throw error;
    }
    return originalRm.call(fs, target, options);
  };
  let result;
  try {
    result = op.commit();
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync = originalRm;
  }
  return { dir, op, journalFile, result };
}

test('预检：缺列时拒绝执行并点名缺哪一列', async () => {
  const query = async (sql) => (sql.includes('sessions')
    ? [{ name: 'id' }, { name: 'user_id' }]
    : []);
  const bad = await ops.checkTableColumns(query, 'sessions', ['id', 'space_id']);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /space_id/);
  const good = await ops.checkTableColumns(query, 'sessions', ['id', 'user_id']);
  assert.equal(good.ok, true);
  // 表都不存在（官方改名/删除）必须报「版本可能已变化」，不能当成空表放过。
  const missing = await ops.checkTableColumns(async () => [], 'spaces', ['id']);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /客户端版本可能已变化/);
});

test('预检：目标目录不可写时失败，可写时通过且不留临时文件', async () => {
  const dir = tempDir('writable');
  const missing = await ops.checkWritableDir(path.join(dir, 'sub'));
  assert.equal(missing.ok, false, '预检不能替代创建，目录不存在应失败');
  assert.equal(fs.existsSync(path.join(dir, 'sub')), false, '预检不能创建目录');
  fs.mkdirSync(path.join(dir, 'sub'));
  const ok = await ops.checkWritableDir(path.join(dir, 'sub'));
  assert.equal(ok.ok, true);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sub')), [], '预检后不能残留 probe 文件');
  // 用一个文件当目录，写临时文件必然失败。
  const file = path.join(dir, 'not-a-dir');
  fs.writeFileSync(file, 'x');
  const bad = await ops.checkWritableDir(file);
  assert.equal(bad.ok, false);
});

test('预检：恢复锁存在时所有写操作前置检查失败', async () => {
  const dir = tempDir('lock');
  assert.equal(ops.checkNoRecoveryLock(dir).ok, true);
  ops.writeRecovery(dir, { opId: 'op-12345678', kind: 'delete', error: '回滚未完成' });
  const blocked = ops.checkNoRecoveryLock(dir);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /回滚未完成/);
  ops.clearRecovery(dir);
  assert.equal(ops.checkNoRecoveryLock(dir).ok, true);
});

test('预检：多个检查全部跑到，报告第一处失败', async () => {
  const result = await ops.preflight([
    async () => ({ name: 'A', ok: true }),
    async () => ({ name: 'B', ok: false, error: '坏的' }),
    () => { throw new Error('抛错'); },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 2);
  assert.equal(result.failed[0].name, 'B');
  assert.equal(result.failed[1].ok, false);
});

test('提交后清掉日志；删除类保留隔离区给一次撤销机会', async () => {
  const dir = tempDir('commit');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除 2 个会话', retainMs: 24 * 3600 * 1000 });
  fs.mkdirSync(op.dir, { recursive: true });
  fs.writeFileSync(path.join(op.dir, 'moved.bin'), 'x');
  op.beginApply();
  op.recordRows('sessions', [{ id: 's1', user_id: 'u1' }]);
  const result = op.commit();
  assert.equal(result.ok, true);
  assert.equal(ops.listJournals(dir).length, 0, '提交后不能留下未完成日志');
  const quarantine = path.join(ops.opsDir(dir), 'quarantine', op.id);
  assert.equal(fs.existsSync(quarantine), true, '删除类要保留隔离区');
  const kept = ops.pruneQuarantine(dir, { retainMs: 24 * 3600 * 1000 });
  assert.equal(kept.kept, 1);
  // 保留期过了，下一次清理就删掉。
  const pruned = ops.pruneQuarantine(dir, { retainMs: 24 * 3600 * 1000, now: Date.now() + 25 * 3600 * 1000 });
  assert.equal(pruned.removed, 1);
  assert.equal(fs.existsSync(quarantine), false);
});

test('非删除操作提交即清隔离区，不占磁盘', () => {
  const dir = tempDir('commit-sync');
  const op = ops.createOperation({ dataDir: dir, kind: 'sync', title: '同步会话' });
  fs.mkdirSync(op.dir, { recursive: true });
  fs.writeFileSync(path.join(op.dir, 'tmp.bin'), 'x');
  op.beginApply();
  op.commit();
  assert.equal(fs.existsSync(op.dir), false);
  assert.equal(fs.existsSync(ops.lastDeletePath(dir)), false);
});

test('回滚按逆序执行：先删新建、再恢复行、最后把文件搬回', async () => {
  const dir = tempDir('rollback');
  const order = [];
  const op = ops.createOperation({ dataDir: dir, kind: 'sync', title: '工作区同步' });
  op.beginApply();
  op.recordRows('sessions', [{ id: 'old-1', user_id: 'u1', title: '旧会话' }]);
  op.recordCreated('sessions', 'new-1', true);
  await op.stageSessionFiles('old-1', async (id, target) => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'x.jsonl'), 'body');
    return ['projects/p/x.jsonl'];
  });
  const result = await op.rollback({
    removeCreated: async (table, id) => { order.push('created:' + table + ':' + id); },
    removeSessionFiles: async (id) => { order.push('files:' + id); },
    deleteRows: async (table, rows) => { order.push('rows:' + table + ':' + rows.length); },
    restoreFiles: async (id, from) => {
      order.push('restore:' + id);
      assert.equal(fs.existsSync(path.join(from, 'x.jsonl')), true, '回滚时隔离区文件必须还在');
      fs.rmSync(from, { recursive: true, force: true });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['restore:old-1', 'created:sessions:new-1', 'files:new-1', 'rows:sessions:1']);
  assert.equal(ops.listJournals(dir).length, 0);
  assert.equal(ops.readRecovery(dir), null);
});

test('回滚失败落恢复锁，日志保留且不再继续后面的步骤', async () => {
  const dir = tempDir('rollback-fail');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除工作区' });
  op.beginApply();
  op.recordRows('sessions', [{ id: 's1' }]);
  op.recordCreated('sessions', 'new-1', false);
  const result = await op.rollback({
    removeCreated: async () => { throw new Error('数据库被官方客户端占用'); },
    deleteRows: async () => { throw new Error('不该走到这里'); },
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0].error, /占用/);
  const lock = ops.readRecovery(dir);
  assert.ok(lock);
  assert.match(lock.error, /回滚未完成/);
  const pending = ops.listJournals(dir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].stage, ops.STAGES.RECOVERY_REQUIRED);
});

test('启动检查：APPLYING 日志进入恢复状态，空 PREPARED 直接清掉', () => {
  const dir = tempDir('inspect');
  const active = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  active.beginApply();
  active.recordRows('sessions', [{ id: 's1' }]);
  const empty = ops.createOperation({ dataDir: dir, kind: 'sync', title: '同步' });
  const inspection = ops.inspectPending(dir);
  assert.equal(inspection.pending.length, 1);
  assert.equal(inspection.pending[0].id, active.id);
  assert.ok(ops.readRecovery(dir));
  const remaining = ops.listJournals(dir).map((journal) => journal.id);
  assert.equal(remaining.includes(empty.id), false, '没有步骤的 PREPARED 是备份前退出，直接清掉');
});

test('启动检查：带步骤的 PREPARED 也进入恢复并转为 RECOVERY_REQUIRED', () => {
  const dir = tempDir('inspect-prepared');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  op.recordRows('sessions', [{ id: 's1' }]);
  assert.equal(op.journal().stage, ops.STAGES.PREPARED);
  const inspection = ops.inspectPending(dir);
  assert.equal(inspection.pending.length, 1, '带步骤的 PREPARED 必须进入恢复流程');
  assert.equal(inspection.pending[0].id, op.id);
  assert.equal(inspection.pending[0].stage, ops.STAGES.RECOVERY_REQUIRED);
  const lock = ops.readRecovery(dir);
  assert.ok(lock);
  assert.equal(lock.opId, op.id);
  assert.equal(lock.stage, ops.STAGES.RECOVERY_REQUIRED, '恢复锁里的 stage 必须与落盘日志一致');
  assert.equal(inspection.recovery.stage, ops.STAGES.RECOVERY_REQUIRED);
  assert.equal(ops.listJournals(dir)[0].stage, ops.STAGES.RECOVERY_REQUIRED);
});

test('隔离搬运前先落 files-out 日志，搬运中断后回滚能搬回文件', async () => {
  const dir = tempDir('stage-persist');
  const dataRoot = tempDir('stage-restore');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  op.beginApply();
  await assert.rejects(
    () => op.stageSessionFiles('s1', async (id, target) => {
      const persisted = ops.listJournals(dir);
      assert.equal(persisted.length, 1);
      const entry = persisted[0].entries.find((item) => item.t === 'files-out' && item.id === 's1');
      assert.ok(entry, '移动文件前必须先持久化 files-out');
      assert.equal(entry.dir, target);
      fs.mkdirSync(path.join(target, 'projects', 'p1'), { recursive: true });
      fs.writeFileSync(path.join(target, 'projects', 'p1', 's1.jsonl'), 'body');
      throw new Error('搬运中断');
    }),
    /搬运中断/
  );
  const journals = ops.listJournals(dir);
  assert.equal(journals.length, 1);
  assert.equal(journals[0].entries[0].t, 'files-out');
  const result = await op.rollback({
    restoreFiles: (id, from) => {
      assert.equal(id, 's1');
      const restored = quarantine.restoreQuarantinedFiles(from, dataRoot);
      if (restored.failed) throw new Error('隔离区搬回失败');
    },
  });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 's1.jsonl'), 'utf8'), 'body');
});

test('提交后的清理失败不抛错也不掩盖提交结果', () => {
  const dir = tempDir('commit-cleanup');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除', retainMs: 3600000 });
  op.beginApply();
  op.recordRows('sessions', [{ id: 's1' }]);
  const lastDeleteName = path.basename(ops.lastDeletePath(dir));
  const originalRename = fs.renameSync;
  fs.renameSync = function patchedRename(from, to) {
    if (path.basename(String(to)) === lastDeleteName) {
      const error = new Error('simulated last-delete failure');
      error.code = 'EIO';
      throw error;
    }
    return originalRename.apply(fs, arguments);
  };
  let result;
  try {
    result = op.commit();
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(result.ok, true, 'commit 已经完成数据库提交，清理失败不能抛错');
  assert.equal(result.warnings.length > 0, true, '清理失败要记录在返回值里');
  assert.equal(ops.listJournals(dir).length, 0, '提交后日志仍要清掉');
});

test('写提交日志失败且旧日志清理失败时，启动检查不会回滚已提交数据', async () => {
  const { dir, journalFile, result } = commitFailureFixture('commit-journal-fail');
  assert.equal(result.ok, true, '提交已经生效，日志失败不能抛错');
  assert.equal(result.journalPending, true);
  assert.equal(fs.existsSync(journalFile), true, '模拟场景：旧日志仍在磁盘');
  assert.equal(ops.readRecovery(dir), null);
  const inspection = ops.inspectPending(dir);
  assert.equal(inspection.pending.length, 0, '已提交事务不得进入待恢复');
  assert.equal(ops.readRecovery(dir), null, '已提交事务不得落恢复锁');
  assert.equal(fs.existsSync(journalFile), false, '残留的旧日志应被清理');
  let rolledBack = false;
  const recovery = await ops.recoverOperation(dir, {
    deleteRows: async () => { rolledBack = true; },
  });
  assert.equal(recovery.ok, true);
  assert.equal(rolledBack, false, '已提交事务不能被回滚');
});

test('指定 opId 已提交时恢复操作只清理日志并拒绝回滚', async () => {
  const { dir, op, journalFile } = commitFailureFixture('recover-committed');
  assert.equal(fs.existsSync(journalFile), true);
  let rolledBack = false;
  const result = await ops.recoverOperation(dir, {
    deleteRows: async () => { rolledBack = true; },
  }, op.id);
  assert.equal(result.ok, true);
  assert.equal(result.skippedCommitted, true);
  assert.equal(result.recovered, false);
  assert.equal(rolledBack, false, '已提交事务不能被回滚');
  assert.equal(fs.existsSync(journalFile), false, '已提交事务的残留日志应被清理');
  assert.equal(ops.readRecovery(dir), null);
});

test('rollbackJournal 遇到已提交事务直接拒绝回滚', async () => {
  const { dir, journalFile } = commitFailureFixture('rollback-committed');
  const journals = ops.listJournals(dir);
  assert.equal(journals.length, 1);
  let rolledBack = false;
  const result = await ops.rollbackJournal(dir, journals[0], {
    deleteRows: async () => { rolledBack = true; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.skippedCommitted, true);
  assert.equal(rolledBack, false, '磁盘上的旧 APPLYING 日志不能覆盖提交标记');
  assert.equal(fs.existsSync(journalFile), false);
  assert.equal(ops.readRecovery(dir), null);
});

test('恢复锁文件损坏时 fail-closed 视为锁定且读取路径不建目录', () => {
  const dir = tempDir('corrupt-lock');
  assert.equal(ops.readRecovery(dir), null);
  assert.equal(fs.existsSync(ops.opsDir(dir)), false, '读取锁不应创建会话操作目录');
  assert.equal(ops.checkNoRecoveryLock(dir).ok, true);
  assert.equal(fs.existsSync(ops.opsDir(dir)), false, '预检读取不应创建会话操作目录');
  fs.mkdirSync(ops.opsDir(dir), { recursive: true });
  fs.writeFileSync(path.join(ops.opsDir(dir), 'recovery.json'), '{broken');
  const lock = ops.readRecovery(dir);
  assert.ok(lock && lock.corrupted, '损坏的恢复锁不能当成无锁');
  const blocked = ops.checkNoRecoveryLock(dir);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /锁定/);
});

test('损坏操作日志显式报错并 fail-closed 挡住写入', () => {
  const dir = tempDir('corrupt-journal');
  fs.mkdirSync(ops.opsDir(dir), { recursive: true });
  fs.writeFileSync(path.join(ops.opsDir(dir), 'op-12345678-abcd.json'), '{oops');
  assert.throws(() => ops.listJournals(dir), /损坏或不可读/);
  const blocked = ops.checkNoRecoveryLock(dir);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /日志/);
  const inspected = ops.inspectPending(dir);
  assert.equal(inspected.pending.length, 0);
  assert.ok(inspected.recovery, '损坏日志必须落恢复锁');
  assert.equal(inspected.errors.length, 1);
});

test('找不到指定日志时回退恢复下一份待处理日志；恢复失败时不清锁', async () => {
  const dir = tempDir('recover-missing');
  ops.writeRecovery(dir, { opId: '11111111-1111-1111-1111-111111111111', kind: 'delete' });
  const active = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  active.beginApply();
  active.recordRows('sessions', [{ id: 's1' }]);
  const failed = await ops.recoverOperation(dir, {
    deleteRows: async () => { throw new Error('仍被占用'); },
  }, '99999999-9999-9999-9999-999999999999');
  assert.equal(failed.ok, false);
  assert.ok(ops.readRecovery(dir), '回滚未完成时不能清锁');
  const retried = await ops.recoverOperation(dir, {
    deleteRows: async () => {},
  }, '99999999-9999-9999-9999-999999999999');
  assert.equal(retried.ok, true, '指定 opId 不存在时应回退恢复下一份 pending 日志');
  assert.equal(retried.opId, active.id);
  assert.equal(ops.readRecovery(dir), null);
  assert.equal(ops.listJournals(dir).length, 0);
});

test('启动检查：恢复锁指向不存在的日志且仍有 pending 时重建锁', () => {
  const dir = tempDir('inspect-stale-lock');
  ops.writeRecovery(dir, {
    opId: '11111111-1111-1111-1111-111111111111',
    kind: 'delete',
    stage: ops.STAGES.APPLYING,
    error: '旧锁',
  });
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  op.recordRows('sessions', [{ id: 's1' }]);
  const inspection = ops.inspectPending(dir);
  assert.equal(inspection.pending.length, 1);
  const lock = ops.readRecovery(dir);
  assert.equal(lock.opId, op.id, '锁内旧 opId 不存在时必须重建到当前 pending 日志');
  assert.equal(lock.stage, inspection.pending[0].stage);
  assert.equal(lock.stage, ops.STAGES.RECOVERY_REQUIRED);
});

test('多 journal 重试：回滚后恢复锁推进到下一份，不卡在已删除的旧 opId', async () => {
  const dir = tempDir('multi-recover');
  const first = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除 1' });
  first.beginApply();
  first.recordRows('sessions', [{ id: 's1' }]);
  const second = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除 2' });
  second.beginApply();
  second.recordRows('sessions', [{ id: 's2' }]);
  const inspection = ops.inspectPending(dir);
  assert.equal(inspection.pending.length, 2);
  const lockBefore = ops.readRecovery(dir);
  assert.ok(lockBefore && lockBefore.opId);
  const other = inspection.pending.find((journal) => journal.id !== lockBefore.opId);
  assert.ok(other, '两份待处理日志都要在 pending 中');
  const firstResult = await ops.recoverOperation(dir, { deleteRows: async () => {} }, lockBefore.opId);
  assert.equal(firstResult.ok, true);
  assert.equal(ops.listJournals(dir).some((journal) => journal.id === lockBefore.opId), false);
  const lockAfter = ops.readRecovery(dir);
  assert.ok(lockAfter, '还有待处理日志时恢复锁不能提前清除');
  assert.equal(lockAfter.opId, other.id, '恢复锁必须推进到下一份 pending 日志');
  const secondResult = await ops.recoverOperation(dir, { deleteRows: async () => {} }, lockAfter.opId);
  assert.equal(secondResult.ok, true);
  assert.equal(ops.readRecovery(dir), null);
  assert.equal(ops.listJournals(dir).length, 0);
});

test('隔离区目标已存在时校验内容：不一致报错保留源文件，一致才清理', () => {
  const root = tempDir('quarantine-mismatch');
  const dataRoot = path.join(root, 'data');
  const id = 'session-quarantine-1';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const source = path.join(project, id + '.jsonl');
  fs.writeFileSync(source, 'source-body');
  const dest = path.join(root, 'quarantine', 'op1', id);
  const destFile = path.join(dest, 'projects', 'p1', id + '.jsonl');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, 'short');
  assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest), /内容不一致/);
  assert.equal(fs.existsSync(source), true, '内容不一致必须保留源文件作为重试锚点');
  // 同尺寸不同内容也不能当成完整副本：只比 size 会误删源正文。
  fs.writeFileSync(destFile, 'other-body!');
  assert.equal(fs.statSync(destFile).size, fs.statSync(source).size);
  assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest), /内容不一致/);
  assert.equal(fs.existsSync(source), true, '同尺寸不同内容必须保留源文件');
  assert.equal(fs.readFileSync(destFile, 'utf8'), 'other-body!', '不一致时不能覆盖隔离区副本');
  fs.writeFileSync(destFile, 'source-body');
  const moved = quarantine.quarantineSessionFiles(dataRoot, id, dest);
  assert.equal(moved.length >= 1, true);
  assert.equal(fs.existsSync(source), false, '内容一致时源文件才可清理');
});

test('隔离区目录内文件同尺寸不同内容判为不一致并保留源文件', () => {
  const root = tempDir('quarantine-dir-mismatch');
  const dataRoot = path.join(root, 'data');
  const id = 'session-quarantine-3';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(path.join(project, id), { recursive: true });
  fs.writeFileSync(path.join(project, id, 'a.txt'), 'source-body');
  fs.writeFileSync(path.join(project, id, 'b.txt'), 'keep');
  const dest = path.join(root, 'quarantine', 'op3', id);
  const destDir = path.join(dest, 'projects', 'p1', id);
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, 'a.txt'), 'other-body!');
  fs.writeFileSync(path.join(destDir, 'b.txt'), 'keep');
  assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest), /内容不一致/);
  assert.equal(fs.existsSync(path.join(project, id, 'a.txt')), true, '目录内容不一致时源文件必须保留');
  fs.writeFileSync(path.join(destDir, 'a.txt'), 'source-body');
  const moved = quarantine.quarantineSessionFiles(dataRoot, id, dest);
  assert.equal(moved.length >= 1, true);
  assert.equal(fs.existsSync(path.join(project, id)), false, '目录内容一致时才清理源目录');
});

test('跨分区搬运源文件删除失败必须报错并保留锚点', () => {
  const root = tempDir('quarantine-exdev');
  const dataRoot = path.join(root, 'data');
  const id = 'session-quarantine-2';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const source = path.join(project, id + '.jsonl');
  fs.writeFileSync(source, 'body-content');
  const dest = path.join(root, 'quarantine', 'op2', id);
  const originalRename = fs.renameSync;
  const originalRm = fs.rmSync;
  fs.renameSync = function patchedRename(from, to) {
    if (path.resolve(String(from)) === path.resolve(source)) {
      const error = new Error('EXDEV');
      error.code = 'EXDEV';
      throw error;
    }
    return originalRename.apply(fs, arguments);
  };
  fs.rmSync = function patchedRm(target, options) {
    if (path.resolve(String(target)) === path.resolve(source)) {
      const error = new Error('EBUSY');
      error.code = 'EBUSY';
      throw error;
    }
    return originalRm.call(fs, target, options);
  };
  try {
    assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest), /EBUSY/);
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync = originalRm;
  }
  assert.equal(fs.existsSync(source), true, '源删除失败必须保留源文件');
  assert.equal(fs.existsSync(path.join(dest, 'projects', 'p1', id + '.jsonl')), true);
});

test('重试补偿可以清掉恢复锁', async () => {
  const dir = tempDir('recover');
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  op.beginApply();
  op.recordRows('sessions', [{ id: 's1' }]);
  await op.rollback({ deleteRows: async () => { throw new Error('暂时占用'); } });
  assert.ok(ops.readRecovery(dir));
  const retried = await ops.recoverOperation(dir, { deleteRows: async () => {} });
  assert.equal(retried.ok, true);
  assert.equal(ops.readRecovery(dir), null);
  assert.equal(ops.listJournals(dir).length, 0);
});

// ---- 工作区登记与导入整包回滚 ----
// 同步只复制会话行不会让目标账号认那是工作区：必须在目标账号名下补一条同目录
// 空间并把副本 space_id 指过去；本次新建的空间要能随导入失败一起回滚。
test('同步 / 导入在目标账号幂等登记工作区，失败时撤掉本次新建的空间', () => {
  const fs2 = require('node:fs');
  const path2 = require('node:path');
  const daemon = fs2.readFileSync(path2.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  // 幂等：目标账号同目录已有就复用，不重复插。
  const ensure = daemon.slice(daemon.indexOf('async function ensureAccountSpaceForWorkspace('), daemon.indexOf('async function assignSessionSpace('));
  assert.match(ensure, /find\(\(row\) => workspaceKeyOf\(row\.primary_folder_path\) === key\)/, '同目录必须复用已有空间');
  assert.match(ensure, /return \{ id: String\(hit\.id\), created: false \};/, '复用要标明不是本次新建');
  assert.match(ensure, /return \{ id, created: true \};/, '新建要标明可回滚');
  assert.match(ensure, /if \(codeBuddyFiles\) return null;/, 'CodeDaddy 没有 spaces 表，按目录分组');
  assert.match(daemon, /const space = await ensureAccountSpaceForWorkspace\(targetUid, src\.cwd\);/, '复制会话后要登记空间');
  assert.match(daemon, /await assignSessionSpace\(newId, space\.id\);/, '副本的 space_id 要指过去');
  // 导入整包失败时把本次新建的空间也删掉，不留空工作区。
  assert.match(daemon, /await insertCopiedSession\(record, ownerUid, newId, \{ createdSpaces \}\);/, '导入要收集本次新建的空间');
  assert.match(daemon, /await rollbackImportedSessions\(created, createdSpaces\);/, '回滚要把空间清单一起传下去');
  assert.match(daemon, /DELETE FROM spaces WHERE id = \?;/, '回滚要能删空间行');
});

test('daemon 接入会话操作恢复：启动自动补偿、接口可重试、回滚处理器完整', () => {
  const fs2 = require('node:fs');
  const path2 = require('node:path');
  const daemon = fs2.readFileSync(path2.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(daemon, /const pendingOps = sessionOps\.inspectPending\(DATA_DIR\);/, '启动期要检查未完成操作');
  assert.match(daemon, /retrySessionOperationRecovery\('startup'\)/, '启动期自动补偿');
  assert.match(daemon, /p === '\/api\/sessions\/recovery'[\s\S]{0,400}?retrySessionOperationRecovery\('manual'\)/, '提供手动重试补偿接口');
  const handlers = daemon.slice(daemon.indexOf('function sessionOpsRollbackHandlers()'), daemon.indexOf('async function retrySessionOperationRecovery'));
  assert.match(handlers, /removeCreated:/, '回滚要能删除本次新建的行');
  assert.match(handlers, /removeSessionFiles:/, '回滚要能删除本次新建的文件');
  assert.match(daemon, /createdSpaces: \(Array\.isArray\(createdSpaces\) \? createdSpaces : \[\]\)\.map\(String\)/, '导入回滚锁要记录可补偿清单');
});
