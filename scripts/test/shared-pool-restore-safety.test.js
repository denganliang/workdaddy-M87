'use strict';

// 共享池恢复链的三条安全边界：
//   1. 上次恢复中断时不允许静默继续覆盖：in-progress / db-locked / undo-missing
//      必须能被区分，不可继续的原因要作为结构化结果回到接口层。
//   2. 覆盖成功后先 fsync 主库与 sidecar、再跑完整性校验，通过后才删 undo 快照
//      与中断标记；校验失败必须两者都保留，下次启动还能回滚。
//   3. 库文件被整体替换后必须失效 session-db 的只读连接缓存，否则之后的查询
//      会一直返回替换前的数据。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  recoverInterruptedRestore,
  restoreSharedPoolState,
  readRestoreMarker,
  mergeRestoredSharedPoolMeta,
} = require('../shared-session-pool.js');
const { createSessionDb, invalidateReadCache } = require('../session-db.js');
const sharedPoolJournal = require('../shared-pool-journal.js');
const lib = require('../lib.js');

let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* 老版本 Node 直接跳过 */ }
const hasNodeSqlite = !!(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function');

const MARKER_NAME = '.shared-pool-restore-inflight.json';
const UNDO_PREFIX = '.shared-restore-undo-';
const DB_NAME = 'workbuddy.db';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-restore-safety-'));
  t.after(() => {
    invalidateReadCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeSqliteDb(file, value) {
  const db = new nodeSqlite.DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function readSqliteValue(file) {
  const db = new nodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT v FROM t ORDER BY rowid').get();
    return row ? String(row.v) : '';
  } finally {
    db.close();
  }
}

function undoDirName(stamp) {
  return UNDO_PREFIX + process.pid + '-' + stamp;
}

function writeMarker(root, marker) {
  fs.writeFileSync(path.join(root, MARKER_NAME), JSON.stringify({
    dbFileName: DB_NAME,
    sessionDbPath: path.join(root, DB_NAME),
    startedAt: new Date().toISOString(),
    pid: 0,
    ...marker,
  }, null, 2));
  return path.join(root, MARKER_NAME);
}

function makeBackup(root, value) {
  const backupDir = path.join(root, 'shared-pool-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  writeSqliteDb(path.join(backupDir, DB_NAME), value);
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  return backupDir;
}

function undoDirsIn(root) {
  return fs.readdirSync(root).filter((name) => name.startsWith(UNDO_PREFIX));
}

// 与 daemon 的 SESSION_DB 一致的构造方式（dbPath 传函数 → 宿主会话库复用只读连接），
// 同时统计只读连接的打开次数，用来证明缓存被复用/被失效。
function countingSessionDb(dbPath) {
  const stats = { reads: 0 };
  const counting = {
    DatabaseSync: class extends nodeSqlite.DatabaseSync {
      constructor(...args) {
        super(...args);
        if (args[1] && args[1].readOnly) stats.reads += 1;
      }
    },
  };
  return { db: createSessionDb({ dbPath: () => dbPath, nodeSqlite: counting }), stats };
}

test('上次恢复属于仍在运行的进程时返回 in-progress（阻断，不覆盖主库）', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const undoDir = path.join(root, undoDirName('1000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  // process.ppid 一定存活，且不等于当前进程。
  const markerPath = writeMarker(root, { undoDir, pid: process.ppid });
  assert.ok(readRestoreMarker(root), '标记必须可读');

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'in-progress');
  assert.equal(result.blocked, true, '另一个进程仍在恢复时必须阻断');
  assert.equal(readSqliteValue(liveDb), 'live-data', '不能抢走别人的 undo 快照写回');
  assert.ok(fs.existsSync(markerPath), '阻断时标记必须保留');
  assert.ok(fs.existsSync(undoDir), '阻断时 undo 快照必须保留');
});

test('主库被官方客户端占用时返回 db-locked 并保留标记与 undo', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const undoDir = path.join(root, undoDirName('2000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  const markerPath = writeMarker(root, { undoDir });

  const locker = new nodeSqlite.DatabaseSync(liveDb);
  let result;
  try {
    locker.exec('BEGIN EXCLUSIVE');
    result = recoverInterruptedRestore(root);
  } finally {
    try { locker.exec('ROLLBACK'); } catch (_) {}
    locker.close();
  }
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'db-locked');
  assert.equal(result.blocked, true, '库被占用时不能把它当成损坏写回 undo');
  assert.ok(fs.existsSync(markerPath));
  assert.ok(fs.existsSync(undoDir));
  assert.equal(readSqliteValue(liveDb), 'live-data');
});

test('undo 快照丢失时返回 undo-missing，标记保留但不再阻断本次恢复', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const markerPath = writeMarker(root, { undoDir: path.join(root, undoDirName('3000')) });

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'undo-missing');
  assert.equal(result.blocked, false, '没有回滚点，但阻断会让用户彻底没有出路');
  assert.ok(fs.existsSync(markerPath), '无法处理的标记必须保留');

  // 用户主动「恢复备份」仍然可以继续，但原因必须结构化回到接口层。
  const backupDir = makeBackup(root, 'backup-data');
  const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });
  assert.equal(readSqliteValue(liveDb), 'backup-data');
  assert.equal(restored.interruptedRestore && restored.interruptedRestore.reason, 'undo-missing',
    '上次未完成的恢复原因必须带回给调用方');
  assert.equal(fs.existsSync(markerPath), false, '本次恢复成功后标记必须清除');
});

