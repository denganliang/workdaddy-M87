'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const quarantine = require('../session-quarantine.js');
const ops = require('../session-ops.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-delete-' + label + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedSession(dataRoot, id) {
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, id + '.jsonl'), 'body');
  const sessionDir = path.join(dataRoot, 'workspace', 'sessions', id);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), '{}');
  return { project, sessionDir };
}

function withPatchedFs(patches, fn) {
  const originals = {};
  for (const key of Object.keys(patches)) originals[key] = fs[key];
  Object.assign(fs, patches);
  try {
    return fn();
  } finally {
    Object.assign(fs, originals);
  }
}

test('隔离搬运：skipLocked 跳过被占用文件继续搬其余文件，并上报 onSkip', (t) => {
  const dataRoot = path.join(tempDir(t, 'root'), 'data');
  const dest = path.join(tempDir(t, 'dest'), 'quarantine');
  const id = 'session-lock-0001';
  const { project, sessionDir } = seedSession(dataRoot, id);
  const locked = path.join(project, id + '.jsonl');
  const skipped = [];
  const originalRename = fs.renameSync;
  const moved = withPatchedFs({
    renameSync(from, to) {
      if (path.resolve(String(from)) === path.resolve(locked)) {
        const error = new Error('resource busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalRename.apply(fs, arguments);
    },
  }, () => quarantine.quarantineSessionFiles(dataRoot, id, dest, {
    skipLocked: true,
    onSkip: (info) => skipped.push(info),
  }));
  assert.equal(fs.existsSync(locked), true, '被占用文件留在原位交给延迟清理');
  assert.equal(fs.existsSync(sessionDir), false, '其余文件正常隔离');
  assert.equal(moved.some((relative) => relative.includes('workspace')), true);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].code, 'EBUSY');
  assert.equal(skipped[0].partial, false);
});

test('隔离搬运：默认（不传 skipLocked）保持严格，占用错误仍然抛出', (t) => {
  const dataRoot = path.join(tempDir(t, 'strict-root'), 'data');
  const dest = path.join(tempDir(t, 'strict-dest'), 'quarantine');
  const id = 'session-strict-0001';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const source = path.join(project, id + '.jsonl');
  fs.writeFileSync(source, 'body');
  const originalRename = fs.renameSync;
  withPatchedFs({
    renameSync(from) {
      if (path.resolve(String(from)) === path.resolve(source)) {
        const error = new Error('resource busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalRename.apply(fs, arguments);
    },
  }, () => {
    assert.throws(
      () => quarantine.quarantineSessionFiles(dataRoot, id, dest),
      (error) => error && error.code === 'EBUSY'
    );
  });
});

test('隔离搬运：检查后文件消失（ENOENT）按已不存在跳过；其它错误仍抛出回滚', (t) => {
  const dataRoot = path.join(tempDir(t, 'enoent-root'), 'data');
  const dest = path.join(tempDir(t, 'enoent-dest'), 'quarantine');
  const id = 'session-enoent-0001';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const source = path.join(project, id + '.jsonl');
  fs.writeFileSync(source, 'body');
  const originalRename = fs.renameSync;
  const enoent = withPatchedFs({
    renameSync(from) {
      if (path.resolve(String(from)) === path.resolve(source)) {
        const error = new Error('gone');
        error.code = 'ENOENT';
        throw error;
      }
      return originalRename.apply(fs, arguments);
    },
  }, () => quarantine.quarantineSessionFiles(dataRoot, id, dest, { skipLocked: true }));
  assert.deepEqual(enoent, [], '中途消失的会话不产生搬迁项也不报错');

  fs.writeFileSync(source, 'body');
  const eio = withPatchedFs({
    renameSync(from) {
      if (path.resolve(String(from)) === path.resolve(source)) {
        const error = new Error('io error');
        error.code = 'EIO';
        throw error;
      }
      return originalRename.apply(fs, arguments);
    },
  }, () => {
    assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest, { skipLocked: true }), /io error/);
  });
  assert.equal(eio, undefined);
});

test('隔离搬运：跨分区复制完成但删源被占用时仍算已隔离，并标记残留', (t) => {
  const dataRoot = path.join(tempDir(t, 'exdev-root'), 'data');
  const dest = path.join(tempDir(t, 'exdev-dest'), 'quarantine');
  const id = 'session-exdev-0001';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const source = path.join(project, id + '.jsonl');
  fs.writeFileSync(source, 'body');
  const skipped = [];
  const originalRename = fs.renameSync;
  const originalRm = fs.rmSync;
  const moved = withPatchedFs({
    renameSync(from, to) {
      if (path.resolve(String(from)) === path.resolve(source)) {
        const error = new Error('cross-device');
        error.code = 'EXDEV';
        throw error;
      }
      return originalRename.apply(fs, arguments);
    },
    rmSync(target, options) {
      if (path.resolve(String(target)) === path.resolve(source)) {
        const error = new Error('file busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalRm.call(fs, target, options);
    },
  }, () => quarantine.quarantineSessionFiles(dataRoot, id, dest, {
    skipLocked: true,
    onSkip: (info) => skipped.push(info),
  }));
  assert.equal(moved.length, 1);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].partial, true, '隔离区已有完整副本');
  assert.equal(fs.existsSync(path.join(dest, 'projects', 'p1', id + '.jsonl')), true, '完整副本保留');
});

