'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createSessionDeleteCleanupQueue, CLEANUP_FILE } = require('../session-delete-cleanup.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-cleanup-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('队列：入队落盘、去重、非法 id 拒绝、重新加载可恢复', (t) => {
  const dir = tempDir(t);
  const q = createSessionDeleteCleanupQueue({ dataDir: dir, retryDelayMs: 60000 });
  t.after(() => q.stop());
  assert.equal(q.enqueue('sess-1234'), true);
  assert.equal(q.enqueue('sess-1234'), false, '重复入队不重复记');
  assert.equal(q.enqueue('../evil'), false, '拒绝路径穿越');
  assert.equal(q.enqueue(''), false);
  const file = path.join(dir, CLEANUP_FILE);
  assert.equal(fs.existsSync(file), true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.entries.map((entry) => entry.id), ['sess-1234']);

  const q2 = createSessionDeleteCleanupQueue({ dataDir: dir, retryDelayMs: 60000 });
  t.after(() => q2.stop());
  assert.deepEqual(q2.pendingIds(), ['sess-1234'], '重启后从落盘文件恢复');
});

test('队列：清理失败保留重试，成功后才移除条目并更新文件', async (t) => {
  const dir = tempDir(t);
  const attempts = [];
  let locked = true;
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async () => false,
    removeFiles: async (id) => {
      attempts.push(id);
      if (id === 'sess-locked' && locked) {
        const error = new Error('file busy');
        error.code = 'EBUSY';
        throw error;
      }
    },
    log: () => {},
  });
  t.after(() => q.stop());
  q.enqueue('sess-locked');
  q.enqueue('sess-free');
  const first = await q.flush();
  assert.equal(first.cleaned, 1);
  assert.equal(first.remaining, 1);
  assert.deepEqual(q.pendingIds(), ['sess-locked'], '失败项留在队列里');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, CLEANUP_FILE), 'utf8')).entries.map((e) => e.id), ['sess-locked']);
  assert.deepEqual(attempts, ['sess-locked', 'sess-free']);

  locked = false;
  const second = await q.flush();
  assert.equal(second.cleaned, 1);
  assert.equal(second.remaining, 0);
  assert.deepEqual(q.pendingIds(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, CLEANUP_FILE), 'utf8')).entries, []);
});

test('队列：会话仍存在（恢复/同名导入）时放弃清理，绝不调用删除', async (t) => {
  const dir = tempDir(t);
  let removed = 0;
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async (id) => id === 'sess-restored',
    removeFiles: async () => { removed += 1; },
    log: () => {},
  });
  t.after(() => q.stop());
  q.enqueue('sess-restored');
  const result = await q.flush();
  assert.equal(result.cleaned, 0);
  assert.equal(result.remaining, 0);
  assert.equal(removed, 0, '会话活着时不能删正文');
  assert.deepEqual(q.pendingIds(), []);
});

test('队列：isAlive 查询失败按存在处理，不误删；start() 恢复上次残留', async (t) => {
  const dir = tempDir(t);
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async () => { throw new Error('db locked'); },
    removeFiles: async () => { throw new Error('不该调用'); },
    log: () => {},
  });
  t.after(() => q.stop());
  q.enqueue('sess-keep');
  const result = await q.flush();
  assert.equal(result.remaining, 1);
  assert.deepEqual(q.pendingIds(), ['sess-keep']);

  const dir2 = tempDir(t);
  const seed = createSessionDeleteCleanupQueue({ dataDir: dir2, retryDelayMs: 60000 });
  seed.enqueue('sess-restart');
  seed.stop();
  const removed = [];
  const q2 = createSessionDeleteCleanupQueue({
    dataDir: dir2,
    retryDelayMs: 60000,
    isAlive: async () => false,
    removeFiles: async (id) => { removed.push(id); },
    log: () => {},
  });
  t.after(() => q2.stop());
  const started = await q2.start();
  assert.equal(started.cleaned, 1);
  assert.deepEqual(removed, ['sess-restart']);
  assert.deepEqual(q2.pendingIds(), []);
});

test('队列：损坏文件不阻塞启动', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, CLEANUP_FILE), '{broken');
  const logs = [];
  const q = createSessionDeleteCleanupQueue({
    dataDir: dir,
    retryDelayMs: 60000,
    isAlive: async () => false,
    removeFiles: async () => {},
    log: (line) => logs.push(line),
  });
  t.after(() => q.stop());
  const result = await q.flush();
  assert.equal(result.remaining, 0);
  assert.ok(logs.some((line) => /损坏/.test(line)));
});