test('上次恢复被占用时恢复备份直接返回结构化原因，不静默继续覆盖', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const undoDir = path.join(root, undoDirName('4000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  writeMarker(root, { undoDir });
  const backupDir = makeBackup(root, 'backup-data');

  const locker = new nodeSqlite.DatabaseSync(liveDb);
  let failure = null;
  try {
    locker.exec('BEGIN EXCLUSIVE');
    try {
      restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });
    } catch (error) {
      failure = error;
    }
  } finally {
    try { locker.exec('ROLLBACK'); } catch (_) {}
    locker.close();
  }

  assert.ok(failure, '上次恢复不可继续时必须失败关闭');
  assert.equal(failure.code, 'ERESTOREINTERRUPTED', '必须是结构化的恢复原因，而不是“库不可读”');
  assert.equal(failure.reason, 'db-locked');
  assert.equal(failure.restoreInterrupted, true);
  assert.equal(failure.status, 409);
  assert.equal(failure.retryable, true, '关掉客户端后重试即可');
  assert.equal(readSqliteValue(liveDb), 'live-data', '主库不能被继续覆盖');
  assert.equal(readSqliteValue(path.join(backupDir, DB_NAME)), 'backup-data', '备份本身不能被破坏');
});

test('覆盖成功后先落盘校验，再清理 undo 快照与中断标记', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const backupDir = makeBackup(root, 'backup-data');

  const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });
  assert.equal(restored.backupDir, undefined);
  assert.equal(restored.dir, backupDir);
  assert.equal(restored.interruptedRestore, null, '没有未完成的恢复时不应报告中断');
  assert.equal(readSqliteValue(liveDb), 'backup-data');
  assert.equal(fs.existsSync(path.join(root, MARKER_NAME)), false, '校验通过后才允许删除标记');
  assert.deepEqual(undoDirsIn(root), [], '校验通过后才允许删除 undo 快照');
});

test('覆盖后完整性校验失败时保留 undo 与标记，下次启动仍能回滚', { skip: !hasNodeSqlite }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const backupDir = makeBackup(root, 'backup-data');

  // 备份本身是完好的（assertBackupDbUsable 会通过），只让“覆盖主库”这一步写出半截数据。
  const fsOps = {
    copyFileSync: (source, target) => {
      if (path.resolve(target) === path.resolve(liveDb)) {
        fs.writeFileSync(target, 'half-written-garbage');
        return;
      }
      fs.copyFileSync(source, target);
    },
  };
  const failure = (() => {
    try {
      restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir, fsOps });
      return null;
    } catch (error) {
      return error;
    }
  })();

  assert.ok(failure, '校验失败必须失败关闭');
  assert.equal(failure.code, 'ERESTOREINCOMPLETE');
  assert.equal(failure.sessionDbPath, liveDb);
  assert.equal(failure.retryable, false);
  assert.equal(undoDirsIn(root).length, 1, '校验失败必须保留 undo 快照');
  const markerPath = path.join(root, MARKER_NAME);
  assert.ok(fs.existsSync(markerPath), '校验失败必须保留中断标记，下次启动才能回滚');

  // 下次启动的恢复链必须把覆盖前的库写回来。
  const recovery = recoverInterruptedRestore(root);
  assert.equal(recovery.recovered, true);
  assert.equal(readSqliteValue(liveDb), 'live-data', '回滚必须恢复覆盖前的数据');
  assert.equal(fs.existsSync(markerPath), false);
  assert.deepEqual(undoDirsIn(root), []);
});

