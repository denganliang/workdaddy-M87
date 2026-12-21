'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSessionSearch } = require('../session-search.js');
const { buildTranscriptFileIndex } = require('../transcript-file-index.js');
let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* node:sqlite unavailable */ }

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-search-'));
  const projects = path.join(root, 'projects', 'demo');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'session-1.jsonl'),
    JSON.stringify({ text: 'hello world 会话内容' }) + '\n', 'utf8');
  return { root, dbPath: path.join(root, 'index.sqlite') };
}

function session(id) {
  return { id, user_id: 'wdent_a', title: '标题 ' + id, cwd: 'E:\\demo', updated_at: Date.now() };
}

function cleanup(work, search) {
  try { search.close(); } catch (_) {}
  fs.rmSync(work.root, { recursive: true, force: true });
}

test('并发 start/reindex 只复用一次全量扫描', async () => {
  const work = makeWorkspace();
  let scanComplete = false;
  const loads = [];
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      loads.push(scanComplete);
      return [session('session-1'), session('session-2')];
    },
    log: () => {},
  });
  try {
    const first = search.start();
    const second = search.start();
    assert.equal(first, second, '并发 start() 必须返回同一个 Promise');
    const reindexing = search.reindex();
    await first.then(() => { scanComplete = true; });
    const result = await reindexing;
    assert.equal(result.ok, true);
    assert.equal(loads[0], false);
    assert.ok(loads.slice(1).every((done) => done === true),
      'reindex 必须等全量扫描结束后再读取会话列表');
    assert.equal(loads.length, 3);
    assert.equal(search.status().indexed, 2);
  } finally {
    cleanup(work, search);
  }
});

test('增量索引遇到墓碑但会话仍存在时清除墓碑并索引', async () => {
  const work = makeWorkspace();
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => [session('session-1')],
    log: () => {},
  });
  try {
    await search.start();
    assert.equal(search.status().indexed, 1);
    search.removeSession('session-1');
    assert.equal(search.status().indexed, 0);
    const result = await search.indexSessionNow('session-1');
    assert.equal(result.reason, 'indexed');
    assert.equal(search.status().indexed, 1);
  } finally {
    cleanup(work, search);
  }
});

test('恢复会话清除墓碑后可立即重新索引', async () => {
  const work = makeWorkspace();
  let sessions = [session('session-1')];
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => sessions.slice(),
    log: () => {},
  });
  try {
    await search.start();
    assert.equal(search.status().indexed, 1);

    search.removeSession('session-1');
    sessions = [];
    const blocked = await search.indexSessionNow('session-1');
    assert.equal(blocked.reason, 'removed');
    assert.equal(search.status().indexed, 0);

    sessions = [session('session-1')];
    assert.equal(search.clearRemoved('session-1'), true);
    assert.equal(search.clearRemoved('session-1'), false);
    const restored = await search.indexSessionNow('session-1');
    assert.equal(restored.reason, 'indexed');
    assert.equal(search.status().indexed, 1);
  } finally {
    cleanup(work, search);
  }
});

test('恢复备份失效索引后，立刻触发的 reindex 不会复用失效前在跑的校正', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-search-'));
  const projects = path.join(root, 'projects', 'demo');
  fs.mkdirSync(projects, { recursive: true });
  for (const id of ['session-1', 'stale']) {
    fs.writeFileSync(path.join(projects, id + '.jsonl'),
      JSON.stringify({ text: 'hello world 会话内容' }) + '\n', 'utf8');
  }
  const work = { root, dbPath: path.join(root, 'index.sqlite') };
  let loads = 0;
  let releaseStale = null;
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => {
      loads += 1;
      // 第 2 次读取属于「失效前就在跑的校正」，把它卡在读取会话列表这一步。
      if (loads === 2) await new Promise((resolve) => { releaseStale = resolve; });
      return loads <= 2 ? [session('stale')] : [session('session-1')];
    },
    log: () => {},
  });
  try {
    await search.start();
    const stale = search.reindex();
    while (!releaseStale) await new Promise((resolve) => setImmediate(resolve));
    search.invalidate('恢复共享池备份');
    const fresh = search.reindex();
    assert.notEqual(fresh, stale, '失效后必须新起一次校正，不能复用失效前在跑的那条');
    releaseStale();
    const staleResult = await stale;
    assert.equal(staleResult.ok, false, '失效前在跑的校正必须作废');
    const freshResult = await fresh;
    assert.equal(freshResult.ok, true);
    assert.equal(search.status().indexed, 1, '索引里只能有恢复后的会话，失效前的列表不能再写回');
  } finally {
    cleanup(work, search);
  }
});