test('事务搬运：全部文件被占用时清掉 files-out 日志和空隔离目录，不触发回滚', async (t) => {
  const dataRoot = path.join(tempDir(t, 'stage-root'), 'data');
  const dir = tempDir(t, 'stage-ops');
  const id = 'session-stage-0001';
  const { project } = seedSession(dataRoot, id);
  const locked = path.join(project, id + '.jsonl');
  const originalRename = fs.renameSync;
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除', retainMs: 3600000 });
  op.beginApply();
  op.recordRows('sessions', [{ id, user_id: 'u1' }]);
  let skipped = 0;
  const staged = await withPatchedFs({
    renameSync(from, to) {
      if (path.resolve(String(from)) === path.resolve(locked) || path.resolve(String(from)) === path.join(dataRoot, 'workspace', 'sessions', id)) {
        const error = new Error('file busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalRename.apply(fs, arguments);
    },
  }, () => op.stageSessionFiles(id, (sessionId, target) => quarantine.quarantineSessionFiles(dataRoot, sessionId, target, {
    skipLocked: true,
    onSkip: () => { skipped += 1; },
  })));
  assert.equal(skipped, 2);
  assert.deepEqual(staged, { dir: '', moved: 0 });
  assert.equal(op.journal().entries.some((entry) => entry.t === 'files-out'), false, '没有搬迁项时不能在日志里留下 files-out');
  assert.equal(fs.readdirSync(path.join(ops.opsDir(dir), 'quarantine', op.id)).length, 0, '空隔离目录被清理');
  // 事务仍可正常提交，说明不会因文件占用触发整单回滚。
  const result = op.rollback({ deleteRows: async () => {} });
  assert.equal((await result).ok, true);
});

test('daemon 接线：占用跳过在隔离回调内、其它错误仍回滚，并接入延迟清理与删前快照', () => {
  const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');

  const transactional = daemonSource.slice(
    daemonSource.indexOf('async function deleteSessionCopiesTransactional(rows) {'),
    daemonSource.indexOf('async function deleteSessionCopies(memberIds, matchedRows, options = {}) {')
  );
  assert.ok(transactional.length > 0);
  assert.equal(transactional.includes('skipLocked: true'), true, '隔离搬运必须启用占用跳过');
  assert.equal(transactional.includes("queueSessionDeleteCleanup(sessionId, 'quarantine-locked')"), true, '跳过后登记延迟清理');
  const snapshotAt = transactional.indexOf('snapshotSessionDbBeforeDelete(');
  const opAt = transactional.indexOf('sessionOps.createOperation({');
  assert.ok(snapshotAt > 0 && opAt > snapshotAt, '删前快照要在创建操作日志/动库之前完成');
  const loopStart = transactional.indexOf('for (const id of ids) {', transactional.indexOf('op.beginApply();'));
  const loopEnd = transactional.indexOf('const rulesRemoved =', loopStart);
  assert.ok(loopStart > 0 && loopEnd > loopStart);
  const stagingLoop = transactional.slice(loopStart, loopEnd);
  assert.match(stagingLoop, /await op\.stageSessionFiles\(id, \(sessionId, dir\) => \{/);
  assert.doesNotMatch(stagingLoop, /catch\s*\(/, '不能在外层吞掉隔离异常，否则会漏掉回滚');

  const deleteFiles = daemonSource.slice(
    daemonSource.indexOf('function deleteSessionFiles(wbHome, id, options = {}) {'),
    daemonSource.indexOf('function json(res, code, obj) {')
  );
  assert.ok(deleteFiles.length > 0);
  assert.match(deleteFiles, /e\.code === 'EBUSY' \|\| e\.code === 'EPERM' \|\| e\.code === 'EACCES'/);
  assert.match(deleteFiles, /options\.deferCleanup !== false/);
  assert.match(deleteFiles, /queueSessionDeleteCleanup\(id, 'delete-file'\)/);
  assert.match(deleteFiles, /options\.onSkip\(info\)/);

  const queueWiring = daemonSource.slice(
    daemonSource.indexOf('const sessionDeleteCleanup = createSessionDeleteCleanupQueue({'),
    daemonSource.indexOf('function queueSessionDeleteCleanup(id, reason) {')
  );
  assert.match(queueWiring, /deferCleanup: false/, '队列重试不再递归入队');
  assert.match(queueWiring, /SELECT id FROM sessions WHERE id = \? LIMIT 1/);
  assert.match(daemonSource, /sessionDeleteCleanup\.start\(\)/, '启动时要重试上次未清完的残留文件');
});