test('恢复覆盖主库后，复用中的只读连接必须读到恢复后的数据', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const { db, stats } = countingSessionDb(liveDb);
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'live-data', '先建立并缓存只读连接');
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'live-data');
  assert.equal(stats.reads, 1, '同一路径必须复用同一个只读连接');

  const backupDir = makeBackup(root, 'backup-data');
  restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir });

  const rows = await db.all('SELECT v FROM t ORDER BY rowid;');
  assert.equal(rows[0].v, 'backup-data', '恢复后必须失效只读连接缓存，否则会一直返回恢复前的旧数据');
  assert.equal(stats.reads, 2, '恢复覆盖主库后必须重建只读连接');
});

test('恢复 meta 后即使 mtime 与大小不变也立即使自动同步配置缓存失效', (t) => {
  const root = tempRoot(t);
  const metaPath = path.join(root, 'meta.json');
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] });
  // 先让恢复函数补齐 sharedSessionPool 结构，确保第二次恢复只改同长度的账号值。
  const initial = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  mergeRestoredSharedPoolMeta(metaPath, { autoCopy: initial.autoCopy }, { enabled: false });
  // utimes 在本机按毫秒落盘，先把 mtime 收敛到整数毫秒再建立缓存指纹。
  const initialStat = fs.statSync(metaPath);
  fs.utimesSync(metaPath, initialStat.atime, new Date(Math.trunc(initialStat.mtimeMs)));
  assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-a'], '先建立旧配置缓存');

  const before = fs.statSync(metaPath);
  const current = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const backupMeta = {
    autoCopy: {
      ...current.autoCopy,
      targets: { ...current.autoCopy.targets, default: ['uid-b'] },
    },
  };
  mergeRestoredSharedPoolMeta(metaPath, backupMeta, { enabled: false });
  // 模拟粗粒度文件系统：内容变了，但缓存依赖的 mtime:size 指纹完全没变。
  fs.utimesSync(metaPath, before.atime, new Date(Math.trunc(before.mtimeMs)));
  const after = fs.statSync(metaPath);
  assert.equal(after.size, before.size, '测试前提是文件大小相同');
  assert.equal(after.mtimeMs, before.mtimeMs, '测试前提是 mtime 相同');

  assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-b'],
    '恢复写入必须主动失效缓存，不能继续使用恢复前的同步规则');
});

test('中断回滚写回 undo 快照后，复用中的只读连接必须读到回滚后的数据', { skip: !hasNodeSqlite }, async (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB_NAME);
  writeSqliteDb(liveDb, 'live-data');
  const { db, stats } = countingSessionDb(liveDb);
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'live-data');
  assert.equal(stats.reads, 1);

  const undoDir = path.join(root, undoDirName('5000'));
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, DB_NAME), 'undo-data');
  const markerPath = writeMarker(root, { undoDir });
  // 模拟“覆盖到一半”的主库：文件头都没了。
  fs.truncateSync(liveDb, 0);

  const recovery = recoverInterruptedRestore(root);
  assert.equal(recovery.recovered, true);
  assert.equal(readSqliteValue(liveDb), 'undo-data');
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal((await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v, 'undo-data',
    '回滚后必须失效只读连接缓存');
  assert.equal(stats.reads, 2, '回滚写回主库后必须重建只读连接');
});

// 恢复失败只在日志里留一行的话，用户回到面板只看到「请恢复备份」，看不到上次为什么
// 失败，只能反复点同一个按钮。失败原因必须落盘并出现在状态接口里。
function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

