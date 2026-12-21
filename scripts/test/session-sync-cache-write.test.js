'use strict';

// 同步指纹缓存（session-sync-cache.json）写入回归：
// 后台落盘按 15 秒节流、队列空闲/退出立即异步补写、失败保留 dirty 重试，
// 旧格式缓存文件仍按原有规则加载。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');
const { WINDOWS_TRANSIENT_CODES } = require('../atomic-file-write.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function cacheSourceBlock() {
  const start = daemonSource.indexOf('const SESSION_SYNC_CACHE_LIMIT = 100000;');
  const end = daemonSource.indexOf('function sessionCopyRowRevision(row) {', start);
  assert.ok(start > 0 && end > start, '缓存读写实现必须可从 daemon.js 源码定位');
  return daemonSource.slice(start, end);
}

function createFakeTimers() {
  let nextId = 1;
  const all = [];
  const pending = new Map();
  function setTimeoutFn(fn, ms) {
    const handle = {
      id: nextId++,
      fn,
      ms,
      cleared: false,
      unrefCalled: false,
      unref() { this.unrefCalled = true; },
    };
    all.push(handle);
    pending.set(handle.id, handle);
    return handle;
  }
  function clearTimeoutFn(handle) {
    if (!handle) return;
    handle.cleared = true;
    pending.delete(handle.id);
  }
  return {
    all,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    pending() { return Array.from(pending.values()).filter((handle) => !handle.cleared); },
    run(handle) {
      if (!handle || handle.cleared) return false;
      clearTimeoutFn(handle);
      handle.fn();
      return true;
    },
  };
}

function createFakeFs(options = {}) {
  const calls = {
    mkdir: [],
    opened: [],
    written: [],
    unlinked: [],
    renamed: [],
    sync: 0,
    close: 0,
    chmod: 0,
    renameGate: options.renameGate || null,
    renameFailures: options.renameFailures || 0,
    renameCode: options.renameCode || 'EPERM',
    renameError: options.renameError || null,
    events: [],
  };
  const promises = {
    mkdir: async (dir, opts) => {
      calls.mkdir.push({ dir, opts });
      calls.events.push('mkdir');
    },
    open: async (file, flags, mode) => {
      calls.opened.push({ file, flags, mode });
      calls.events.push('open');
      return {
        writeFile: async (content, encoding) => {
          calls.written.push({ file, content, encoding });
          calls.events.push('write');
        },
        chmod: async (value) => {
          calls.chmod += 1;
          calls.events.push('chmod:' + value);
        },
        sync: async () => {
          calls.sync += 1;
          calls.events.push('sync');
        },
        close: async () => {
          calls.close += 1;
          calls.events.push('close');
        },
      };
    },
    rename: async (from, to) => {
      calls.renamed.push({ from, to });
      calls.events.push('rename');
      if (calls.renameGate) await calls.renameGate;
      if (calls.renameError) throw calls.renameError;
      if (calls.renameFailures > 0) {
        calls.renameFailures -= 1;
        const error = new Error('simulated rename failure');
        error.code = calls.renameCode;
        throw error;
      }
    },
    unlink: async (file) => {
      calls.unlinked.push(file);
      calls.events.push('unlink');
    },
  };
  return { fs: { readFileSync: fs.readFileSync, promises }, calls };
}