test('首次全量索引被失效后不能写回旧列表或清掉新扫描', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-search-'));
  const projects = path.join(root, 'projects', 'demo');
  fs.mkdirSync(projects, { recursive: true });
  for (const id of ['session-1', 'stale']) {
    fs.writeFileSync(path.join(projects, id + '.jsonl'),
      JSON.stringify({ text: 'hello world 会话内容' }) + '\n', 'utf8');
  }
  const work = { root, dbPath: path.join(root, 'index.sqlite') };
  let loads = 0;
  let releaseStale = null;
  let releaseFresh = null;
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => {
      loads += 1;
      if (loads === 1) {
        await new Promise((resolve) => { releaseStale = resolve; });
        return [session('stale')];
      }
      if (loads === 2) {
        await new Promise((resolve) => { releaseFresh = resolve; });
        return [session('session-1')];
      }
      return [session('session-1')];
    },
    log: () => {},
  });
  try {
    const staleStart = search.start();
    while (!releaseStale) await new Promise((resolve) => setImmediate(resolve));
    search.invalidate('恢复共享池备份');
    const freshStart = search.start();
    while (!releaseFresh) await new Promise((resolve) => setImmediate(resolve));

    releaseStale();
    await staleStart;
    assert.equal(search.start(), freshStart,
      '失效前的 start 收尾不能清掉失效后新扫描的 startPromise');
    releaseFresh();
    await freshStart;

    assert.equal(search.status().indexed, 1, '旧列表不能写回已失效的索引');
    assert.deepEqual(search.search({ q: 'stale' }).results, [], '旧会话必须不可检索');
    assert.equal(search.search({ q: 'session-1' }).results.length, 1, '恢复后的会话必须可检索');
  } finally {
    if (releaseStale) releaseStale();
    if (releaseFresh) releaseFresh();
    cleanup(work, search);
  }
});

test('增量索引读取正文期间失效不会把旧文档写回', async () => {
  const work = makeWorkspace();
  let blockTranscript = false;
  let releaseTranscript = null;
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => [session('session-1')],
    resolveTranscriptFiles: async () => {
      if (blockTranscript) await new Promise((resolve) => { releaseTranscript = resolve; });
      return [];
    },
    log: () => {},
  });
  try {
    await search.start();
    assert.equal(search.status().indexed, 1);
    blockTranscript = true;
    const pending = search.indexSessionNow('session-1', { force: true });
    while (!releaseTranscript) await new Promise((resolve) => setImmediate(resolve));
    search.invalidate('恢复共享池备份');
    releaseTranscript();
    const result = await pending;
    assert.equal(result.reason, 'invalidated', '失效后的增量索引必须停止写入');
    assert.equal(search.status().indexed, 0, '旧正文不能重新插入已清空的索引');
    assert.deepEqual(search.search({ q: 'session-1' }).results, []);
  } finally {
    if (releaseTranscript) releaseTranscript();
    cleanup(work, search);
  }
});