test('恢复失败一律写入可读原因，并随状态接口回到面板', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /const SHARED_POOL_RESTORE_ERROR_FILE = 'shared-pool-restore-error\.json'/, '失败原因要有落盘文件');
  assert.match(daemon, /replaceFileWithRetry\(\s*path\.join\(DATA_DIR, SHARED_POOL_RESTORE_ERROR_FILE\)/, '失败原因必须原子写入');
  assert.match(daemon, /restoreInterrupted: sharedPoolRestoreBlocked \|\| readSharedPoolRestoreError\(\)/,
    '状态接口要带回上次恢复失败原因，daemon 重启后仍然可见');
  const catchBlock = daemon.slice(daemon.indexOf('[shared-pool] 恢复备份失败'), daemon.indexOf('[shared-pool] 恢复备份失败') + 2600);
  assert.match(catchBlock, /else \{\s*\/\/[^]*?recordSharedPoolRestoreBlocked\(/, '非 ERESTORE 类失败也必须记录原因');
});

test('共享池未完成时三档都能走通：档位下面直接给恢复入口，开启失败自动转恢复', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /id="wbs-sess-pool-notice"/, '面板要有一行未完成提示');
  assert.match(inject, /id="wbs-sess-pool-notice-restore"/, '提示行必须给恢复备份按钮');
  assert.match(inject, /function updateSharedPoolNotice\(\)/, '提示行要按服务端状态渲染');
  assert.match(inject, /restoreInterrupted/, '提示行要显示上次恢复失败的真实原因');
  assert.match(inject, /function openSharedPoolRecoveryIfBlocked\(\)/, '被卡住时只能递上恢复确认');
  assert.match(inject, /if \(openSharedPoolRecoveryIfBlocked\(\)\) \{ renderSyncSettings\(\); return; \}/,
    '点共享会话池档位时先走恢复，不再弹必然失败的开启确认');
  assert.match(inject, /openSharedPoolRecoveryIfBlocked\(\);\s*\n\s*return;/,
    '开启失败并确认 recoveryRequired 后要直接转恢复确认');
  // 关闭档与同步会话档不经过恢复门禁：三层状态机任何一格都要能退出来。
  assert.doesNotMatch(inject, /recoveryRequired[^;]{0,80}confirmSessRisk/, '关闭与同步会话不受恢复状态拦截');
});

test('前端可补回阶段与共享池 journal 真实阶段枚举同口径，不再包含不存在的 PLANNED', () => {
  const { STAGES } = sharedPoolJournal;
  const expected = ['PREPARED', 'APPLYING', 'DB_COMMITTED', 'ROLLBACK_REQUIRED', 'RECOVERY_REQUIRED'];
  for (const stage of expected) {
    assert.ok(STAGES.includes(stage), 'journal 必须包含真实阶段 ' + stage);
  }
  assert.equal(STAGES.includes('PLANNED'), false, 'journal 从未定义 PLANNED 阶段');

  const inject = readSource('inject.js');
  const fnStart = inject.indexOf('function updateSharedPoolNotice()');
  assert.ok(fnStart > 0, '必须能定位 updateSharedPoolNotice');
  const block = inject.slice(fnStart, fnStart + 1800);
  const match = /var\s+repairable\s*=\s*([^;]+);/.exec(block);
  assert.ok(match, '必须能定位 repairable 阶段判定');
  const stages = Array.from(match[1].matchAll(/stage\s*===\s*'([A-Z_]+)'/g)).map((item) => item[1]);
  const unique = Array.from(new Set(stages)).sort();
  assert.deepEqual(unique, expected.slice().sort(),
    '可补回阶段必须与真实枚举一致：PREPARED/APPLYING/DB_COMMITTED/ROLLBACK_REQUIRED/RECOVERY_REQUIRED');
  assert.equal(stages.includes('PLANNED'), false, '前端不能再引用不存在的 PLANNED 阶段');
  for (const stage of stages) {
    assert.ok(STAGES.includes(stage), '前端阶段必须来自 journal STAGES: ' + stage);
  }
  assert.match(block, /repair\.hidden\s*=\s*!repairable;/, '补回按钮只在真实可补回阶段出现');
});