function makeCacheSandbox(options = {}) {
  const timers = createFakeTimers();
  const fakeFs = createFakeFs(options.fs);
  let now = Number.isFinite(options.startTime) ? options.startTime : 1700000000000;
  let syncReplaceCalls = 0;
  const exits = [];
  const sandbox = {
    DATA_DIR: options.dataDir || path.join(os.tmpdir(), 'workdaddy-cache-' + nodeCrypto.randomBytes(4).toString('hex')),
    fs: fakeFs.fs,
    path,
    crypto: nodeCrypto,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    Date: { now: () => now },
    process: {
      platform: options.platform || 'win32',
      pid: 4242,
      exit: (code) => { exits.push(code); },
    },
    WINDOWS_TRANSIENT_CODES,
    replaceFileWithRetry: () => {
      syncReplaceCalls += 1;
      throw new Error('缓存写入不能退回同步 replaceFileWithRetry');
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    cacheSourceBlock()
      + '\nthis.api = { getSessionSyncCache, scheduleSessionSyncCacheSave, flushSessionSyncCacheSave, runSessionSyncCacheSave, exitAfterSessionSyncCacheFlush, state: () => sessionSyncCacheState };',
    sandbox
  );
  return {
    sandbox,
    timers,
    fsCalls: fakeFs.calls,
    exits,
    advance(ms) { now += ms; },
    syncReplaceCalls: () => syncReplaceCalls,
    settle: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

function cacheEntry(index) {
  return { hash: 'hash-' + index, size: 100 + index, mtimeMs: 1000 + index, ctimeMs: 2000 + index };
}

test('后台落盘按 15 秒最小间隔节流，写入中的变更保留 dirty 等下一轮', async () => {
  let releaseRename;
  const renameGate = new Promise((resolve) => { releaseRename = resolve; });
  const h = makeCacheSandbox({ fs: { renameGate } });
  const api = h.sandbox.api;
  const cache = api.getSessionSyncCache();
  assert.equal(api.state().file, path.join(h.sandbox.DATA_DIR, 'session-sync-cache.json'));

  cache.set('uid/a.json', cacheEntry(1));
  assert.equal(api.state().dirty, true);
  api.scheduleSessionSyncCacheSave();
  const firstPending = h.timers.pending();
  assert.equal(firstPending.length, 1, '只排一个后台落盘定时器');
  assert.equal(firstPending[0].ms, 15000, '首次后台落盘也要等满最小间隔');
  assert.equal(firstPending[0].unrefCalled, true, '后台定时器不能阻止进程退出');
  assert.equal(h.fsCalls.written.length, 0, '间隔内不能写盘');

  // 间隔内连续变化：复用同一个定时器，不提前写。
  h.advance(5000);
  cache.set('uid/b.json', cacheEntry(2));
  api.scheduleSessionSyncCacheSave();
  assert.equal(h.timers.pending().length, 1);
  assert.equal(h.fsCalls.written.length, 0);

  // 到点触发第一次写入；此时模拟写入进行中又有缓存变化。
  h.advance(10000);
  assert.equal(h.timers.run(firstPending[0]), true);
  await h.settle();
  assert.equal(h.fsCalls.renamed.length, 1, 'rename 被闸门挡住，写入尚未完成');
  assert.ok(api.state().saving, '写入应处于异步进行态');
  cache.set('uid/c.json', cacheEntry(3));
  api.scheduleSessionSyncCacheSave();
  assert.equal(h.timers.pending().length, 0, '写入进行中不能再排并发写');

  releaseRename();
  await h.settle();
  assert.equal(h.fsCalls.renamed.length, 1);
  assert.equal(api.state().saving, null);
  assert.equal(api.state().dirty, true, '写入期间的新变化必须保留 dirty');
  const nextPending = h.timers.pending();
  assert.equal(nextPending.length, 1, '写入完成后安排下一轮后台补写');
  assert.equal(nextPending[0].ms, 15000, '下一轮仍要等满 15 秒间隔');

  // 下一轮写入包含写入期间新增的条目。
  h.advance(15000);
  assert.equal(h.timers.run(nextPending[0]), true);
  await h.settle();
  assert.equal(h.fsCalls.renamed.length, 2);
  assert.equal(api.state().dirty, false);
  const saved = JSON.parse(h.fsCalls.written[1].content);
  assert.equal(saved.version, 2);
  assert.deepEqual(Object.keys(saved.entries).sort(), ['uid/a.json', 'uid/b.json', 'uid/c.json']);
  assert.equal(h.syncReplaceCalls(), 0, '不能退回同步 replaceFileWithRetry');
});

test('空闲 flush 绕过节流立即异步落盘，并按临时文件 fsync rename 顺序写入', async () => {
  const h = makeCacheSandbox();
  const api = h.sandbox.api;
  const cache = api.getSessionSyncCache();
  assert.equal(await api.flushSessionSyncCacheSave(), false, '没有变更时 flush 不写盘');
  assert.equal(h.fsCalls.renamed.length, 0);

  cache.set('uid/a.json', cacheEntry(1));
  api.scheduleSessionSyncCacheSave();
  const scheduled = h.timers.pending()[0];
  assert.ok(scheduled, '后台定时器应已安排');
  assert.equal(await api.flushSessionSyncCacheSave(), true);
  assert.equal(h.fsCalls.renamed.length, 1, 'flush 不等 15 秒直接写');
  assert.equal(scheduled.cleared, true, 'flush 必须清掉待执行的后台定时器');
  assert.equal(h.timers.pending().length, 0);
  assert.equal(api.state().dirty, false);
  assert.equal(await api.flushSessionSyncCacheSave(), false, '写完后再 flush 不重复写');
  assert.equal(h.fsCalls.renamed.length, 1);

  // 异步原子写：mkdir -> open(0o600) -> write -> fsync -> close -> rename。
  const events = h.fsCalls.events;
  assert.ok(events.indexOf('sync') > events.indexOf('write'), 'rename 前必须 fsync');
  assert.ok(events.indexOf('close') < events.indexOf('rename'), '关闭文件句柄后再 rename');
  assert.equal(h.fsCalls.opened[0].mode, 0o600);
  assert.ok(h.fsCalls.opened[0].file.includes('.wbs-tmp-'), '先写临时文件');
  assert.equal(h.fsCalls.renamed[0].from, h.fsCalls.opened[0].file);
  assert.equal(h.fsCalls.renamed[0].to, api.state().file);
  const saved = JSON.parse(h.fsCalls.written[0].content);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.entries['uid/a.json'], cacheEntry(1));
  assert.equal(h.syncReplaceCalls(), 0);
});

test('写失败保留 dirty 并可在下次重试，成功后清理重试定时器', async () => {
  const diskFull = Object.assign(new Error('disk full'), { code: 'EIO' });
  const failing = makeCacheSandbox({ fs: { renameError: diskFull } });
  const api = failing.sandbox.api;
  const cache = api.getSessionSyncCache();
  cache.set('uid/a.json', cacheEntry(1));

  assert.equal(await api.flushSessionSyncCacheSave(), false);
  assert.equal(api.state().dirty, true, '失败必须保留 dirty');
  assert.ok(failing.fsCalls.sync >= 1, '写临时文件仍会异步 fsync');
  assert.equal(failing.fsCalls.unlinked.length, 1, '失败要清理临时文件');
  const retry = failing.timers.pending();
  assert.equal(retry.length, 1, '失败后安排下次后台重试');
  assert.ok(retry[0].ms > 0 && retry[0].ms <= 15000);

  failing.fsCalls.renameError = null;
  assert.equal(await api.flushSessionSyncCacheSave(), true);
  assert.equal(api.state().dirty, false);
  assert.equal(failing.fsCalls.renamed.length, 2);
  assert.equal(failing.timers.pending().length, 0, '成功后不再留重试定时器');
});

test('Windows rename 瞬时占用走异步有界重试，成功时不重写临时文件', async () => {
  const h = makeCacheSandbox({ platform: 'win32', fs: { renameFailures: 2, renameCode: 'EPERM' } });
  const api = h.sandbox.api;
  api.getSessionSyncCache().set('uid/a.json', cacheEntry(1));
  const pending = api.flushSessionSyncCacheSave();
  let settled = false;
  let result;
  pending.then((value) => { settled = true; result = value; });
  for (let round = 0; round < 10 && !settled; round += 1) {
    await h.settle();
    const retry = h.timers.pending().find((timer) => timer.ms === 10);
    if (retry) h.timers.run(retry);
  }
  assert.equal(settled, true);
  assert.equal(result, true);
  assert.equal(h.fsCalls.renamed.length, 3, '两次瞬时失败后第三次成功');
  assert.equal(h.fsCalls.written.length, 1, '重试只重试 rename，不重复写临时文件');
  assert.equal(api.state().dirty, false);
});

test('Windows rename 持续失败时重试有界，保留 dirty 且不产生未处理拒绝', async () => {
  const h = makeCacheSandbox({ platform: 'win32', fs: { renameFailures: Infinity, renameCode: 'EBUSY' } });
  const api = h.sandbox.api;
  api.getSessionSyncCache().set('uid/a.json', cacheEntry(1));
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const pending = api.flushSessionSyncCacheSave();
    let settled = false;
    let result;
    pending.then((value) => { settled = true; result = value; });
    for (let round = 0; round < 100 && !settled; round += 1) {
      await h.settle();
      const retry = h.timers.pending().find((timer) => timer.ms === 10);
      if (retry) h.timers.run(retry);
    }
    await h.settle();
    assert.equal(settled, true, '有界重试后必须结束');
    assert.equal(result, false);
    assert.equal(h.fsCalls.renamed.length, 40, '重试次数有界');
    assert.equal(api.state().dirty, true, '重试耗尽仍保留 dirty 等待下次补写');
    assert.ok(h.fsCalls.unlinked.length >= 1, '最终失败要清理临时文件');
    assert.equal(unhandled, null, '不能产生未处理的 Promise rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('旧版本地缓存文件按原有规则加载，保存格式仍为 version 2 与 entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-cache-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'session-sync-cache.json');
  fs.writeFileSync(cacheFile, JSON.stringify({
    version: 2,
    entries: {
      'uid-a/existing.json': { hash: 'h-a', size: 10, mtimeMs: 11, ctimeMs: 12, legacyField: 'keep' },
      'uid-b/existing.json': { hash: 'h-b', size: 20, mtimeMs: 21, ctimeMs: 22 },
      'uid/bad-hash.json': { hash: '', size: 1, mtimeMs: 1, ctimeMs: 1 },
      'uid/missing-hash.json': { size: 1, mtimeMs: 1, ctimeMs: 1 },
      'uid/bad-nums.json': { hash: 'h', size: '1', mtimeMs: 1, ctimeMs: 1 },
      'uid/null.json': null,
      'uid/missing-ctime.json': { hash: 'h', size: 1, mtimeMs: 1 },
    },
  }), 'utf8');

  const h = makeCacheSandbox({ dataDir: dir });
  const api = h.sandbox.api;
  const map = api.getSessionSyncCache();
  assert.equal(map.size, 2);
  assert.deepEqual(Array.from(map.entries(), ([key, entry]) => [key, { ...entry }]), [
    ['uid-a/existing.json', { hash: 'h-a', size: 10, mtimeMs: 11, ctimeMs: 12, legacyField: 'keep' }],
    ['uid-b/existing.json', { hash: 'h-b', size: 20, mtimeMs: 21, ctimeMs: 22 }],
  ], '有效条目与原有字段必须完整保留');
  assert.equal(api.state().dirty, false, '仅加载不能把缓存标脏');

  map.set('uid-c/new.json', cacheEntry(3));
  assert.equal(await api.flushSessionSyncCacheSave(), true);
  const saved = JSON.parse(h.fsCalls.written[0].content);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.entries['uid-a/existing.json'], {
    hash: 'h-a', size: 10, mtimeMs: 11, ctimeMs: 12, legacyField: 'keep',
  }, '保存时不能改缓存条目的字段语义');

  // 损坏文件或旧版本号仍按原有规则安全降级为空缓存。
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-cache-corrupt-'));
  t.after(() => fs.rmSync(corruptDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(corruptDir, 'session-sync-cache.json'), '{not json', 'utf8');
  const corrupt = makeCacheSandbox({ dataDir: corruptDir });
  assert.equal(corrupt.sandbox.api.getSessionSyncCache().size, 0, '损坏缓存不能报错');

  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-cache-old-'));
  t.after(() => fs.rmSync(oldDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(oldDir, 'session-sync-cache.json'), JSON.stringify({
    version: 1,
    entries: { 'uid-old.json': cacheEntry(9) },
  }), 'utf8');
  const old = makeCacheSandbox({ dataDir: oldDir });
  assert.equal(old.sandbox.api.getSessionSyncCache().size, 0, '非当前版本号沿用原有忽略规则');
});

test('自动复制队列空闲时触发异步 flush，正常退出钩子也补写余量', async () => {
  const start = daemonSource.indexOf('function runAutoCopyQueue() {');
  const end = daemonSource.indexOf('\nfunction startAutoCopyJob(', start);
  assert.ok(start > 0 && end > start, 'runAutoCopyQueue 必须可定位');
  const queueBlock = daemonSource.slice(start, end);
  let flushCalls = 0;
  const flushes = [];
  let completedJob = null;
  const sandbox = {
    autoCopyWorkerRunning: false,
    autoCopyQueue: [{
      job: { id: 'job-1', status: 'queued' },
      run: async () => {},
      complete: (job) => { completedJob = job; },
    }],
    recordAccountSyncResult: () => {},
    sanitizeSessionCopyError: (error) => String(error && error.message || error),
    autoCopyJobs: new Map(),
    pruneAutoCopyJobs: () => {},
    log: () => {},
    flushSessionSyncCacheSave: () => {
      flushCalls += 1;
      flushes.push({
        workerRunning: sandbox.autoCopyWorkerRunning,
        queueLength: sandbox.autoCopyQueue.length,
      });
      return Promise.resolve(true);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(queueBlock + '\nthis.runAutoCopyQueue = runAutoCopyQueue;', sandbox);
  sandbox.runAutoCopyQueue();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completedJob && completedJob.id, 'job-1', '队列任务必须结束');
  assert.equal(flushCalls, 1, '队列从运行变为空闲时补写一次缓存');
  assert.deepEqual(flushes[0], { workerRunning: false, queueLength: 0 }, '只有队列真正空闲才 flush');

  // 信号退出钩子复用同一个异步补写入口，退出前尽量写完全部指纹。
  const sigtermStart = daemonSource.indexOf("process.on('SIGTERM'");
  const sigintStart = daemonSource.indexOf("process.on('SIGINT'", sigtermStart);
  const sigintEnd = daemonSource.indexOf("process.on('exit'", sigintStart);
  assert.ok(sigtermStart > 0 && sigintStart > sigtermStart && sigintEnd > sigintStart, '退出钩子必须可定位');
  assert.match(daemonSource.slice(sigtermStart, sigintStart), /exitAfterSessionSyncCacheFlush\(\)/);
  assert.match(daemonSource.slice(sigintStart, sigintEnd), /exitAfterSessionSyncCacheFlush\(\)/);
});