test('全量索引对单个项目目录权限错误跳过并记录，不中止其它项目', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-index-'));
  const good = path.join(root, 'projects', 'good');
  const blocked = path.join(root, 'projects', 'blocked');
  fs.mkdirSync(good, { recursive: true });
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(good, 'good-1.jsonl'), '{"text":"ok"}\n');
  fs.writeFileSync(path.join(blocked, 'blocked-1.jsonl'), '{"text":"hidden"}\n');
  // 实现内部会把数据根 realpath 成磁盘真实大小写，补丁比较前必须同样规范化；
  // 否则在 TEMP 大小写与磁盘不一致的环境（CI）里比较永远不相等，补丁不命中。
  const blockedCanonical = await fs.promises.realpath(blocked);
  const originalReaddir = fs.promises.readdir;
  const reported = [];
  fs.promises.readdir = async function patchedReaddir(dir, options) {
    if (path.resolve(String(dir)) === path.resolve(blockedCanonical)) {
      const error = new Error('EACCES: permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return originalReaddir.call(this, dir, options);
  };
  try {
    const index = await buildTranscriptFileIndex(root, { onError: (message) => reported.push(message) });
    assert.equal(index.has('good-1'), true, '其它项目的会话仍要被索引');
    assert.equal(index.has('blocked-1'), false);
    assert.equal(reported.length, 1, '权限错误必须记录后跳过');
    const empty = await buildTranscriptFileIndex('');
    assert.equal(empty.size, 0, '空 dataRoot 不能扫描当前工作目录');
  } finally {
    fs.promises.readdir = originalReaddir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('全量索引启动失败后复位 started，下一次 start 可以重试成功', async () => {
  const work = makeWorkspace();
  const search = createSessionSearch({
    dbPath: work.dbPath,
    dataRoot: work.root,
    listSessions: async () => [session('session-1')],
    log: () => {},
  });
  const originalRealpath = fs.promises.realpath;
  let failedOnce = false;
  fs.promises.realpath = async function patchedRealpath(...args) {
    if (!failedOnce) {
      failedOnce = true;
      const error = new Error('realpath failed');
      error.code = 'EINVAL';
      throw error;
    }
    return originalRealpath.apply(fs.promises, args);
  };
  try {
    await search.start();
    assert.equal(search.status().started, false, '失败后必须复位 started');
    await search.start();
    assert.equal(search.status().started, true);
    assert.equal(search.status().indexed, 1);
  } finally {
    fs.promises.realpath = originalRealpath;
    cleanup(work, search);
  }
});

test('reindex 清理前等待会话列表期间失效不会删除新索引文档', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-search-'));
  const projects = path.join(root, 'projects', 'demo');
  fs.mkdirSync(projects, { recursive: true });
  for (const id of ['session-1', 'stale']) {
    fs.writeFileSync(path.join(projects, id + '.jsonl'),
      JSON.stringify({ text: 'hello world 会话内容' }) + '\n', 'utf8');
  }
  let loads = 0;
  let releaseCleanup = null;
  const search = createSessionSearch({
    dbPath: path.join(root, 'index.sqlite'),
    dataRoot: root,
    listSessions: async () => {
      loads += 1;
      if (loads === 2) return [session('session-1')];
      if (loads === 3) {
        await new Promise((resolve) => { releaseCleanup = resolve; });
        return [session('session-1')];
      }
      return [session('session-1'), session('stale')];
    },
    log: () => {},
  });
  try {
    await search.start();
    assert.equal(search.status().indexed, 2);
    const stale = search.reindex();
    while (!releaseCleanup) await new Promise((resolve) => setImmediate(resolve));
    search.invalidate('恢复共享池备份');
    await search.start();
    assert.equal(search.status().indexed, 2, '恢复后的新扫描写入全部会话');
    releaseCleanup();
    const staleResult = await stale;
    assert.equal(staleResult.ok, false, '失效后旧校正必须作废');
    assert.equal(search.status().indexed, 2);
    assert.equal(search.search({ q: 'hello' }).results.length, 2, '旧校正不能删掉新索引文档');
  } finally {
    if (releaseCleanup) releaseCleanup();
    cleanup({ root, dbPath: path.join(root, 'index.sqlite') }, search);
  }
});

test('invalidate 清库失败后下一次搜索前强制清库，不返回旧文档',
  { skip: !(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') }, async () => {
    const work = makeWorkspace();
    const search = createSessionSearch({
      dbPath: work.dbPath,
      dataRoot: work.root,
      listSessions: async () => [session('session-1')],
      log: () => {},
    });
    try {
      await search.start();
      assert.equal(search.search({ q: 'hello' }).results.length, 1);
      const originalExec = nodeSqlite.DatabaseSync.prototype.exec;
      let failOnce = true;
      nodeSqlite.DatabaseSync.prototype.exec = function patchedExec(sql) {
        if (failOnce && sql === 'DELETE FROM docs') {
          failOnce = false;
          throw new Error('SQLITE_BUSY simulated');
        }
        return originalExec.call(this, sql);
      };
      let cleared;
      try { cleared = search.invalidate('恢复共享池备份'); }
      finally { nodeSqlite.DatabaseSync.prototype.exec = originalExec; }
      assert.equal(cleared, false, '清库失败返回 false');
      const after = search.search({ q: 'hello' });
      assert.equal(after.results.length, 0, '不得返回失效前的旧文档');
      assert.equal(search.status().indexed, 0);
    } finally {
      cleanup(work, search);
    }
  });

// 冷启动契约：daemon 有可能比客户端先起来（CodeDaddy 冷启动要几十秒才暴露原生
// 会话总线），首次全量索引必然读不到会话列表。start() 会把 started 复位并静默
// 返回，所以调用方必须补跑，否则索引空到 6 小时定时校正为止。
test('会话索引首次读完失败会退避补跑，不空等定时校正', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /SESSION_SEARCH_START_DELAYS = \[3000, 5000, 15000, 30000, 60000, 120000\]/, '必须保留递增退避梯度');
  assert.match(src, /function scheduleSessionSearchStart\(attempt\)/, '必须有补跑调度函数');
  assert.equal((src.match(/scheduleSessionSearchStart\(attempt \+ 1\)/g) || []).length >= 2, true,
    '解析成功但 started 未复位、以及抛错两种失败都要补跑');
  assert.match(src, /scheduleSessionSearchStart\(0\)/, '启动时必须进入调度');
  assert.doesNotMatch(src, /const sessionSearchStartTimer = setTimeout/, '不能退回一次性定时器');
});