// 进池的语义只有一条：断掉全部逐条连接，改成所有会话和工作区都连全部账号，
// 去重合并后归属收回当前账号。任何一环只做一半，用户看到的就还是同步会话那套
// 复杂连线，或者切到池里却看不到别的账号的会话。
test('开池先断全部连接再连全部账号，已开池重复进入也归一并收回归属', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /function normalizeSharedPoolConnections\(\)/, '连接归一要有唯一入口');
  assert.match(daemon, /writeSharedSessionPool\(DATA_DIR, \{\}, \{ resetConnections: true \}\)/, '归一必须走同一个写盘入口');
  assert.match(daemon, /async function adoptSharedPoolNow\(reason\) \{[\s\S]{0,400}?normalizeSharedPoolConnections\(\)[\s\S]{0,200}?migrateSharedPoolOwnership\(uid, reason\)/,
    '连接归一与归属迁移必须一起做，不能只落一半');
  // 已在池里再点开启：不备份不删文件，但要把连接与归属重新摆正。
  assert.match(daemon, /if \(existing\.enabled\) \{[\s\S]{0,1400}?adoptSharedPoolNow\('shared-pool-normalize'\)/,
    '已开池重复开启必须走归一，不能直接 alreadyEnabled 返回');
  assert.match(daemon, /normalize: '整理全部账号连接'/, '归一操作要有可读的忙碌提示');
  // daemon 重启后旧版本留下的逐条名单也要清掉。
  assert.match(daemon, /启动时已把逐条连接归一为全部账号/);

  const inject = readSource('inject.js');
  // 图里池档只有一个汇点：图层藏过「全部账号」也不能让整张图一条线都没有。
  assert.match(inject, /var showAll = connGraphReadOnly\(\) \? true : layer\.allVisible\(\);/, '池里必须保留全部账号汇点');
  // 档位进图指纹：开池把连接改成全部账号时列表字段可能没变，不重画就会停在旧图上。
  assert.match(inject, /\(connGraphReadOnly\(\) \? 'pool' : 'rules'\)/, '池档要进图指纹');
  // 确认框与成功提示都要说清这一步做了什么。
  assert.match(inject, /现有逐条连接会全部断开 改为所有会话和工作区都连接全部账号/, '开池确认要说明全部断联再连全部账号');
  assert.match(inject, /所有会话已连接全部账号/, '成功提示要给出结果');
});

// 真实事故：去重删掉 21 条重复副本行后进程中断（journal 停在 DB_COMMITTED），
// 主库 39 行、备份库 60 行，客户端里就是「少了很多会话」。设计上不能再要求用户
// 退出客户端整体恢复，必须先原地补回。
test('去重中断一律先原地补回会话行，不等用户恢复备份', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /const sharedPoolRowRestore = require\('\.\/shared-pool-row-restore\.js'\)/,
    '补回逻辑收敛到可单测模块');
  assert.match(daemon, /function repairInterruptedSharedPoolDedupe\(reason\)/, '需要唯一修复入口');
  assert.match(daemon, /sharedPoolRowRestore\.planRowRestore\(\{[\s\S]{0,220}?backupDbPath: journal && journal\.backupDir/,
    '必须从去重前的备份库取缺失行');
  assert.match(daemon, /sharedPoolRowRestore\.applyRowRestore\(\{ plan, liveDbPath: sharedPoolSessionDbPath\(\) \}\)/,
    '写入必须落在当前主库');
  // 修复后复验，仍有缺行就不能清 journal。
  assert.match(daemon, /const verify = planSharedPoolRowRestore\(journal\);[\s\S]{0,320}?verify\.missing\.length/,
    '补回后必须复验缺失行');
  assert.match(daemon, /clearJournal\(DATA_DIR\);\s*\} catch \(error\) \{\s*return \{ repaired: false, reason: 'journal-clear-failed'/,
    'journal 清理失败要如实报错');
  // 启动期不再只告警：journal 未完成就直接修。
  assert.match(daemon, /检测到未完成的去重 journal stage=[\s\S]{0,300}?repairInterruptedSharedPoolDedupe\('startup'\)/,
    '启动期自动补回，用户不需要点任何按钮');
  // 开池失败（含去重中途抛错）同样先补回会话行。
  assert.match(daemon, /repairInterruptedSharedPoolDedupe\('dedupe-interrupted'\)/, '去重中断要补回');
  assert.match(daemon, /repairInterruptedSharedPoolDedupe\('enable-precheck'\)/, '开启前要先补回上次中断');
  // 去重只是可选清理：崩溃或失败一律降级为告警，不能把已落盘的开启报成失败。
  assert.doesNotMatch(daemon, /error\.backupDir = backup\.dir;\s*throw error;/, '去重失败不得上抛成开启失败');
  assert.match(daemon, /dedupeWarning = '重复副本未清理: '/, '去重失败要落成告警文案');
  // DB_COMMITTED 之后会话行已删：附件变化必须进入恢复状态，不能标成可直接清 journal 的 ROLLBACK_REQUIRED。
  assert.match(daemon, /verifyMessageSnapshot\(snapshotById\.get\(id\), PROFILE\.dataRoot\)\) \{[\s\S]{0,500}?markJournalFailure\(DATA_DIR, 'RECOVERY_REQUIRED', changeError\)/,
    'DB_COMMITTED 后文件变化要标记恢复状态');
  assert.doesNotMatch(daemon, /verifyMessageSnapshot\(snapshotById\.get\(id\), PROFILE\.dataRoot\)\) \{[\s\S]{0,500}?markJournalFailure\(DATA_DIR, 'ROLLBACK_REQUIRED'/,
    '不能再把已删行的失败标成可回滚');
  assert.doesNotMatch(daemon, /if \(stage === 'ROLLBACK_REQUIRED'\) \{\s*try \{ clearJournal\(DATA_DIR\)/,
    'ROLLBACK_REQUIRED 不能直接清 journal 跳过补回');
  // 顺序契约：开关先落盘 → 归属迁移 → 才读正文指纹去重。反过来任何一步崩掉，
  // 用户看到的就是「池没开、会话还在旧账号」。
  const enableSource = daemon.slice(daemon.indexOf('async function enableSharedSessionPool'), daemon.indexOf('// 恢复是“退出客户端'));
  const settingsAt = enableSource.indexOf("}, { autoCopy: { mode: 'off', allSessions: false }, resetConnections: true });");
  const migrateAt = enableSource.indexOf("migrateSharedPoolOwnership(uid, 'shared-pool-enable')");
  const fingerprintAt = enableSource.indexOf('const { candidateIds, membersById: candidatesById }');
  assert.ok(settingsAt > 0 && migrateAt > settingsAt && fingerprintAt > migrateAt,
    '开启顺序必须是先落盘开关、再迁移归属、最后才去重读指纹');
  // 接口：面板可以手动触发一次。
  assert.match(daemon, /body\.action === 'repair'[\s\S]{0,400}?repairInterruptedSharedPoolDedupe\('manual'\)/,
    '提供原地补回接口');
});

test('面板在去重中断时给出立即补回入口，成功后原位刷新列表', () => {
  const inject = readSource('inject.js');
  assert.match(inject, /id="wbs-sess-pool-notice-repair"[^>]*>立即补回会话</, '提示行要有补回按钮');
  assert.match(inject, /function repairSharedPoolSessions\(\)/, '补回要有唯一前端入口');
  assert.match(inject, /body: JSON\.stringify\(\{ action: 'repair' \}\)/, '补回必须走同一接口');
  assert.match(inject, /已补回 ' \+ rows \+ ' 条会话/, '成功提示要报补回条数');
  assert.match(inject, /function updateSharedPoolNotice\(\)[\s\S]{0,1400}?repairable/, '按钮只在可补回阶段出现');
  assert.match(inject, /repair\.hidden = !repairable;/, '不可补回阶段要收起按钮，避免误导');
  assert.match(inject, /toast\(\(error && error\.message\) \|\| '原地补回未完成 请使用恢复备份', true, root\)/,
    '补回失败要指出下一步');
});
