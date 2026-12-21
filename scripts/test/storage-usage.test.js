'use strict';

// 电脑页「占用清理」卡与后端统计服务：
// 布局差异、只读客户端数据统计、日志与同步备份清理、临时文件续清、
// 面板预览确认交互以及 daemon 路由校验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clientTemp = require('../client-temp.js');
const sessionSync = require('../session-sync.js');
const storageUsage = require('../storage-usage.js');
const { getWorkBuddyLaunchEnv } = require('../workbuddy-launch-env.js');

const ROOT = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(ROOT, 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const clientTempSource = fs.readFileSync(path.join(ROOT, 'scripts', 'client-temp.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const MB = 1024 * 1024;
const DAY = 86400000;
const WB_PROFILE = { id: 'workbuddy-cn', kind: 'workbuddy' };
const NOW_UI = 1764554400000;

function makeTempDir(t, prefix = 'workdaddy-storage-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });
  return dir;
}

function touch(file, bytes, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes || 0, 1));
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

function makeDirLink(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (_) { return false; }
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('存储布局按产品区分共享模型目录、备份目录与客户端数据根', (t) => {
  const shared = makeTempDir(t, 'workdaddy-shared-');
  const clientRoot = makeTempDir(t, 'workdaddy-client-');
  const cn = storageUsage.resolveStorageLayout({
    dataDir: shared,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'win32',
    sharedDataDir: () => shared,
  });
  assert.equal(cn.modelsDir, path.join(shared, 'models'));
  assert.equal(cn.syncBackupDir, path.join(shared, 'session-sync-backups'));
  assert.equal(cn.sharedPoolBackupDir, path.join(shared, 'shared-pool-backup'));
  assert.equal(cn.clientTempSupported, true, 'Windows WorkBuddy 支持临时文件清理');
  assert.deepEqual(plain(cn.clientDataRoots), [{ key: 'dataRoot', path: path.resolve(clientRoot) }]);

  const cnMac = storageUsage.resolveStorageLayout({
    dataDir: shared,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'darwin',
    sharedDataDir: shared,
  });
  assert.equal(cnMac.clientTempSupported, false, '非 Windows 不提供临时文件清理');

  const codeData = path.join(shared, 'profiles', 'codebuddy-cn');
  const userData = makeTempDir(t, 'workdaddy-code-user-');
  const code = storageUsage.resolveStorageLayout({
    dataDir: codeData,
    profile: {
      id: 'codebuddy-cn', kind: 'codebuddy',
      dataRoot: clientRoot, userDataRoot: userData, historyRoot: clientRoot,
    },
    platform: 'win32',
    sharedDataDir: shared,
  });
  assert.equal(code.modelsDir, path.join(shared, 'models'), '托管 profile 共用共享模型目录，不触发模型迁移');
  assert.equal(code.syncBackupDir, path.join(codeData, 'session-sync-backups'));
  assert.equal(code.clientTempSupported, true, 'Windows CodeDaddy 也支持临时文件清理');
  assert.equal(storageUsage.resolveStorageLayout({
    dataDir: codeData,
    profile: { id: 'codebuddy-cn', kind: 'codebuddy', customTarget: true },
    platform: 'win32', sharedDataDir: shared,
  }).clientTempSupported, false, '自定义目标不接管临时目录');
  assert.equal(storageUsage.resolveStorageLayout({
    dataDir: codeData,
    profile: { id: 'codebuddy-cn', kind: 'codebuddy' },
    platform: 'darwin', sharedDataDir: shared,
  }).clientTempSupported, false, '非 Windows 不提供 CodeDaddy 临时文件清理');
  assert.deepEqual(plain(code.clientDataRoots), [
    { key: 'dataRoot', path: path.resolve(clientRoot) },
    { key: 'userDataRoot', path: path.resolve(userData) },
  ], '重复的数据根只统计一次');

  const outside = makeTempDir(t, 'workdaddy-outside-');
  const custom = storageUsage.resolveStorageLayout({
    dataDir: outside,
    profile: { id: 'workbuddy-ai', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'win32',
    sharedDataDir: shared,
  });
  assert.equal(custom.modelsDir, path.join(outside, 'models'), '非托管目录使用自己的 models 目录');
  assert.equal(custom.clientTempSupported, true);

  assert.throws(() => storageUsage.resolveStorageLayout({ dataDir: 'relative/path' }), /数据目录必须是绝对路径/);
});

test('Windows 四产品启动时隔离 TEMP/TMP 到各自的客户端临时目录', (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-launch-env-');
  const dataRoot = path.join(dataDir, 'client-root');
  const baseEnv = { Path: 'C:\\Windows', temp: 'C:\\inherit', TMP: 'C:\\inherit' };
  for (const id of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const profile = { id, dataRoot };
    const env = getWorkBuddyLaunchEnv(profile, dataDir, 'win32', baseEnv);
    const expected = path.join(dataDir, 'client-tmp', id);
    assert.equal(env.TEMP, expected, `${id} 的 TEMP 必须指向独立临时目录`);
    assert.equal(env.TMP, expected, `${id} 的 TMP 必须指向独立临时目录`);
    assert.equal(env.temp, undefined, 'Windows 环境变量名大小写不敏感，旧别名必须移除');
    assert.equal(fs.statSync(expected).isDirectory(), true, `${id} 的临时目录必须创建`);
    if (id.startsWith('workbuddy-')) {
      assert.match(env.WORKBUDDY_UPDATE_URL, /^https:\/\//);
      assert.equal(env.WORKBUDDY_CONFIG_DIR, dataRoot);
    } else {
      assert.equal(env.WORKBUDDY_UPDATE_URL, undefined, 'CodeDaddy 不写 WorkBuddy 更新源覆盖');
      assert.equal(env.WORKBUDDY_CONFIG_DIR, undefined, 'CodeDaddy 不写 WorkBuddy 配置目录覆盖');
    }
  }
  const darwin = getWorkBuddyLaunchEnv({ id: 'codebuddy-cn', dataRoot }, dataDir, 'darwin', baseEnv);
  assert.deepEqual(darwin, baseEnv, '非 Windows 保持原环境');
  const custom = getWorkBuddyLaunchEnv({ id: 'workbuddy-cn', dataRoot, customTarget: true }, dataDir, 'win32', baseEnv);
  assert.deepEqual(custom, baseEnv, '自定义目标保持原环境');
  assert.throws(
    () => getWorkBuddyLaunchEnv({ id: 'codebuddy-cn', dataRoot }, 'relative', 'win32', baseEnv),
    /数据目录不是绝对路径/
  );
});

test('measureTree 不跟随符号链接且对缺失目录容错', async (t) => {
  const root = makeTempDir(t, 'workdaddy-measure-');
  const data = path.join(root, 'data');
  const external = makeTempDir(t, 'workdaddy-external-');
  touch(path.join(data, 'a.txt'), 100);
  touch(path.join(data, 'sub', 'b.txt'), 50);
  touch(path.join(external, 'big.bin'), 4096);
  const linked = makeDirLink(external, path.join(data, 'link'));
  assert.equal(linked, true, '需要能创建目录链接来验证不跟随符号链接');

  const measured = await storageUsage.measureTree(data);
  assert.equal(measured.bytes, 150);
  assert.equal(measured.files, 2);
  assert.equal(measured.incomplete, false);

  const missing = await storageUsage.measureTree(path.join(root, 'missing'));
  assert.deepEqual(plain(missing), { bytes: 0, files: 0, incomplete: false });

  const file = await storageUsage.measureTree(path.join(data, 'a.txt'));
  assert.deepEqual(plain(file), { bytes: 100, files: 1, incomplete: false });
});

test('inspectClientData 只读统计并区分会话转录与附属数据', async (t) => {
  const shared = makeTempDir(t, 'workdaddy-shared-');
  const clientRoot = makeTempDir(t, 'workdaddy-client-');
  const external = makeTempDir(t, 'workdaddy-client-ext-');
  touch(path.join(clientRoot, 'projects', 'a.jsonl'), 100);
  touch(path.join(clientRoot, 'projects', 'nested', 'b.jsonl'), 50);
  touch(path.join(clientRoot, 'history', 'h.json'), 20);
  touch(path.join(clientRoot, 'workbuddy.db'), 10);
  touch(path.join(clientRoot, 'workbuddy.db-wal'), 5);
  touch(path.join(clientRoot, 'other', 'x.bin'), 30);
  touch(path.join(external, 'ignored.bin'), 999);
  const linked = makeDirLink(external, path.join(clientRoot, 'linked'));
  assert.equal(linked, true);

  const layout = storageUsage.resolveStorageLayout({
    dataDir: path.join(shared, 'profiles', 'workbuddy-cn'),
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot },
    platform: 'win32',
    sharedDataDir: shared,
  });
  const result = await storageUsage.inspectClientData(layout);
  assert.equal(result.readOnly, true);
  assert.equal(result.incomplete, false);
  assert.equal(result.files, 6);
  assert.equal(result.bytes, 215);
  assert.deepEqual(plain(result.transcripts), { bytes: 185, files: 5 });
  assert.deepEqual(plain(result.ancillary), { bytes: 30, files: 1 });
  assert.deepEqual(plain(result.roots), [{ key: 'dataRoot', bytes: 215, files: 6 }]);
});

test('日志预览只给匿名条目，执行时保留当前日志与近期更新日志', (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-logs-');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const old = new Date(now - 8 * DAY);
  const recent = new Date(now - 1 * DAY);
  touch(path.join(dataDir, 'daemon.log'), 1000, recent);
  touch(path.join(dataDir, 'daemon.log.1'), 200, recent);
  touch(path.join(dataDir, 'daemon.log.2'), 300, recent);
  touch(path.join(dataDir, 'daemon.log.old'), 400, recent);
  touch(path.join(dataDir, 'daemon.log.bak'), 100, recent);
  touch(path.join(dataDir, 'notes.txt'), 50, old);
  touch(path.join(dataDir, 'update', 'apply.log'), 500, old);
  touch(path.join(dataDir, 'update', 'update-debug.log'), 600, recent);
  const external = makeTempDir(t, 'workdaddy-log-ext-');
  touch(path.join(external, 'keep.bin'), 70, old);
  const linkFile = path.join(dataDir, 'link.log.old');
  let linked = makeDirLink(external, linkFile);
  assert.equal(linked, true);

  const service = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, now: () => now,
  });
  const plan = service.previewLogCleanup();
  assert.equal(plan.cleanableCount, 5);
  assert.equal(plan.cleanableBytes, 1500);
  assert.equal(plan.totalFiles, 7, '符号链接与普通文件不计入日志');
  assert.equal(plan.totalBytes, 3100);
  assert.equal(plan.auxMaxAgeDays, 7);
  for (const item of plan.items) {
    assert.deepEqual(Object.keys(plain(item)).sort(), ['bytes', 'kind', 'modifiedAt'], '预览不下发日志文件名');
  }

  const result = service.runLogCleanup();
  assert.deepEqual(plain(result), { removed: 5, removedBytes: 1500, skipped: 0 });
  for (const kept of ['daemon.log', 'notes.txt', path.join('update', 'update-debug.log')]) {
    assert.equal(fs.existsSync(path.join(dataDir, kept)), true, '应保留: ' + kept);
  }
  for (const removed of ['daemon.log.1', 'daemon.log.2', 'daemon.log.old', 'daemon.log.bak', path.join('update', 'apply.log')]) {
    assert.equal(fs.existsSync(path.join(dataDir, removed)), false, '应清理: ' + removed);
  }
  assert.equal(fs.existsSync(path.join(external, 'keep.bin')), true, '符号链接目标不能被删除');
});

test('同步备份清理按保留份数与天数执行，待恢复备份始终保留', (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-backups-');
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const hour = 3600000;
  const addBackup = (name, status, ageMs, bytes = 100) => {
    const dir = path.join(backupRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    if (status !== null) fs.writeFileSync(path.join(dir, 'journal.json'), JSON.stringify({ status }));
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(bytes, 2));
    const time = new Date(now - ageMs);
    fs.utimesSync(dir, time, time);
    return dir;
  };
  addBackup('sync-committed', 'committed', 2 * hour, 100);
  addBackup('sync-rolled', 'rolled-back', 3 * hour, 200);
  addBackup('sync-recovery', 'recovery-needed', 4 * hour, 300);
  addBackup('sync-committing', 'committing', 5 * hour, 400);
  addBackup('sync-prepared-new', 'prepared', 1 * hour, 500);
  addBackup('sync-nostatus-new', null, 2 * hour, 600);
  addBackup('sync-prepared-old', 'prepared', 40 * DAY, 700);
  addBackup('sync-nostatus-old', null, 50 * DAY, 800);
  fs.mkdirSync(path.join(backupRoot, 'other'), { recursive: true });
  fs.writeFileSync(path.join(backupRoot, 'sync-file'), 'not a dir');

  const options = { now, keepCount: 1, maxAgeDays: 30 };
  const plan = sessionSync.planSyncBackupCleanup(backupRoot, {
    now, keepCount: 1, maxAgeDays: 30, measureBytes: true,
  });
  assert.equal(plan.totalCount, 8);
  assert.equal(plan.retainedRecovery, 2);
  assert.equal(plan.pendingCount, 4);
  assert.equal(plan.removableCount, 5, '已完成备份总可清理，过期或超出保留份数的待定备份可清理');
  const reasons = plan.items.map((item) => item.name + ':' + item.reason).sort();
  assert.deepEqual(reasons, [
    'sync-committed:completed',
    'sync-nostatus-new:over-limit',
    'sync-nostatus-old:expired',
    'sync-prepared-old:expired',
    'sync-rolled:completed',
  ]);

  const preview = storageUsage.previewSyncBackupCleanup(dataDir, options);
  assert.equal(preview.cleanableCount, 5);
  assert.equal(preview.keepCount, 1);
  assert.equal(preview.maxAgeDays, 30);
  assert.equal(preview.retainedRecovery, 2);
  assert.equal(preview.totalCount, 8);
  for (const item of preview.items) {
    assert.deepEqual(Object.keys(plain(item)).sort(), ['bytes', 'files', 'modifiedAt', 'reason'],
      '预览只回匿名占用信息，不带备份目录名');
  }
  const expectedBytes = preview.cleanableBytes;

  const run = storageUsage.runSyncBackupCleanup(dataDir, options);
  assert.equal(run.removed, 5);
  assert.equal(run.removedBytes, expectedBytes);
  assert.equal(run.skipped, 0);
  assert.equal(run.retainedRecovery, 2);
  for (const kept of ['sync-recovery', 'sync-committing', 'sync-prepared-new', 'other']) {
    assert.equal(fs.existsSync(path.join(backupRoot, kept)), true, '应保留: ' + kept);
  }
  assert.equal(fs.existsSync(path.join(backupRoot, 'sync-file')), true);
  for (const removed of ['sync-committed', 'sync-rolled', 'sync-nostatus-new', 'sync-nostatus-old', 'sync-prepared-old']) {
    assert.equal(fs.existsSync(path.join(backupRoot, removed)), false, '应清理: ' + removed);
  }

  // 缺省保留份数：仅按 30 天清理，不误删近期待定备份。
  const legacyRoot = path.join(dataDir, 'legacy-sync');
  const recentPending = path.join(legacyRoot, 'sync-recent');
  const oldPending = path.join(legacyRoot, 'sync-old');
  const completed = path.join(legacyRoot, 'sync-done');
  for (const dir of [recentPending, oldPending, completed]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(recentPending, 'journal.json'), JSON.stringify({ status: 'prepared' }));
  fs.writeFileSync(path.join(oldPending, 'journal.json'), JSON.stringify({ status: 'prepared' }));
  fs.writeFileSync(path.join(completed, 'journal.json'), JSON.stringify({ status: 'committed' }));
  fs.utimesSync(recentPending, new Date(now - DAY), new Date(now - DAY));
  fs.utimesSync(oldPending, new Date(now - 31 * DAY), new Date(now - 31 * DAY));
  const legacyPlan = sessionSync.planSyncBackupCleanup(legacyRoot, {
    now, maxAgeMs: 30 * DAY, measureBytes: false,
  });
  assert.deepEqual(legacyPlan.items.map((item) => item.name).sort(), ['sync-done', 'sync-old'],
    '缺省情况下清理已完成与超过 30 天的待定备份，近期待定备份保留');
  const legacyRun = sessionSync.pruneSyncBackups(legacyRoot, { now, maxAgeMs: 30 * DAY });
  assert.equal(legacyRun.removed, 2);
  assert.equal(fs.existsSync(recentPending), true);
  assert.equal(fs.existsSync(oldPending), false);
  assert.equal(fs.existsSync(completed), false);
  assert.equal(sessionSync.inspectSyncBackups(legacyRoot).count, 1);
});

test('客户端临时文件扫描不设条数或时长上限，并统计文件数', async (t) => {
  assert.doesNotMatch(clientTempSource, /MAX_ENTRIES|SCAN_TIMEOUT_MS|budget\.deadline/, '不能保留条目或时长截断');
  const dataDir = makeTempDir(t, 'workdaddy-temp-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const old = new Date(Date.now() - 10 * DAY);
  for (let index = 0; index < 40; index++) {
    touch(path.join(root, 'entry-' + index, 'file.bin'), 10, old);
    fs.utimesSync(path.join(root, 'entry-' + index), old, old);
  }
  const data = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(data.supported, true);
  assert.equal(data.cleanableCount, 40);
  assert.equal(data.files, 40);
  assert.equal(data.cleanableFiles, 40);
  assert.equal(data.cleanableBytes, 400);
  assert.equal(data.listTruncated, false);

  const settings = clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'win32');
  assert.deepEqual(plain(settings), { supported: true, retentionDays: 7, pending: false, lastResult: null });
  const codeSettings = clientTemp.readClientTempSettings(dataDir, { id: 'codebuddy-cn' }, 'win32');
  assert.equal(codeSettings.supported, true, 'Windows CodeDaddy 也支持临时文件清理');
  assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, { id: 'other-client' }, 'win32')), { supported: false });
  assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, { id: 'codebuddy-cn', customTarget: true }, 'win32')), { supported: false });
  assert.deepEqual(plain(clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'darwin')), { supported: false });
  const codeRequest = clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn' }, true, 'win32');
  assert.equal(codeRequest.supported, true);
  assert.equal(codeRequest.pending, true);
  assert.throws(() => clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn', customTarget: true }, true, 'win32'),
    /仅 Windows 支持布尔值清理请求/);
});

test('客户端临时文件按产品前缀扫描系统临时目录，不混入其它产品', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-prefix-data-');
  const systemTemp = makeTempDir(t, 'workdaddy-prefix-sys-');
  const now = Date.now();
  const old = new Date(now - 10 * DAY);
  const fresh = new Date(now - DAY);
  // 系统临时目录里混放两个产品的临时项目与更新缓存。
  touch(path.join(systemTemp, 'codebuddy-old', 'cache.bin'), 1200, old);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-old'), old, old);
  touch(path.join(systemTemp, 'codebuddy-update-1', 'Setup.exe'), 900, old);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-update-1'), old, old);
  touch(path.join(systemTemp, 'codebuddy-fresh', 'x.bin'), 300, fresh);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-fresh'), fresh, fresh);
  touch(path.join(systemTemp, 'workbuddy-old', 'cache.bin'), 700, old);
  fs.utimesSync(path.join(systemTemp, 'workbuddy-old'), old, old);
  touch(path.join(systemTemp, 'unrelated-old', 'x.bin'), 500, old);
  fs.utimesSync(path.join(systemTemp, 'unrelated-old'), old, old);
  touch(path.join(systemTemp, 'codebuddy-old-file.tmp'), 50, old);

  const code = await clientTemp.inspectClientTemp(dataDir, { id: 'codebuddy-cn', kind: 'codebuddy' }, 'win32', { systemTempDir: systemTemp });
  assert.equal(code.supported, true);
  assert.equal(code.bytes, 1200 + 900 + 300 + 50, '只统计 codebuddy- 前缀，不把 workbuddy- 与无关目录算进来');
  assert.equal(code.files, 4);
  assert.equal(code.cleanableCount, 2, '过期目录与过期普通文件可清理，更新缓存不算');
  assert.equal(code.cleanableBytes, 1250);
  assert.equal(code.cleanableFiles, 2);
  assert.doesNotMatch(JSON.stringify(code), /codebuddy-old|workbuddy-old|Setup\.exe/, '匿名清单不下发名称');

  const wb = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(wb.bytes, 700, 'WorkBuddy 只统计 workbuddy- 前缀，不串到 CodeDaddy');
  assert.equal(wb.cleanableBytes, 700);
  assert.equal(wb.cleanableCount, 1);

  // 清理只删当前产品前缀且已过期的项，更新缓存与其它产品保持不动。
  clientTemp.requestClientTempCleanup(dataDir, { id: 'codebuddy-cn', kind: 'codebuddy' }, true, 'win32');
  const stateFile = path.join(dataDir, 'client-temp-cleanup-codebuddy-cn.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.requestedAt = now;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const run = await clientTemp.runPendingClientTempCleanup(dataDir, { id: 'codebuddy-cn', kind: 'codebuddy' }, {
    platform: 'win32', isStopped: () => true, systemTempDir: systemTemp,
  });
  assert.equal(run.removedEntries, 2);
  assert.equal(run.removedBytes, 1250);
  assert.equal(fs.existsSync(path.join(systemTemp, 'codebuddy-old')), false);
  assert.equal(fs.existsSync(path.join(systemTemp, 'codebuddy-old-file.tmp')), false);
  for (const kept of ['codebuddy-update-1', 'codebuddy-fresh', 'workbuddy-old', 'unrelated-old']) {
    assert.equal(fs.existsSync(path.join(systemTemp, kept)), true, '必须保留: ' + kept);
  }
});

test('临时文件清理按请求时间判断过期并跨启动续清直到全部完成', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-temp-run-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-run-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const now = Date.now();
  const old30 = new Date(now - 30 * DAY);
  const old25 = new Date(now - 25 * DAY);
  touch(path.join(root, 'old30.bin'), 30, old30);
  touch(path.join(root, 'old25.bin'), 20, old25);

  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, true, 'win32');
  const stateFile = path.join(dataDir, 'client-temp-cleanup-workbuddy-cn.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.requestedAt = now - 20 * DAY;
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const pendingView = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(pendingView.pending, true);
  assert.equal(pendingView.cleanableCount, 1, '已安排清理后按请求时间减 7 天作为截止时间');
  assert.equal(pendingView.cleanableBytes, 30);

  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, false, 'win32');
  const normalView = await clientTemp.inspectClientTemp(dataDir, WB_PROFILE, 'win32', { systemTempDir: systemTemp });
  assert.equal(normalView.pending, false);
  assert.equal(normalView.cleanableCount, 2, '未安排清理时按当前时间减 7 天判断');
  assert.equal(normalView.cleanableBytes, 50);

  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, true, 'win32');
  const requested = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  for (const name of ['second-a.bin', 'second-b.bin', 'second-c.bin']) {
    touch(path.join(root, name), 100, new Date(requested.requestedAt - 9 * DAY));
  }
  const lockFile = path.join(dataDir, '.client-temp-cleanup-workbuddy-cn.lock');

  // 第一次启动：删除预算已耗尽，一项都不删但保留同一请求等待下次续清。
  const expired = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', isStopped: () => true, deleteBudgetMs: 100, systemTempDir: systemTemp,
    clock: (() => { const values = [1000, 2000]; let index = 0; return () => values[Math.min(index++, values.length - 1)]; })(),
  });
  assert.equal(expired.remaining, 5);
  assert.equal(expired.removedEntries, 0);
  assert.equal(expired.incomplete, true);
  assert.equal(fs.existsSync(lockFile), false, '到期退出也要释放锁');
  const afterFirst = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterFirst.pending, true);
  assert.equal(afterFirst.id, requested.id, '续清沿用同一个请求标识');
  assert.equal(afterFirst.requestedAt, requested.requestedAt, '续清沿用原请求时间');
  assert.equal(afterFirst.lastResult.remaining, 5);
  assert.equal(afterFirst.lastResult.finishedAt, 0);

  // 第二次启动：只来得及删一项，剩余项继续保持待清理。
  const partial = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', isStopped: () => true, deleteBudgetMs: 100, systemTempDir: systemTemp,
    clock: (() => { const values = [1000, 1050, 1200]; let index = 0; return () => values[Math.min(index++, values.length - 1)]; })(),
  });
  assert.equal(partial.removedEntries, 1);
  assert.equal(partial.remaining, 4);
  assert.equal(partial.incomplete, true);
  const afterSecond = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterSecond.pending, true);
  assert.equal(afterSecond.id, requested.id);
  assert.equal(afterSecond.lastResult.remaining, 4);
  assert.equal(fs.existsSync(lockFile), false);
  const remainingOnDisk = fs.readdirSync(root);
  assert.equal(remainingOnDisk.length, 4);

  // 第三次启动：剩余项全部清理完成，状态解除待清理并记录完成时间。
  const finished = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', isStopped: () => true, systemTempDir: systemTemp,
  });
  assert.equal(finished.removedEntries, 4);
  assert.equal(finished.remaining, undefined);
  assert.equal(fs.existsSync(lockFile), false);
  const afterThird = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterThird.pending, false);
  assert.equal(afterThird.lastResult.remaining, 0);
  assert.ok(afterThird.lastResult.finishedAt > 0);
  assert.deepEqual(fs.readdirSync(root), []);
  const finalSettings = clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'win32');
  assert.equal(finalSettings.pending, false);
  assert.equal(finalSettings.lastResult.removedEntries, 4);
  const notRequested = await clientTemp.runPendingClientTempCleanup(dataDir, WB_PROFILE, { platform: 'win32', systemTempDir: systemTemp });
  assert.equal(notRequested.skipped, 'not-requested');

  const corruptDir = makeTempDir(t, 'workdaddy-temp-corrupt-');
  fs.writeFileSync(path.join(corruptDir, 'client-temp-cleanup-workbuddy-cn.json'), '{bad');
  assert.throws(() => clientTemp.readClientTempSettings(corruptDir, WB_PROFILE, 'win32'),
    /临时文件清理设置无法读取 请检查数据目录/);
});

test('存储统计服务后台扫描并缓存，清理接口同步刷新对应分类', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-service-');
  const clientRoot = makeTempDir(t, 'workdaddy-service-client-');
  const systemTemp = makeTempDir(t, 'workdaddy-service-sys-');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const old = new Date(Date.now() - 10 * DAY);

  touch(path.join(dataDir, 'daemon.log'), 3);
  touch(path.join(dataDir, 'daemon.log.1'), 9);
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const committed = path.join(backupRoot, 'sync-committed');
  fs.mkdirSync(committed, { recursive: true });
  fs.writeFileSync(path.join(committed, 'journal.json'), JSON.stringify({ status: 'committed' }));
  fs.writeFileSync(path.join(committed, 'blob.bin'), Buffer.alloc(100, 3));
  const recovery = path.join(backupRoot, 'sync-recovery');
  fs.mkdirSync(recovery, { recursive: true });
  fs.writeFileSync(path.join(recovery, 'journal.json'), JSON.stringify({ status: 'recovery-needed' }));
  touch(path.join(dataDir, 'models', 'm1.bin'), 40);
  touch(path.join(dataDir, 'shared-pool-backup', 'p.bin'), 60);
  touch(path.join(clientRoot, 'projects', 'a.jsonl'), 80);
  touch(path.join(clientRoot, 'other', 'o.bin'), 20);
  const tempRoot = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  touch(path.join(tempRoot, 'old.tmp'), 50, old);
  touch(path.join(tempRoot, 'fresh.tmp'), 7);

  const service = storageUsage.createStorageUsageService({
    dataDir,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy', dataRoot: clientRoot, capabilities: { clientTempCleanup: true } },
    platform: 'win32',
    systemTempDir: systemTemp,
    sharedDataDir: () => dataDir,
    now: () => now,
  });
  const initial = service.getOverview({});
  assert.equal(initial.refreshing, true, '首次请求立即返回后台扫描状态，不阻塞 UI');
  assert.equal(initial.categories.logs.scanning, true);
  assert.equal(initial.categories.clientTemp.scanning, true);
  await service.refresh();
  const overview = plain(service.getOverview({}));
  assert.equal(overview.refreshing, false);
  assert.equal(overview.profile.id, 'workbuddy-cn');
  assert.equal(overview.profile.kind, 'workbuddy');
  assert.ok(overview.updatedAt > 0);
  assert.equal(overview.categories.logs.cleanableCount, 1);
  assert.equal(overview.categories.logs.cleanableBytes, 9);
  assert.equal(overview.categories.logs.bytes, 12);
  assert.equal(overview.categories.logs.files, 2);
  assert.equal(overview.categories.backups.cleanableCount, 1);
  assert.equal(overview.categories.backups.sync.count, 2);
  assert.equal(overview.categories.backups.sync.recoveryCount, 1);
  assert.equal(overview.categories.backups.models.bytes, 40);
  assert.equal(overview.categories.backups.pool.bytes, 60);
  assert.equal(overview.categories.clientData.readOnly, true);
  assert.equal(overview.categories.clientData.bytes, 100);
  assert.deepEqual(overview.categories.clientData.transcripts, { bytes: 80, files: 1 });
  assert.deepEqual(overview.categories.clientData.ancillary, { bytes: 20, files: 1 });
  assert.equal(overview.categories.clientTemp.supported, true);
  assert.equal(overview.categories.clientTemp.cleanableCount, 1);
  assert.equal(overview.categories.clientTemp.cleanableBytes, 50);
  assert.equal(overview.categories.clientTemp.files, 2);
  assert.equal(overview.categories.clientTemp.retentionDays, 7);

  const tempView = plain(service.getClientTemp());
  assert.equal(tempView.scanning, false);
  assert.equal(tempView.pending, false);
  assert.equal(tempView.cleanableBytes, 50);

  // 缓存期内不重新扫描；强制刷新后才更新统计。
  touch(path.join(tempRoot, 'second.tmp'), 30, old);
  assert.equal(service.getOverview({}).categories.clientTemp.cleanableBytes, 50);
  await flush();
  assert.equal(service.getOverview({}).categories.clientTemp.cleanableBytes, 50);
  const forced = service.getClientTemp({ refresh: true });
  assert.equal(forced.scanning, true);
  await service.refresh('clientTemp');
  const refreshed = plain(service.getOverview({ refresh: true }));
  assert.equal(refreshed.refreshing, true);
  await service.refresh();
  assert.equal(plain(service.getClientTemp()).cleanableBytes, 80);

  // 服务方法名与模块级函数同名时仍必须调用模块函数，而不是递归自身。
  const logPreview = plain(service.previewLogCleanup());
  assert.equal(logPreview.cleanableCount, 1);
  assert.equal(logPreview.cleanableBytes, 9);
  const backupPreview = plain(service.previewSyncBackupCleanup());
  assert.equal(backupPreview.keepCount, 1);
  assert.equal(backupPreview.maxAgeDays, 30);
  assert.equal(backupPreview.cleanableCount, 1);
  assert.equal(backupPreview.retainedRecovery, 1);
  const logRun = plain(service.runLogCleanup());
  assert.deepEqual(logRun, { removed: 1, removedBytes: 9, skipped: 0 });
  const backupRun = plain(service.runSyncBackupCleanup());
  assert.equal(backupRun.removed, 1);
  assert.equal(backupRun.retainedRecovery, 1);
  await service.refresh();
  const after = plain(service.getOverview({}));
  assert.equal(after.categories.logs.cleanableCount, 0);
  assert.equal(after.categories.logs.files, 1);
  assert.equal(after.categories.backups.sync.count, 1);
  assert.equal(after.categories.backups.sync.recoveryCount, 1);
  assert.equal(after.categories.backups.cleanableCount, 0);
  assert.equal(after.categories.backups.models.bytes, 40);
  assert.equal(after.categories.backups.pool.bytes, 60);
});

test('存储统计缓存落盘后重启毫秒级返回 清理核对命中缓存不再重扫', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-usage-cache-');
  const systemTemp = makeTempDir(t, 'workdaddy-usage-cache-sys-');
  const now = Date.now();
  const old = new Date(now - 40 * DAY);
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  touch(path.join(dataDir, 'daemon.log'), 3, old);
  touch(path.join(dataDir, 'daemon.log.1'), 9, old);
  const profile = { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { clientTempCleanup: true } };
  const options = {
    dataDir, profile, platform: 'win32', systemTempDir: systemTemp,
    sharedDataDir: () => dataDir, now: () => now,
  };
  const service = storageUsage.createStorageUsageService(options);
  await service.refresh();
  const cacheFile = path.join(dataDir, 'storage-usage-cache.json');
  assert.ok(fs.existsSync(cacheFile), '统计结果与核对清单必须落盘缓存');

  const restarted = storageUsage.createStorageUsageService(options);
  const overviewStart = process.hrtime.bigint();
  const overview = plain(restarted.getOverview({}));
  const overviewMs = Number(process.hrtime.bigint() - overviewStart) / 1e6;
  assert.equal(overview.refreshing, false, '缓存命中时不应等待后台扫描');
  assert.equal(overview.categories.logs.cleanableCount, 1);
  assert.equal(overview.categories.logs.cleanableBytes, 9);
  assert.equal(overview.categories.logs.bytes, 12);
  assert.ok(overviewMs < 50, `重启后概览应毫秒级返回，实际 ${overviewMs.toFixed(2)}ms`);

  touch(path.join(dataDir, 'daemon.log.2'), 500, old);
  const previewStart = process.hrtime.bigint();
  const preview = plain(restarted.previewLogCleanup());
  const previewMs = Number(process.hrtime.bigint() - previewStart) / 1e6;
  assert.equal(preview.cleanableCount, 1, '核对直接复用缓存清单');
  assert.equal(preview.cleanableBytes, 9);
  assert.ok(previewMs < 50, `清理核对应毫秒级返回，实际 ${previewMs.toFixed(2)}ms`);

  fs.writeFileSync(cacheFile, '{bad');
  const warmService = storageUsage.createStorageUsageService(options);
  warmService.warm();
  assert.equal(warmService.getOverview({}).categories.logs.scanning, true, '预热会触发后台扫描');
  const fresh = storageUsage.createStorageUsageService(options);
  assert.equal(fresh.getOverview({}).refreshing, true, '损坏缓存不影响重新统计');
  await warmService.refresh();
});

test('存储统计服务对不支持的临时文件平台与损坏设置给出明确状态', async (t) => {
  assert.throws(() => storageUsage.createStorageUsageService({ dataDir: '' }), /数据目录必须是绝对路径/);
  const dataDir = makeTempDir(t, 'workdaddy-service-unsupported-');
  const systemTemp = makeTempDir(t, 'workdaddy-service-unsupported-sys-');
  const codeSupportedView = plain(storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'codebuddy-cn', kind: 'codebuddy', capabilities: { clientTempCleanup: true } },
    platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir,
  }).getClientTemp());
  assert.equal(codeSupportedView.supported, true, 'Windows CodeDaddy 使用自己的临时目录统计');
  const codeService = storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'codebuddy-cn', kind: 'codebuddy', capabilities: { clientTempCleanup: false } },
    platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir,
  });
  const unsupported = plain(codeService.getClientTemp());
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.scanning, false);
  assert.equal(unsupported.cleanableItems, undefined);

  const macService = storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { clientTempCleanup: true } },
    platform: 'darwin', sharedDataDir: dataDir,
  });
  assert.equal(plain(macService.getClientTemp()).supported, false);

  fs.writeFileSync(path.join(dataDir, 'client-temp-cleanup-workbuddy-cn.json'), '{bad');
  const brokenService = storageUsage.createStorageUsageService({
    dataDir, profile: { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { clientTempCleanup: true } },
    platform: 'win32', systemTempDir: systemTemp, sharedDataDir: dataDir,
  });
  const broken = plain(brokenService.getClientTemp());
  assert.equal(broken.supported, true);
  assert.match(broken.error, /临时文件清理设置无法读取/);
  await brokenService.refresh('clientTemp');
  const after = plain(brokenService.getClientTemp());
  assert.equal(after.updatedAt, 0);
  assert.match(after.error, /临时文件清理设置无法读取/);
});

test('临时文件立即清理先预览匿名清单 按 7 天截止清理并记录摘要', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-temp-now-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-now-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const now = Date.now();
  const old10 = new Date(now - 10 * DAY);
  const old8 = new Date(now - 8 * DAY);
  const fresh3 = new Date(now - 3 * DAY);
  touch(path.join(root, 'old-a', 'x.bin'), 300, old10);
  fs.utimesSync(path.join(root, 'old-a'), old10, old10);
  touch(path.join(root, 'old-b.bin'), 200, old8);
  touch(path.join(root, 'fresh.bin'), 900, fresh3);
  touch(path.join(systemTemp, 'workbuddy-old', 'y.bin'), 700, old10);
  fs.utimesSync(path.join(systemTemp, 'workbuddy-old'), old10, old10);
  touch(path.join(systemTemp, 'workbuddy-update-9', 'Setup.exe'), 500, old10);
  fs.utimesSync(path.join(systemTemp, 'workbuddy-update-9'), old10, old10);
  touch(path.join(systemTemp, 'other-old', 'z.bin'), 400, old10);
  fs.utimesSync(path.join(systemTemp, 'other-old'), old10, old10);

  const preview = plain(await clientTemp.previewClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', systemTempDir: systemTemp,
  }));
  assert.equal(preview.supported, true);
  assert.equal(preview.retentionDays, 7);
  assert.equal(preview.cleanableCount, 3, '只有 7 天未修改且安全的项目进入清单');
  assert.equal(preview.cleanableBytes, 1200);
  assert.equal(preview.totalBytes, 1200 + 900 + 500, '其它产品的临时目录不计入占用');
  assert.equal(preview.items.length, 3);
  assert.deepEqual(plain(preview.items.map((item) => item.bytes).sort((a, b) => a - b)), [200, 300, 700]);
  assert.doesNotMatch(JSON.stringify(preview), /old-a|old-b|workbuddy-update|Setup\.exe/, '预览清单匿名，不回传项目名');
  assert.equal(fs.existsSync(path.join(root, 'old-a')), true, '预览只读，不删除任何项目');

  const run = plain(await clientTemp.runClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', systemTempDir: systemTemp,
  }));
  assert.equal(run.removed, 3);
  assert.equal(run.removedBytes, 1200);
  assert.equal(run.skipped, 0);
  assert.equal(run.incomplete, false);
  assert.equal(fs.existsSync(path.join(root, 'old-a')), false);
  assert.equal(fs.existsSync(path.join(root, 'old-b.bin')), false);
  assert.equal(fs.existsSync(path.join(systemTemp, 'workbuddy-old')), false);
  assert.equal(fs.existsSync(path.join(root, 'fresh.bin')), true, '7 天内修改的临时文件必须保留');
  assert.equal(fs.existsSync(path.join(systemTemp, 'workbuddy-update-9')), true, '更新缓存必须保留');
  assert.equal(fs.existsSync(path.join(systemTemp, 'other-old')), true, '其它产品的临时目录不动');
  assert.equal(fs.existsSync(path.join(dataDir, '.client-temp-cleanup-workbuddy-cn.lock')), false, '清理结束释放锁');

  const settings = plain(clientTemp.readClientTempSettings(dataDir, WB_PROFILE, 'win32'));
  assert.equal(settings.pending, false);
  assert.equal(settings.lastResult.removedEntries, 3);
  assert.equal(settings.lastResult.removedBytes, 1200);
  assert.equal(settings.lastResult.skippedEntries, 0);
  assert.equal(settings.lastResult.remaining, 0);
  assert.ok(settings.lastResult.finishedAt > 0, '立即清理后记录完成时间');

  const emptyPreview = plain(await clientTemp.previewClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', systemTempDir: systemTemp,
  }));
  assert.equal(emptyPreview.cleanableCount, 0);
  assert.equal(emptyPreview.cleanableBytes, 0);
  assert.equal(emptyPreview.totalBytes, 1400, '保留的近期文件与更新缓存仍计入占用');
  await assert.rejects(
    () => clientTemp.previewClientTempCleanup(dataDir, WB_PROFILE, { platform: 'darwin', systemTempDir: systemTemp }),
    /当前客户端不支持清理客户端临时文件/
  );
  await assert.rejects(
    () => clientTemp.runClientTempCleanup(dataDir, { id: 'codebuddy-cn', customTarget: true }, { platform: 'win32' }),
    /当前客户端不支持清理客户端临时文件/
  );
});

test('临时文件立即清理保留旧版待清理请求 预算耗尽记为跳过并保持摘要完整', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-temp-budget-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-budget-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const now = Date.now();
  const old = new Date(now - 10 * DAY);
  touch(path.join(root, 'a.bin'), 40, old);
  touch(path.join(root, 'b.bin'), 30, old);
  clientTemp.requestClientTempCleanup(dataDir, WB_PROFILE, true, 'win32');
  const stateFile = path.join(dataDir, 'client-temp-cleanup-workbuddy-cn.json');
  const requested = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

  const lockFile = path.join(dataDir, '.client-temp-cleanup-workbuddy-cn.lock');
  fs.writeFileSync(lockFile, String(process.pid));
  await assert.rejects(
    () => clientTemp.runClientTempCleanup(dataDir, WB_PROFILE, { platform: 'win32', systemTempDir: systemTemp }),
    /临时文件清理已在进行/
  );
  fs.unlinkSync(lockFile);

  // clock 首值用于计算截止时间与预算起点，随后跳到预算之外，所有项目记为跳过但保持原待清理请求。
  const ticks = [now, now + 5000, now + 6000];
  let tick = 0;
  const limited = plain(await clientTemp.runClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', systemTempDir: systemTemp, deleteBudgetMs: 100,
    clock: () => ticks[Math.min(tick++, ticks.length - 1)],
  }));
  assert.equal(limited.removed, 0);
  assert.equal(limited.skipped, 2);
  assert.equal(limited.incomplete, true);
  assert.equal(limited.remaining, 2);
  assert.equal(fs.existsSync(path.join(root, 'a.bin')), true);
  const afterBudget = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(afterBudget.pending, true, '旧版已安排的下次启动清理请求保持原样');
  assert.equal(afterBudget.id, requested.id);
  assert.equal(afterBudget.requestedAt, requested.requestedAt);
  assert.equal(afterBudget.lastResult.skippedEntries, 2);
  assert.equal(afterBudget.lastResult.incomplete, true);
  assert.equal(afterBudget.lastResult.remaining, 2);
  assert.equal(fs.existsSync(lockFile), false);

  const finished = plain(await clientTemp.runClientTempCleanup(dataDir, WB_PROFILE, {
    platform: 'win32', systemTempDir: systemTemp,
  }));
  assert.equal(finished.removed, 2);
  assert.equal(finished.skipped, 0);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('存储统计服务提供临时文件即时清理接口 清理后刷新对应分类缓存', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-temp-service-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-service-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const old = new Date(Date.now() - 10 * DAY);
  touch(path.join(root, 'old.bin'), 64, old);
  touch(path.join(root, 'fresh.bin'), 32);
  const service = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir: systemTemp,
  });
  await service.refresh();
  const before = plain(service.getOverview());
  assert.equal(before.categories.clientTemp.bytes, 96);
  assert.equal(before.categories.clientTemp.cleanableCount, 1);

  const preview = plain(await service.previewClientTempCleanup());
  assert.equal(preview.cleanableCount, 1);
  assert.equal(preview.cleanableBytes, 64);
  assert.equal(fs.existsSync(path.join(root, 'old.bin')), true, '服务预览只读');

  const result = plain(await service.runClientTempCleanup());
  assert.equal(result.removed, 1);
  assert.equal(result.removedBytes, 64);
  assert.equal(fs.existsSync(path.join(root, 'old.bin')), false);
  await service.refresh('clientTemp');
  const after = plain(service.getOverview());
  assert.equal(after.categories.clientTemp.bytes, 32, '清理后重新扫描占用下降');
  assert.equal(after.categories.clientTemp.lastResult.removedEntries, 1);
  assert.equal(after.categories.clientTemp.lastResult.removedBytes, 64);
});

test('临时文件统计缓存复用未变化旧项 重扫新增与近期项并落盘', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-temp-cache-');
  const systemTemp = makeTempDir(t, 'workdaddy-temp-cache-sys-');
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  const old = new Date(Date.now() - 10 * DAY);
  touch(path.join(root, 'old.tmp'), 50, old);
  touch(path.join(root, 'fresh.tmp'), 7);
  const service = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir: systemTemp,
  });
  await service.refresh('clientTemp');
  const first = plain(service.getOverview());
  assert.equal(first.categories.clientTemp.bytes, 57);
  assert.equal(first.categories.clientTemp.cleanableCount, 1);
  const cacheFile = path.join(dataDir, 'client-temp-scan-cache-workbuddy-cn.json');
  assert.ok(fs.existsSync(cacheFile), '临时文件统计缓存必须落盘');

  touch(path.join(root, 'fresh.tmp'), 20);
  touch(path.join(root, 'second.tmp'), 30, old);
  await service.refresh('clientTemp');
  const second = plain(service.getOverview());
  assert.equal(second.categories.clientTemp.bytes, 100, '新增旧项与变化的近期项都应更新');
  assert.equal(second.categories.clientTemp.cleanableCount, 2);
  assert.equal(second.categories.clientTemp.cleanableBytes, 80);

  fs.unlinkSync(path.join(root, 'old.tmp'));
  await service.refresh('clientTemp');
  const third = plain(service.getOverview());
  assert.equal(third.categories.clientTemp.bytes, 50, '已删除旧项从缓存中移除');
  assert.equal(third.categories.clientTemp.cleanableCount, 1);
  assert.equal(third.categories.clientTemp.cleanableBytes, 30);
});

test('CodeDaddy 多根目录与临时前缀分别统计并独立缓存', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-code-cache-');
  const systemTemp = makeTempDir(t, 'workdaddy-code-cache-sys-');
  const dataRoot = makeTempDir(t, 'workdaddy-code-data-');
  const userDataRoot = makeTempDir(t, 'workdaddy-code-user-');
  const historyRoot = makeTempDir(t, 'workdaddy-code-history-');
  const old = new Date(Date.now() - 10 * DAY);
  touch(path.join(dataRoot, 'projects', 'a.jsonl'), 100);
  touch(path.join(dataRoot, 'codebuddy.db'), 5);
  touch(path.join(userDataRoot, 'User', 'settings.json'), 40);
  touch(path.join(historyRoot, 'h.json'), 10);
  touch(path.join(dataDir, 'client-tmp', 'codebuddy-cn', 'old.tmp'), 60, old);
  touch(path.join(systemTemp, 'codebuddy-old.tmp'), 70, old);
  touch(path.join(systemTemp, 'workbuddy-old.tmp'), 90, old);
  const profile = {
    id: 'codebuddy-cn', kind: 'codebuddy',
    dataRoot, userDataRoot, historyRoot,
    capabilities: { clientTempCleanup: true },
  };
  const service = storageUsage.createStorageUsageService({
    dataDir, profile, platform: 'win32', sharedDataDir: dataDir, systemTempDir: systemTemp,
  });
  await service.refresh();
  const first = plain(service.getOverview());
  assert.equal(first.categories.clientData.bytes, 155, 'CodeDaddy 三个根目录都应统计');
  assert.deepEqual(first.categories.clientData.transcripts, { bytes: 105, files: 2 });
  assert.deepEqual(first.categories.clientData.ancillary, { bytes: 50, files: 2 });
  assert.deepEqual(first.categories.clientData.roots.map((r) => r.key), ['dataRoot', 'userDataRoot', 'historyRoot']);
  assert.equal(first.categories.clientTemp.cleanableBytes, 130, '只统计 CodeDaddy 前缀的临时项');
  assert.ok(fs.existsSync(path.join(dataDir, 'storage-usage-clientdata-codebuddy-cn.json')));
  assert.ok(fs.existsSync(path.join(dataDir, 'client-temp-scan-cache-codebuddy-cn.json')));
  assert.equal(fs.existsSync(path.join(dataDir, 'storage-usage-clientdata-workbuddy-cn.json')), false);

  touch(path.join(userDataRoot, 'User', 'extra.json'), 25);
  await service.refresh('clientData');
  const second = plain(service.getOverview());
  assert.equal(second.categories.clientData.bytes, 180, '未变化根目录复用缓存 变化目录重新统计');
  assert.deepEqual(second.categories.clientData.ancillary, { bytes: 75, files: 3 });
  assert.deepEqual(second.categories.clientData.transcripts, { bytes: 105, files: 2 });
});

function makeUiElement() {
  return {
    textContent: '',
    innerHTML: '',
    className: '',
    disabled: false,
    style: {},
    handlers: {},
    children: [],
    focused: false,
    removed: false,
    addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); },
    removeEventListener() {},
    click() {
      for (const fn of this.handlers.click || []) fn({ stopPropagation() {}, target: this });
    },
    focus() { this.focused = true; },
    appendChild(node) { this.children.push(node); return node; },
    remove() { this.removed = true; },
  };
}

function overviewFixture(overrides = {}) {
  const baseClientTemp = {
    supported: true, scanning: false, updatedAt: NOW_UI, pending: false,
    bytes: 4 * MB, cleanableBytes: 1 * MB, cleanableCount: 1, cleanableItems: [],
    listTruncated: false, lastResult: null, retentionDays: 7, files: 3, error: null,
  };
  const baseLogs = {
    bytes: 5 * MB, files: 10, cleanableBytes: 2 * MB, cleanableCount: 2,
    scanning: false, updatedAt: NOW_UI, error: null,
  };
  const baseBackups = {
    bytes: 7 * MB, files: 20, cleanableBytes: 3 * MB, cleanableCount: 3,
    scanning: false, updatedAt: NOW_UI, error: null,
  };
  const baseClientData = {
    bytes: 9 * MB, files: 30, transcripts: { bytes: 6 * MB, files: 20 },
    ancillary: { bytes: 3 * MB, files: 10 }, readOnly: true, incomplete: false,
    scanning: false, updatedAt: NOW_UI, error: null,
  };
  return {
    ok: true,
    profile: { id: 'workbuddy-cn', kind: 'workbuddy' },
    updatedAt: overrides.updatedAt === undefined ? NOW_UI : overrides.updatedAt,
    refreshing: overrides.refreshing === true,
    cleanableBytes: overrides.cleanableBytes === undefined ? 6 * MB : overrides.cleanableBytes,
    disk: overrides.disk === undefined
      ? { totalBytes: 100 * MB, freeBytes: 40 * MB }
      : overrides.disk,
    categories: {
      clientTemp: { ...baseClientTemp, ...(overrides.clientTemp || {}) },
      logs: { ...baseLogs, ...(overrides.logs || {}) },
      backups: { ...baseBackups, ...(overrides.backups || {}) },
      clientData: { ...baseClientData, ...(overrides.clientData || {}) },
    },
  };
}

function makeStorageRowSet() {
  const rows = {};
  for (const kind of ['temp', 'logs', 'backups']) {
    const r = {
      row: makeUiElement(),
      sub: makeUiElement(),
      val: makeUiElement(),
      retry: makeUiElement(),
      clean: makeUiElement(),
    };
    r.retry.style.display = 'none';
    r.clean.disabled = true;
    r.clean.textContent = '清理';
    r.val.textContent = '计算中';
    rows[kind] = r;
  }
  return rows;
}

function storageUiHarness(options = {}) {
  const ids = [
    'wbs-storage-card', 'wbs-storage-refresh', 'wbs-storage-total', 'wbs-storage-breakdown',
    'wbs-storage-bar',
    'wbs-storage-seg-temp', 'wbs-storage-seg-logs', 'wbs-storage-seg-backups', 'wbs-storage-seg-client',
    'wbs-storage-status', 'wbs-storage-client-data', 'wbs-storage-client-status', 'wbs-storage-client-detail',
    'wbs-storage-client-val', 'wbs-storage-client-retry', 'wbs-storage-goto-sessions',
  ];
  const elements = {};
  for (const id of ids) elements[id] = makeUiElement();
  // 三类可清理项以主行常驻存储卡：每行含图标、摘要、体积、重试与就地清理按钮
  const rows = makeStorageRowSet();
  for (const kind of ['temp', 'logs', 'backups']) {
    const r = rows[kind];
    elements['wbs-storage-row-' + kind] = r.row;
    elements['wbs-storage-row-' + kind + '-sub'] = r.sub;
    elements['wbs-storage-row-' + kind + '-val'] = r.val;
    elements['wbs-storage-row-' + kind + '-clean'] = r.clean;
    elements['wbs-storage-row-' + kind + '-retry'] = r.retry;
  }
  elements['wbs-storage-total'].textContent = '计算中';
  elements['wbs-storage-refresh'].className = 'wbs-storage-refresh';
  elements['wbs-storage-breakdown'].style.display = 'none';
  elements['wbs-storage-status'].style.display = 'none';
  elements['wbs-storage-client-retry'].style.display = 'none';
  elements['wbs-storage-client-status'].textContent = '';
  elements['wbs-storage-client-val'].textContent = '计算中';
  const card = {
    querySelector(selector) { return elements[selector.replace(/^#/, '')] || null; },
  };
  const pcPane = {
    querySelector(selector) { return selector === '#wbs-storage-card' ? card : null; },
  };
  const calls = {
    api: [], toasts: [], confirms: [], disposers: [], timers: [], cleared: [], tabs: [],
    intervals: [], clearedIntervals: [], i18n: [],
  };
  const sandbox = {
    pcPane,
    root: {},
    document: {
      hidden: false,
      createElement: () => makeUiElement(),
      body: { appendChild() {} },
    },
    applyI18n: (value) => calls.i18n.push(value),
    wbsCleanupTr: options.wbsCleanupTr || ((value) => value),
    wbsFormatListTime: (ms) => (ms ? '2026/12/01 10:00' : ''),
    wbsConfirm: (opts) => calls.confirms.push(opts),
    toast: (msg, isError) => calls.toasts.push({ msg, isError }),
    registerDisposer: (fn) => calls.disposers.push(fn),
    switchTab: (name) => calls.tabs.push(name),
    Date: { now: () => (options.now === undefined ? NOW_UI : options.now) },
    setTimeout: (fn, ms) => {
      const timer = { id: calls.timers.length + 1, fn, ms, cleared: false };
      calls.timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id) => {
      calls.cleared.push(id);
      const timer = calls.timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    setInterval: (fn, ms) => {
      const timer = { id: calls.intervals.length + 1, fn, ms, cleared: false };
      calls.intervals.push(timer);
      return timer.id;
    },
    clearInterval: (id) => {
      calls.clearedIntervals.push(id);
      const timer = calls.intervals.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    api: (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      const request = { url, method: (opts && opts.method) || 'GET', body };
      calls.api.push(request);
      try {
        const result = options.onApi ? options.onApi(request, calls) : overviewFixture();
        return Promise.resolve(result);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    Promise, JSON, Number, String, Array, Object, Error, Math,
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('function wireStorageUsage() {');
  const end = injectSource.indexOf('function wireClientLaunchSettings() {', start);
  assert.ok(start > 0 && end > start, 'wireStorageUsage 源码必须可定位');
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'inject-storage-usage.js' });
  return {
    sandbox, calls, elements, card, rows,
  };
}

function apiCallsTo(h, url) {
  return h.calls.api.filter((item) => item.url === url);
}

test('存储占用卡展示当前程序占用合计 四类分段条与统一清理行', async () => {
  const h = storageUiHarness({ onApi: () => overviewFixture({ clientData: { incomplete: true } }) });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.calls.api[0].url, '/api/storage/overview');
  assert.equal(h.calls.api[0].method, 'GET');
  assert.equal(h.elements['wbs-storage-total'].textContent, '25.0 MB', '顶部合计为四类占用之和');
  assert.equal(h.elements['wbs-storage-breakdown'].style.display, '');
  assert.equal(h.elements['wbs-storage-seg-temp'].style.width, '16.00%');
  assert.equal(h.elements['wbs-storage-seg-logs'].style.width, '20.00%');
  assert.equal(h.elements['wbs-storage-seg-backups'].style.width, '28.00%');
  assert.equal(h.elements['wbs-storage-seg-client'].style.width, '36.00%');
  assert.equal(h.rows.temp.val.textContent, '4.0 MB');
  assert.equal(h.rows.temp.sub.textContent, '可清理 1.0 MB 共 1 项');
  assert.equal(h.rows.logs.val.textContent, '5.0 MB');
  assert.equal(h.rows.logs.sub.textContent, '可清理 2.0 MB 共 2 项');
  assert.equal(h.rows.backups.val.textContent, '7.0 MB');
  assert.equal(h.rows.backups.sub.textContent, '可清理 3.0 MB 共 3 项');
  for (const kind of ['temp', 'logs', 'backups']) {
    assert.equal(h.rows[kind].clean.disabled, false);
    assert.equal(h.rows[kind].clean.textContent, '清理');
    assert.equal(h.rows[kind].retry.style.display, 'none');
    assert.equal(h.rows[kind].row.style.display, '');
  }
  assert.equal(h.elements['wbs-storage-status'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '', '客户端数据只保留会话转录与附属数据一行');
  assert.equal(h.elements['wbs-storage-client-detail'].textContent, '会话转录 6.0 MB 附属数据 3.0 MB');
  assert.equal(h.elements['wbs-storage-client-val'].textContent, '9.0 MB', '客户端数据体积与其他清理行同列展示');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, 'none');
  assert.equal(h.calls.disposers.length, 1);

  h.elements['wbs-storage-goto-sessions'].click();
  assert.deepEqual(h.calls.tabs, ['sessions'], '客户端数据行保留去会话页清理入口');
});

test('存储占用卡在后台刷新时轮询并在销毁时清理定时器', async () => {
  const h = storageUiHarness({
    onApi: () => overviewFixture({
      refreshing: true, updatedAt: 0,
      clientTemp: { scanning: true, updatedAt: 0 },
      logs: { scanning: true, updatedAt: 0 },
      backups: { scanning: true, updatedAt: 0 },
      clientData: { scanning: true, updatedAt: 0 },
    }),
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.elements['wbs-storage-total'].textContent, '计算中');
  assert.equal(h.elements['wbs-storage-breakdown'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-status'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-client-val'].textContent, '计算中');
  for (const kind of ['temp', 'logs', 'backups']) {
    assert.equal(h.rows[kind].val.textContent, '计算中', kind + ' 刷新时显示计算中');
    assert.equal(h.rows[kind].sub.textContent, '');
    assert.equal(h.rows[kind].clean.disabled, true);
  }
  assert.equal(h.calls.timers.length, 1, '后台扫描中安排一次轮询');
  assert.equal(h.calls.timers[0].ms, 400);
  h.calls.disposers[0]();
  assert.deepEqual(h.calls.cleared, [1], '销毁时清理轮询定时器');
  const apiCount = h.calls.api.length;
  h.calls.timers[0].fn();
  await flush();
  assert.equal(h.calls.api.length, apiCount, '销毁后轮询不再继续请求');
});

test('可视化右侧刷新图标立即重新统计 统计中禁用并旋转 完成后恢复', async () => {
  let count = 0;
  const h = storageUiHarness({
    onApi: () => {
      count += 1;
      if (count === 2) return overviewFixture({ refreshing: true });
      return overviewFixture();
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.elements['wbs-storage-refresh'].disabled, false);
  assert.equal(h.elements['wbs-storage-refresh'].className, 'wbs-storage-refresh');

  h.elements['wbs-storage-refresh'].click();
  assert.equal(h.elements['wbs-storage-refresh'].disabled, true, '刷新期间禁用图标按钮');
  assert.match(h.elements['wbs-storage-refresh'].className, /is-busy/, '刷新期间图标旋转');
  assert.equal(h.calls.api[1].url, '/api/storage/overview?refresh=1', '点击刷新强制重新统计');
  await flush();
  assert.equal(h.elements['wbs-storage-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-status'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-total'].textContent, '计算中', '刷新时合计显示计算中');
  assert.equal(h.elements['wbs-storage-client-val'].textContent, '计算中', '刷新时客户端数据也显示计算中');
  for (const kind of ['temp', 'logs', 'backups']) {
    assert.equal(h.rows[kind].val.textContent, '计算中', '刷新时所有项目都显示计算中');
    assert.equal(h.rows[kind].sub.textContent, '');
    assert.equal(h.rows[kind].clean.disabled, true);
  }
  assert.equal(h.elements['wbs-storage-refresh'].disabled, true, '后台仍在扫描时保持刷新中');
  const poll = h.calls.timers[h.calls.timers.length - 1];
  assert.equal(poll.ms, 400);
  poll.fn();
  await flush();
  assert.equal(h.elements['wbs-storage-refresh'].disabled, false, '统计完成后恢复刷新图标');
  assert.equal(h.elements['wbs-storage-refresh'].className, 'wbs-storage-refresh');
});

test('电脑页默认每 30 秒自动刷新 切走页签或隐藏时暂停 销毁时清理', async () => {
  const h = storageUiHarness();
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.calls.intervals.length, 1, '注册默认自动刷新定时器');
  assert.equal(h.calls.intervals[0].ms, 30000);
  const auto = h.calls.intervals[0];
  const before = h.calls.api.length;
  auto.fn();
  await flush();
  assert.equal(h.calls.api.length, before + 1);
  assert.equal(h.calls.api[before].url, '/api/storage/overview', '自动刷新读取缓存概览 不强制全盘重扫');

  const after = h.calls.api.length;
  h.sandbox.document.hidden = true;
  auto.fn();
  await flush();
  assert.equal(h.calls.api.length, after, '页面隐藏时跳过自动刷新');
  h.sandbox.document.hidden = false;
  h.sandbox.state = { open: false };
  auto.fn();
  await flush();
  assert.equal(h.calls.api.length, after, '面板收起时跳过自动刷新');
  h.sandbox.state = { open: true };
  h.calls.disposers[0]();
  assert.deepEqual(h.calls.clearedIntervals, [1], '销毁时清理自动刷新定时器');
});

test('磁盘信息缺失或占用为零时隐藏百分比与构成 临时文件不可用时只列其余三类', async () => {
  const noDisk = storageUiHarness({ onApi: () => overviewFixture({ disk: null }) });
  noDisk.sandbox.wireStorageUsage();
  await flush();
  assert.equal(noDisk.elements['wbs-storage-total'].textContent, '25.0 MB');
  assert.equal(noDisk.elements['wbs-storage-breakdown'].style.display, '');
  assert.equal(noDisk.elements['wbs-storage-seg-temp'].style.width, '16.00%');

  const zero = storageUiHarness({
    onApi: () => overviewFixture({
      disk: { totalBytes: 0, freeBytes: 0 },
      clientTemp: { bytes: 0, cleanableBytes: 0, cleanableCount: 0, supported: true },
      logs: { bytes: 0, cleanableBytes: 0, cleanableCount: 0 },
      backups: { bytes: 0, cleanableBytes: 0, cleanableCount: 0 },
      clientData: { bytes: 0, files: 0, transcripts: { bytes: 0, files: 0 }, ancillary: { bytes: 0, files: 0 } },
    }),
  });
  zero.sandbox.wireStorageUsage();
  await flush();
  assert.equal(zero.elements['wbs-storage-total'].textContent, '0.0 MB');
  assert.equal(zero.elements['wbs-storage-breakdown'].style.display, 'none', '占用为零时隐藏构成条');
  assert.equal(zero.elements['wbs-storage-client-status'].textContent, '');
  assert.equal(zero.elements['wbs-storage-client-detail'].textContent, '会话转录 0.0 MB 附属数据 0.0 MB');

  const noTemp = storageUiHarness({
    onApi: () => overviewFixture({ clientTemp: { supported: false, bytes: 0, cleanableBytes: 0, cleanableCount: 0 } }),
  });
  noTemp.sandbox.wireStorageUsage();
  await flush();
  assert.equal(noTemp.elements['wbs-storage-total'].textContent, '21.0 MB', '不支持的临时文件不计入合计');
  assert.equal(noTemp.rows.temp.row.style.display, 'none', '不支持的来源直接隐藏临时文件主行');
  assert.equal(noTemp.elements['wbs-storage-seg-temp'].style.width, '0.00%');
  assert.equal(noTemp.elements['wbs-storage-seg-logs'].style.width, '23.81%');
  assert.equal(noTemp.elements['wbs-storage-seg-backups'].style.width, '33.33%');
  assert.equal(noTemp.elements['wbs-storage-seg-client'].style.width, '42.86%');
  assert.equal(noTemp.rows.logs.val.textContent, '5.0 MB');
  assert.equal(noTemp.rows.backups.val.textContent, '7.0 MB');
  assert.equal(noTemp.elements['wbs-storage-client-status'].textContent, '');
  assert.equal(noTemp.elements['wbs-storage-client-detail'].textContent, '会话转录 6.0 MB 附属数据 3.0 MB');

  assert.equal(noTemp.rows.temp.clean.disabled, true);
  assert.equal(noTemp.rows.logs.clean.disabled, false);
  assert.equal(noTemp.rows.backups.clean.disabled, false);
});

test('三类清理主行随统计直接渲染 无管理弹窗与图例 清理按钮就地打开确认框', async () => {
  const h = storageUiHarness();
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.calls.api.length, 1);
  assert.equal(h.calls.api[0].url, '/api/storage/overview');
  assert.equal(h.elements['wbs-storage-manage'], undefined, '管理入口已删除');
  assert.equal(h.elements['wbs-storage-legend'], undefined, '图例节点已删除');
  assert.equal(h.elements['wbs-storage-leg-temp'], undefined);

  assert.equal(h.rows.temp.val.textContent, '4.0 MB');
  assert.equal(h.rows.temp.sub.textContent, '可清理 1.0 MB 共 1 项');
  assert.equal(h.rows.logs.val.textContent, '5.0 MB');
  assert.equal(h.rows.logs.sub.textContent, '可清理 2.0 MB 共 2 项');
  assert.equal(h.rows.backups.val.textContent, '7.0 MB');
  assert.equal(h.rows.backups.sub.textContent, '可清理 3.0 MB 共 3 项');
  for (const kind of ['temp', 'logs', 'backups']) {
    assert.equal(h.rows[kind].clean.disabled, false);
    assert.equal(h.rows[kind].clean.textContent, '清理');
    assert.equal(h.rows[kind].retry.style.display, 'none');
    assert.equal(h.rows[kind].row.style.display, '');
  }
  assert.equal(h.calls.confirms.length, 0, '未点击清理前不弹确认框');

  h.rows.logs.clean.click();
  await flush();
  assert.equal(h.calls.confirms.length, 1, '行内清理按钮就地打开同一个确认框');
  assert.equal(h.calls.confirms[0].title, '清理旧日志');
  h.calls.confirms[0].onCancel();
  assert.equal(h.rows.logs.clean.disabled, false);
  assert.equal(h.rows.logs.clean.textContent, '清理');
});

test('日志清理先预览再确认 取消不提交清理', async () => {
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.url === '/api/storage/logs/cleanup' && request.body && request.body.preview) {
        return {
          ok: true, preview: true,
          items: [
            { bytes: 1536, modifiedAt: 1764554400000 },
            { bytes: 512, modifiedAt: 1764554400000 },
          ],
          cleanableCount: 12,
          cleanableBytes: 2 * MB,
        };
      }
      return { ok: true, removed: 2, removedBytes: 2 * MB, skipped: 0 };
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  const button = h.rows.logs.clean;
  assert.equal(button.disabled, false);

  button.click();
  assert.equal(button.disabled, true, '核对期间防重入');
  assert.equal(button.textContent, '核对中');
  await flush();
  const previews = apiCallsTo(h, '/api/storage/logs/cleanup');
  assert.equal(previews.length, 1);
  assert.equal(previews[0].method, 'POST');
  assert.deepEqual(previews[0].body, { preview: true });
  assert.equal(button.textContent, '清理');
  assert.equal(button.disabled, true, '确认框打开期间按钮保持禁用');
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理旧日志');
  assert.equal(confirm.okText, '清理');
  assert.deepEqual(Array.from(confirm.lines), [
    '仅清理旧轮转日志和过期更新日志',
    '本次可清理 12 项 共 2.0 MB',
  ]);
  assert.equal(confirm.list.length, 2);
  assert.equal(confirm.list[0].title, '旧日志 1');
  assert.equal(confirm.list[0].sub, '1.5 KB 修改于 2026/12/01 10:00');
  assert.equal(confirm.list[1].title, '旧日志 2');
  assert.equal(confirm.list[1].sub, '512 B 修改于 2026/12/01 10:00');
  assert.equal(confirm.listMore, '仅列出前 2 个 共 12 个');
  assert.equal(apiCallsTo(h, '/api/storage/logs/cleanup').length, 1, '确认前不能提交清理');

  confirm.onCancel();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '清理');
  assert.equal(apiCallsTo(h, '/api/storage/logs/cleanup').length, 1);

  button.click();
  await flush();
  assert.equal(h.calls.confirms.length, 2);
  const second = h.calls.confirms[1];
  second.onConfirm();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '清理中');
  await flush();
  const runs = apiCallsTo(h, '/api/storage/logs/cleanup').filter((item) => item.body && item.body.confirm === true);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].body, { confirm: true });
  assert.deepEqual(h.calls.toasts[0], { msg: '已清理 2 个旧日志 释放 2.0 MB', isError: false });
  assert.equal(h.calls.api[h.calls.api.length - 1].url, '/api/storage/overview?refresh=1', '清理完成后刷新统计');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '清理');
});

test('备份清理固定保留最近一份与 30 天 确认后才提交清理', async () => {
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.body && request.body.preview) {
        return {
          ok: true, preview: true,
          items: [{ bytes: MB, modifiedAt: 1764554400000 }],
          cleanableCount: 1,
          cleanableBytes: MB,
        };
      }
      return { ok: true, removed: 1, removedBytes: MB, skipped: 0 };
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  const button = h.rows.backups.clean;
  button.click();
  await flush();
  const previews = apiCallsTo(h, '/api/storage/backups/cleanup');
  assert.equal(previews.length, 1);
  assert.deepEqual(previews[0].body, { preview: true, keepCount: 1, maxAgeDays: 30 });
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理旧备份');
  assert.equal(confirm.lines[0], '保留待恢复的备份和最近一份同步备份 其余已结束或超过 30 天的旧备份会被清理');
  assert.equal(confirm.lines[1], '本次可清理 1 项 共 1.0 MB');
  assert.equal(confirm.list[0].title, '旧备份 1');
  assert.equal(confirm.listMore, '');

  confirm.onConfirm();
  await flush();
  const runs = apiCallsTo(h, '/api/storage/backups/cleanup').filter((item) => item.body && item.body.confirm === true);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].body, { confirm: true, keepCount: 1, maxAgeDays: 30 });
  assert.deepEqual(h.calls.toasts[0], { msg: '已清理 1 个旧备份 释放 1.0 MB', isError: false });
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '清理');
});

test('临时文件清理提示只清 7 天未修改项目 二次确认后立即清理', async () => {
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.url === '/api/storage/client-temp/cleanup' && request.body && request.body.preview) {
        return {
          ok: true, preview: true,
          items: [
            { bytes: 1536, modifiedAt: 1764554400000 },
            { bytes: 512, modifiedAt: 1764554400000 },
          ],
          cleanableCount: 120,
          cleanableBytes: 3 * MB,
        };
      }
      return { ok: true, removed: 2, removedBytes: 2 * MB, skipped: 1 };
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  const button = h.rows.temp.clean;
  assert.equal(button.disabled, false, '统计完成后按钮可点');
  button.click();
  assert.equal(button.textContent, '核对中');
  await flush();
  const previews = apiCallsTo(h, '/api/storage/client-temp/cleanup');
  assert.equal(previews.length, 1);
  assert.equal(previews[0].method, 'POST');
  assert.deepEqual(previews[0].body, { preview: true }, '临时文件预览不带保留份数与天数');
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理临时文件');
  assert.equal(confirm.okText, '清理');
  assert.deepEqual(Array.from(confirm.lines), [
    '仅清理 7 天未修改的临时项目 保留近期文件和更新缓存',
    '正在使用的项目会跳过 其余清理后不可恢复',
    '本次可清理 120 项 共 3.0 MB',
  ]);
  assert.equal(confirm.list.length, 2);
  assert.equal(confirm.list[0].title, '临时项目 1');
  assert.equal(confirm.list[0].sub, '1.5 KB 修改于 2026/12/01 10:00');
  assert.equal(confirm.list[1].title, '临时项目 2');
  assert.equal(confirm.list[1].sub, '512 B 修改于 2026/12/01 10:00');
  assert.equal(confirm.listMore, '仅列出前 2 个 共 120 个');
  assert.equal(apiCallsTo(h, '/api/storage/client-temp/cleanup').length, 1, '二次确认前不能执行清理');
  assert.equal(button.disabled, true, '确认框打开期间按钮保持禁用');

  confirm.onConfirm();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, '清理中');
  await flush();
  const runs = apiCallsTo(h, '/api/storage/client-temp/cleanup')
    .filter((item) => item.body && item.body.confirm === true);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].body, { confirm: true });
  assert.deepEqual(h.calls.toasts[0], { msg: '已清理 2 个临时项目 释放 2.0 MB 跳过 1 个', isError: false });
  assert.equal(h.calls.api[h.calls.api.length - 1].url, '/api/storage/overview?refresh=1', '清理完成后刷新统计');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, '清理');
});

test('三类清理没有可清理项时只提示不弹确认 预览与执行失败不降级清理', async () => {
  const kinds = [
    { kind: 'logs', endpoint: '/api/storage/logs/cleanup', empty: '没有可清理的旧日志', fail: '清理旧日志失败 请重试' },
    { kind: 'backups', endpoint: '/api/storage/backups/cleanup', empty: '没有可清理的旧备份 共享池备份和模型备份保留不清理', fail: '清理旧备份失败 请重试' },
    { kind: 'temp', endpoint: '/api/storage/client-temp/cleanup', empty: '没有可清理的临时项目', fail: '清理临时文件失败 请重试' },
  ];
  for (const item of kinds) {
    const empty = storageUiHarness({
      onApi: (request) => {
        if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
        return { ok: true, items: [], cleanableCount: 0, cleanableBytes: 0 };
      },
    });
    empty.sandbox.wireStorageUsage();
    await flush();
    const button = empty.rows[item.kind].clean;
    assert.equal(button.disabled, false, item.kind + ' 统计完成后即使没有可清理项也不能置灰');
    button.click();
    await flush();
    assert.equal(empty.calls.confirms.length, 0, item.kind + ' 空清单不弹确认框');
    assert.equal(apiCallsTo(empty, item.endpoint).length, 1, item.kind + ' 空清单只能停留在预览');
    assert.deepEqual(empty.calls.toasts[0], { msg: item.empty, isError: false });
    assert.equal(button.disabled, false, item.kind + ' 空清单提示后按钮恢复可点');
    assert.equal(button.textContent, '清理');

    const previewFailed = storageUiHarness({
      onApi: (request) => {
        if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
        throw new Error('网络断开');
      },
    });
    previewFailed.sandbox.wireStorageUsage();
    await flush();
    const failedButton = previewFailed.rows[item.kind].clean;
    failedButton.click();
    await flush();
    assert.equal(previewFailed.calls.confirms.length, 0, item.kind + ' 预览失败不弹确认');
    assert.equal(apiCallsTo(previewFailed, item.endpoint).length, 1, item.kind + ' 预览失败不能降级确认清理');
    assert.deepEqual(previewFailed.calls.toasts[0], { msg: '读取清理清单失败 网络断开', isError: true });
    assert.equal(failedButton.disabled, false);
    assert.equal(failedButton.textContent, '清理');

    const confirmFailed = storageUiHarness({
      onApi: (request) => {
        if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
        if (request.body && request.body.preview) {
          return { ok: true, items: [{ bytes: 10, modifiedAt: 1764554400000 }], cleanableCount: 1, cleanableBytes: 10 };
        }
        return Promise.reject(new Error(''));
      },
    });
    confirmFailed.sandbox.wireStorageUsage();
    await flush();
    const confirmButton = confirmFailed.rows[item.kind].clean;
    confirmButton.click();
    await flush();
    confirmFailed.calls.confirms[0].onConfirm();
    await flush();
    assert.deepEqual(confirmFailed.calls.toasts[0], { msg: item.fail, isError: true });
    assert.equal(confirmButton.disabled, false);
    assert.equal(confirmButton.textContent, '清理');
  }
});

test('存储卡主行展示临时文件统计状态与上次清理摘要', async () => {
  const h = storageUiHarness({
    onApi: () => overviewFixture({
      clientTemp: {
        pending: true, incomplete: true,
        lastResult: {
          removedEntries: 2, removedBytes: 2 * MB, skippedEntries: 1,
          incomplete: true, remaining: 1, finishedAt: NOW_UI,
        },
      },
      logs: { lastResult: { at: NOW_UI, removed: 2, removedBytes: 2 * MB, skipped: 1, retainedRecovery: 0 } },
      backups: { lastResult: { at: NOW_UI, removed: 1, removedBytes: MB, skipped: 0, retainedRecovery: 1 } },
    }),
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.rows.temp.sub.textContent,
    '可清理 1.0 MB 共 1 项 统计不完整 无法读取的项目将保留 已安排下次启动清理 上次清理 释放 2.0 MB 跳过 1 个');
  assert.equal(h.rows.logs.sub.textContent,
    '可清理 2.0 MB 共 2 项 上次清理 2026/12/01 10:00 释放 2.0 MB 跳过 1 个');
  assert.equal(h.rows.backups.sub.textContent,
    '可清理 3.0 MB 共 3 项 上次清理 2026/12/01 10:00 释放 1.0 MB 保留 1 份待恢复备份');

  const scanning = storageUiHarness({
    onApi: () => overviewFixture({
      clientTemp: { scanning: true, updatedAt: 0, bytes: 0, cleanableBytes: 0, cleanableCount: 0 },
    }),
  });
  scanning.sandbox.wireStorageUsage();
  await flush();
  assert.equal(scanning.rows.temp.val.textContent, '计算中');
  assert.equal(scanning.rows.temp.sub.textContent, '');
  assert.equal(scanning.rows.temp.clean.disabled, true, '临时文件扫描中禁用清理按钮');
  assert.equal(scanning.rows.logs.clean.disabled, false, '其它分类不受影响');
});

test('分类失败在主行显示单项重试 重试只刷新该分类并在完成后恢复', async () => {
  let phase = 0;
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.includes('category=logs')) {
        phase = 1;
        return overviewFixture({
          refreshing: true, updatedAt: 0,
          clientTemp: { scanning: true, updatedAt: 0 },
          logs: { scanning: true, updatedAt: 0, error: null, bytes: 0, cleanableBytes: 0, cleanableCount: 0 },
          backups: { scanning: true, updatedAt: 0, error: null, bytes: 0, cleanableBytes: 0, cleanableCount: 0 },
          clientData: { scanning: true, updatedAt: 0, error: null },
        });
      }
      if (phase === 1) {
        phase = 2;
        return overviewFixture();
      }
      return overviewFixture({
        updatedAt: 0,
        clientTemp: { bytes: 4 * MB },
        logs: { bytes: 0, cleanableBytes: 0, cleanableCount: 0, scanning: false, updatedAt: 0, error: '读取失败' },
        backups: { bytes: 0, cleanableBytes: 0, cleanableCount: 0, scanning: false, updatedAt: 0, error: '读取失败' },
        clientData: {
          bytes: 0, files: 0, transcripts: { bytes: 0, files: 0 }, ancillary: { bytes: 0, files: 0 },
          scanning: false, updatedAt: 0, error: '读取失败',
        },
      });
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.elements['wbs-storage-total'].textContent, '4.0 MB', '失败分类按零计');
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '统计失败 请重新刷新');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, '');
  assert.equal(h.calls.timers.length, 0, '非刷新状态不轮询');

  for (const kind of ['logs', 'backups']) {
    assert.equal(h.rows[kind].val.textContent, '统计失败');
    assert.equal(h.rows[kind].sub.textContent, '');
    assert.equal(h.rows[kind].clean.disabled, true);
    assert.equal(h.rows[kind].retry.style.display, '', kind + ' 失败时出现单项重试');
  }
  assert.equal(h.rows.temp.val.textContent, '4.0 MB');
  assert.equal(h.rows.temp.sub.textContent, '可清理 1.0 MB 共 1 项');
  assert.equal(h.rows.temp.clean.disabled, false);

  h.rows.logs.retry.click();
  assert.equal(h.rows.logs.retry.style.display, 'none', '点击后立即隐藏避免重复提交');
  assert.equal(h.calls.api[h.calls.api.length - 1].url, '/api/storage/overview?refresh=1&category=logs');
  await flush();
  assert.equal(h.elements['wbs-storage-total'].textContent, '计算中');
  assert.equal(h.elements['wbs-storage-breakdown'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-status'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-client-val'].textContent, '计算中');
  assert.equal(h.calls.timers.length, 1, '单项刷新期间继续轮询');
  assert.equal(h.calls.timers[0].ms, 400);
  for (const kind of ['temp', 'logs', 'backups']) {
    assert.equal(h.rows[kind].val.textContent, '计算中');
    assert.equal(h.rows[kind].clean.disabled, true);
  }

  h.calls.timers[0].fn();
  await flush();
  assert.equal(h.calls.api[h.calls.api.length - 1].url, '/api/storage/overview');
  assert.equal(h.elements['wbs-storage-total'].textContent, '25.0 MB');
  assert.equal(h.elements['wbs-storage-breakdown'].style.display, '', '恢复后重新展示构成条');
  assert.equal(h.elements['wbs-storage-status'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, 'none');
  assert.equal(h.rows.logs.val.textContent, '5.0 MB');
  assert.equal(h.rows.logs.sub.textContent, '可清理 2.0 MB 共 2 项');
  assert.equal(h.rows.logs.clean.disabled, false);
  assert.equal(h.rows.logs.retry.style.display, 'none');
});

test('存储概览请求失败时给出错误提示 三类主行直接显示单项重试并可恢复', async () => {
  let broken = true;
  const h = storageUiHarness({
    onApi: () => {
      if (broken) throw new Error('网络断开');
      return overviewFixture();
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.elements['wbs-storage-total'].textContent, '统计失败');
  assert.equal(h.elements['wbs-storage-breakdown'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-status'].textContent, '网络断开');
  assert.equal(h.elements['wbs-storage-status'].style.display, '');
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '统计失败 请重新刷新');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, '');

  assert.equal(h.calls.api.length, 1, '首次失败不额外发起请求');
  for (const kind of ['temp', 'logs', 'backups']) {
    assert.equal(h.rows[kind].val.textContent, '统计失败');
    assert.equal(h.rows[kind].sub.textContent, '');
    assert.equal(h.rows[kind].clean.disabled, true);
    assert.equal(h.rows[kind].retry.style.display, '', kind + ' 失败时直接在主行给出重试');
  }

  broken = false;
  h.rows.logs.retry.click();
  assert.equal(h.calls.api[h.calls.api.length - 1].url, '/api/storage/overview?refresh=1&category=logs');
  await flush();
  assert.equal(h.elements['wbs-storage-total'].textContent, '25.0 MB');
  assert.equal(h.elements['wbs-storage-breakdown'].style.display, '');
  assert.equal(h.elements['wbs-storage-status'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, 'none');
  assert.equal(h.rows.logs.val.textContent, '5.0 MB');
  assert.equal(h.rows.logs.sub.textContent, '可清理 2.0 MB 共 2 项');
  assert.equal(h.rows.logs.retry.style.display, 'none');
});

test('客户端数据统计失败时重试只刷新该分类', async () => {
  let retried = false;
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.includes('category=clientData')) {
        retried = true;
        return overviewFixture({
          refreshing: true, updatedAt: 0,
          clientTemp: { scanning: true, updatedAt: 0 },
          logs: { scanning: true, updatedAt: 0 },
          backups: { scanning: true, updatedAt: 0 },
          clientData: { scanning: true, updatedAt: 0, error: null },
        });
      }
      if (retried) return overviewFixture();
      return overviewFixture({
        updatedAt: 0,
        clientData: {
          bytes: 0, files: 0, transcripts: { bytes: 0, files: 0 }, ancillary: { bytes: 0, files: 0 },
          scanning: false, updatedAt: 0, error: '读取失败',
        },
      });
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '统计失败 请重新刷新');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, '');
  h.elements['wbs-storage-client-retry'].click();
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, 'none', '点击后立即隐藏避免重复提交');
  await flush();
  assert.equal(h.calls.api[1].url, '/api/storage/overview?refresh=1&category=clientData');
  assert.equal(h.elements['wbs-storage-total'].textContent, '计算中');
  assert.equal(h.calls.timers.length, 1);
  h.calls.timers[0].fn();
  await flush();
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, 'none');
  assert.equal(h.elements['wbs-storage-total'].textContent, '25.0 MB');
});

test('客户端数据单项重试失败后仍保留重试入口 可再次重试成功', async () => {
  let phase = 'initial';
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.includes('category=clientData')) {
        if (phase === 'retry-fail') {
          phase = 'retry-ok';
          throw new Error('网络断开');
        }
        return overviewFixture({
          refreshing: true, updatedAt: 0,
          clientTemp: { scanning: true, updatedAt: 0 },
          logs: { scanning: true, updatedAt: 0 },
          backups: { scanning: true, updatedAt: 0 },
          clientData: { scanning: true, updatedAt: 0, error: null },
        });
      }
      if (phase === 'retry-ok') return overviewFixture();
      return overviewFixture({
        updatedAt: 0,
        clientData: {
          bytes: 0, files: 0, transcripts: { bytes: 0, files: 0 }, ancillary: { bytes: 0, files: 0 },
          scanning: false, updatedAt: 0, error: '读取失败',
        },
      });
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '统计失败 请重新刷新');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, '');

  phase = 'retry-fail';
  h.elements['wbs-storage-client-retry'].click();
  await flush();
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '统计失败 请重新刷新');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, '', '单项重试请求失败后必须恢复重试按钮');
  assert.equal(h.elements['wbs-storage-status'].textContent, '网络断开');

  h.elements['wbs-storage-client-retry'].click();
  await flush();
  assert.equal(h.calls.timers.length, 1);
  h.calls.timers[0].fn();
  await flush();
  assert.equal(h.elements['wbs-storage-client-status'].textContent, '');
  assert.equal(h.elements['wbs-storage-client-retry'].style.display, 'none');
});

test('英文界面预览失败或取消清理后按钮文字不回退中文', async () => {
  // 英文环境下静态按钮已被整体翻译为 Clean now 清理流程必须沿用点击前文案
  const h = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      if (request.url.startsWith('/api/storage/')) {
        return { ok: true, preview: true, cleanableCount: 1, cleanableBytes: 1024, items: [{ bytes: 1024, modifiedAt: NOW_UI }] };
      }
      return { ok: true };
    },
  });
  h.sandbox.wireStorageUsage();
  await flush();
  h.rows.logs.clean.textContent = 'Clean now';
  h.rows.logs.clean.click();
  await flush();
  assert.equal(h.rows.logs.clean.textContent, 'Clean now');
  assert.equal(h.calls.confirms.length, 1);
  h.calls.confirms[0].onCancel();
  assert.equal(h.rows.logs.clean.textContent, 'Clean now', '取消后不能回退为中文按钮');

  const failed = storageUiHarness({
    onApi: (request) => {
      if (request.url.startsWith('/api/storage/overview')) return overviewFixture();
      throw new Error('网络断开');
    },
  });
  failed.sandbox.wireStorageUsage();
  await flush();
  failed.rows.backups.clean.textContent = 'Clean now';
  failed.rows.backups.clean.click();
  await flush();
  assert.equal(failed.rows.backups.clean.textContent, 'Clean now', '预览失败后不能回退为中文按钮');
});

function routeBlock() {
  const start = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/client-temp') {");
  const end = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/client-launch-settings') {", start);
  assert.ok(start > 0 && end > start, '存储与临时文件路由源码必须可定位');
  return daemonSource.slice(start, end);
}

function makeStorageStubs(overrides = {}) {
  const calls = { requestClientTempCleanup: [] };
  const storageUsage = {
    getClientTemp(opts) {
      calls.getClientTemp = opts;
      return { supported: true, bytes: 5, files: 1, cleanableBytes: 0, cleanableItems: [] };
    },
    getOverview(opts) {
      calls.getOverview = opts;
      return { profile: { id: 'workbuddy-cn', kind: 'workbuddy' }, updatedAt: 1, refreshing: false, categories: {} };
    },
    refresh(key) {
      calls.refresh = (calls.refresh || []).concat(key);
      return Promise.resolve();
    },
    previewLogCleanup() {
      calls.previewLogCleanup = (calls.previewLogCleanup || 0) + 1;
      return { items: [{ bytes: 3, modifiedAt: 1, kind: 'rotated' }], cleanableCount: 1, cleanableBytes: 3 };
    },
    runLogCleanup() {
      calls.runLogCleanup = (calls.runLogCleanup || 0) + 1;
      return { removed: 1, removedBytes: 3, skipped: 0 };
    },
    previewClientTempCleanup() {
      calls.previewClientTempCleanup = (calls.previewClientTempCleanup || 0) + 1;
      return Promise.resolve({
        supported: true, retentionDays: 7, cleanableCount: 1, cleanableBytes: 5,
        items: [{ bytes: 5, modifiedAt: 1 }],
      });
    },
    runClientTempCleanup() {
      calls.runClientTempCleanup = (calls.runClientTempCleanup || 0) + 1;
      return Promise.resolve({ removed: 1, removedBytes: 5, skipped: 0, incomplete: false, remaining: 0 });
    },
    previewSyncBackupCleanup(opts) {
      calls.previewSyncBackupCleanup = opts;
      return { items: [{ bytes: 4, modifiedAt: 1, reason: 'completed' }], cleanableCount: 1, cleanableBytes: 4 };
    },
    runSyncBackupCleanup(opts) {
      calls.runSyncBackupCleanup = opts;
      return { removed: 1, removedBytes: 4, skipped: 0, retainedRecovery: 0 };
    },
  };
  if (overrides.getClientTemp) storageUsage.getClientTemp = overrides.getClientTemp;
  if (overrides.getOverview) storageUsage.getOverview = overrides.getOverview;
  if (overrides.previewLogCleanup) storageUsage.previewLogCleanup = overrides.previewLogCleanup;
  if (overrides.runLogCleanup) storageUsage.runLogCleanup = overrides.runLogCleanup;
  if (overrides.previewClientTempCleanup) storageUsage.previewClientTempCleanup = overrides.previewClientTempCleanup;
  if (overrides.runClientTempCleanup) storageUsage.runClientTempCleanup = overrides.runClientTempCleanup;
  if (overrides.previewSyncBackupCleanup) storageUsage.previewSyncBackupCleanup = overrides.previewSyncBackupCleanup;
  if (overrides.runSyncBackupCleanup) storageUsage.runSyncBackupCleanup = overrides.runSyncBackupCleanup;
  return { storageUsage, calls };
}

async function callRoute(context, { method, path: pathname, body, profile, platform }) {
  const url = new URL('http://127.0.0.1:47832' + pathname);
  const records = [];
  const json = (res, code, obj) => { records.push({ code, obj }); return code; };
  const readBody = () => Promise.resolve(body === undefined ? {} : body);
  const contextSandbox = { URL };
  vm.createContext(contextSandbox);
  const block = vm.runInContext(
    '(async function (p, req, res, url, json, readBody, storageUsage, PROFILE, DATA_DIR, requestClientTempCleanup, process) {\n' +
      routeBlock() + '\n})',
    contextSandbox,
    { filename: 'daemon-storage-routes.js' }
  );
  await block(
    url.pathname,
    { method, headers: {} },
    {},
    url,
    json,
    readBody,
    context.storageUsage,
    profile || { id: 'workbuddy-cn', capabilities: { clientTempCleanup: true } },
    'C:\\data',
    (dataDir, activeProfile, pending) => {
      if (context.calls) context.calls.requestClientTempCleanup.push({ dataDir, pending });
      return { supported: true, pending };
    },
    { platform: platform || 'win32' }
  );
  assert.equal(records.length, 1, '路由必须恰好返回一次响应');
  return { code: records[0].code, body: plain(records[0].obj) };
}

test('临时文件与存储清理路由校验参数并返回预期状态码', async () => {
  let stub = makeStorageStubs();
  let out = await callRoute({ ...stub }, { method: 'GET', path: '/api/client-temp?refresh=1' });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(stub.calls.getClientTemp), { refresh: true });
  assert.equal(out.body.ok, true);
  assert.equal(out.body.bytes, 5);

  out = await callRoute({ ...stub }, {
    method: 'GET', path: '/api/client-temp',
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: false } },
  });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '当前客户端不支持清理客户端临时文件');

  out = await callRoute({ ...makeStorageStubs() }, {
    method: 'GET', path: '/api/client-temp',
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: true } },
  });
  assert.equal(out.code, 200, 'Windows CodeDaddy 的临时文件接口必须可用');
  assert.equal(out.body.ok, true);

  const errorView = makeStorageStubs({
    getClientTemp: () => ({ supported: true, error: '临时文件清理设置无法读取', updatedAt: 0 }),
  });
  out = await callRoute(errorView, { method: 'GET', path: '/api/client-temp' });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '无法统计临时文件 请检查目录权限后重试');
  assert.equal(out.body.ok, false);

  const throwView = makeStorageStubs({ getClientTemp: () => { throw new Error('boom'); } });
  out = await callRoute(throwView, { method: 'GET', path: '/api/client-temp' });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '无法统计临时文件 请检查目录权限后重试');

  stub = makeStorageStubs();
  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.pending, true);
  assert.deepEqual(stub.calls.requestClientTempCleanup, [{ dataDir: 'C:\\data', pending: true }]);

  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true }, platform: 'darwin',
  });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '当前客户端不支持此清理请求');
  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: {},
  });
  assert.equal(out.code, 400);
  out = await callRoute(stub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true },
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: false } },
  });
  assert.equal(out.code, 400);
  assert.equal(stub.calls.requestClientTempCleanup.length, 1, '不支持的请求不能写入安排状态');

  const codeStub = makeStorageStubs();
  out = await callRoute(codeStub, {
    method: 'POST', path: '/api/client-temp', body: { pending: true },
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: true } },
  });
  assert.equal(out.code, 200, 'Windows CodeDaddy 可以写入下次启动清理请求');
  assert.deepEqual(codeStub.calls.requestClientTempCleanup, [{ dataDir: 'C:\\data', pending: true }]);

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'GET', path: '/api/storage/overview?refresh=1' });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(stub.calls.getOverview), { refresh: true });
  assert.equal(out.body.refreshing, false);
  out = await callRoute(stub, { method: 'GET', path: '/api/storage/overview' });
  assert.deepEqual(plain(stub.calls.getOverview), { refresh: false });

  const retryStub = makeStorageStubs();
  out = await callRoute(retryStub, { method: 'GET', path: '/api/storage/overview?refresh=1&category=logs' });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(retryStub.calls.refresh), ['logs'], '单项重试只重扫对应分类');
  assert.deepEqual(plain(retryStub.calls.getOverview), { refresh: false }, '单项重试不触发全量重扫');
  delete retryStub.calls.refresh;
  delete retryStub.calls.getOverview;
  out = await callRoute(retryStub, { method: 'GET', path: '/api/storage/overview?refresh=1&category=not-a-category' });
  assert.equal(out.code, 200);
  assert.equal(retryStub.calls.refresh, undefined, '未知分类不得进入刷新');
  assert.deepEqual(plain(retryStub.calls.getOverview), { refresh: true });
  delete retryStub.calls.getOverview;
  out = await callRoute(retryStub, { method: 'GET', path: '/api/storage/overview?category=logs' });
  assert.equal(out.code, 200);
  assert.equal(retryStub.calls.refresh, undefined, '未带 refresh=1 时不能重扫');
  assert.deepEqual(plain(retryStub.calls.getOverview), { refresh: false });

  const overviewError = makeStorageStubs({ getOverview: () => { throw new Error('磁盘不可读'); } });
  out = await callRoute(overviewError, { method: 'GET', path: '/api/storage/overview' });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '磁盘不可读');

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: {} });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '清理请求无效');
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { preview: false } });
  assert.equal(out.code, 400);
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { preview: true } });
  assert.equal(out.code, 200);
  assert.equal(out.body.preview, true);
  assert.equal(out.body.cleanableCount, 1);
  assert.equal(stub.calls.previewLogCleanup, 1);
  assert.equal(stub.calls.runLogCleanup, undefined, '预览不能执行清理');
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/logs/cleanup', body: { confirm: true } });
  assert.equal(out.code, 200);
  assert.equal(out.body.removed, 1);
  assert.equal(stub.calls.runLogCleanup, 1);
  const logRunError = makeStorageStubs({ runLogCleanup: () => { throw new Error(''); } });
  out = await callRoute(logRunError, { method: 'POST', path: '/api/storage/logs/cleanup', body: { confirm: true } });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '清理旧日志失败 请重试');

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/client-temp/cleanup', body: {} });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '清理请求无效');
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: false } });
  assert.equal(out.code, 400);
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true }, platform: 'darwin',
  });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '当前客户端不支持清理客户端临时文件');
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true },
    profile: { id: 'codebuddy-cn', capabilities: { clientTempCleanup: false } },
  });
  assert.equal(out.code, 400);
  assert.equal(stub.calls.previewClientTempCleanup, undefined, '不支持的请求不能进入预览');
  assert.equal(stub.calls.runClientTempCleanup, undefined);
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true },
    profile: { id: 'codebuddy-cn', customTarget: true, capabilities: { clientTempCleanup: true } },
  });
  assert.equal(out.code, 400, '自定义目标不能清理客户端临时目录');
  assert.equal(out.body.error, '当前客户端不支持清理客户端临时文件');
  assert.equal(stub.calls.previewClientTempCleanup, undefined);
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.preview, true);
  assert.equal(out.body.cleanableCount, 1);
  assert.equal(stub.calls.previewClientTempCleanup, 1);
  assert.equal(stub.calls.runClientTempCleanup, undefined, '预览不能执行清理');
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { confirm: true },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.ok, true);
  assert.equal(out.body.removed, 1);
  assert.equal(out.body.removedBytes, 5);
  assert.equal(stub.calls.runClientTempCleanup, 1);
  const previewTempError = makeStorageStubs({
    previewClientTempCleanup: () => Promise.reject(new Error('预览失败原因')),
  });
  out = await callRoute(previewTempError, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { preview: true },
  });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '预览失败原因');
  const runTempError = makeStorageStubs({
    runClientTempCleanup: () => Promise.reject(new Error('')),
  });
  out = await callRoute(runTempError, {
    method: 'POST', path: '/api/storage/client-temp/cleanup', body: { confirm: true },
  });
  assert.equal(out.code, 500);
  assert.equal(out.body.ok, false);
  assert.equal(out.body.error, '清理临时文件失败 请重试');

  stub = makeStorageStubs();
  out = await callRoute(stub, { method: 'POST', path: '/api/storage/backups/cleanup', body: {} });
  assert.equal(out.code, 400);
  assert.equal(out.body.error, '清理请求无效');
  for (const keepCount of [1.5, -1, 101, 'abc', null]) {
    out = await callRoute(stub, {
      method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, keepCount },
    });
    assert.equal(out.code, 400, 'keepCount 非法必须拒绝: ' + keepCount);
    assert.equal(out.body.error, '保留份数必须是 0 到 100 的整数');
  }
  for (const maxAgeDays of [0, 366, -1, 'abc', null]) {
    out = await callRoute(stub, {
      method: 'POST', path: '/api/storage/backups/cleanup', body: { preview: true, maxAgeDays },
    });
    assert.equal(out.code, 400, 'maxAgeDays 非法必须拒绝: ' + maxAgeDays);
    assert.equal(out.body.error, '保留天数必须在 1 到 365 之间');
  }
  assert.equal(stub.calls.previewSyncBackupCleanup, undefined, '非法参数不能进入预览');
  assert.equal(stub.calls.runSyncBackupCleanup, undefined);

  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/backups/cleanup',
    body: { preview: true, keepCount: 2, maxAgeDays: 7 },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.preview, true);
  assert.deepEqual(plain(stub.calls.previewSyncBackupCleanup), { keepCount: 2, maxAgeDays: 7 });
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/backups/cleanup',
    body: { preview: true, keepCount: 0, maxAgeDays: 365 },
  });
  assert.equal(out.code, 200);
  assert.deepEqual(plain(stub.calls.previewSyncBackupCleanup), { keepCount: 0, maxAgeDays: 365 });
  out = await callRoute(stub, {
    method: 'POST', path: '/api/storage/backups/cleanup', body: { confirm: true },
  });
  assert.equal(out.code, 200);
  assert.equal(out.body.removed, 1);
  assert.deepEqual(plain(stub.calls.runSyncBackupCleanup), {});
  const backupRunError = makeStorageStubs({ runSyncBackupCleanup: () => { throw new Error('清理失败原因'); } });
  out = await callRoute(backupRunError, { method: 'POST', path: '/api/storage/backups/cleanup', body: { confirm: true } });
  assert.equal(out.code, 500);
  assert.equal(out.body.error, '清理失败原因');

  const authPos = daemonSource.indexOf('if (!isApiRequestAuthorized(req, p)) {');
  assert.ok(authPos > 0);
  for (const route of [
    "req.method === 'GET' && p === '/api/client-temp'",
    "req.method === 'POST' && p === '/api/client-temp'",
    "req.method === 'GET' && p === '/api/storage/overview'",
    "req.method === 'POST' && p === '/api/storage/client-temp/cleanup'",
    "req.method === 'POST' && p === '/api/storage/logs/cleanup'",
    "req.method === 'POST' && p === '/api/storage/backups/cleanup'",
  ]) {
    assert.ok(daemonSource.indexOf(route) > authPos, '路由必须位于统一鉴权之后: ' + route);
  }
  const publicList = daemonSource.match(/const PUBLIC_API_PATHS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(publicList, '公开免 token 名单必须存在');
  assert.doesNotMatch(publicList[1], /\/api\/client-temp|\/api\/storage/, '新增接口不能进入公开免 token 名单');
});

test('存储概览汇总可清理体积与磁盘余量 读取失败时磁盘为空', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-disk-');
  touch(path.join(dataDir, 'daemon.log.1'), 9);
  const systemTempDir = makeTempDir(t, 'workdaddy-disk-sys-');
  const service = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir,
    statfsSync: () => ({ bsize: 4096, blocks: 1000, bavail: 400 }),
  });
  await service.refresh();
  const view = plain(service.getOverview());
  assert.deepEqual(view.disk, { totalBytes: 4096000, freeBytes: 1638400 });
  const sum = view.categories.logs.cleanableBytes +
    view.categories.backups.cleanableBytes + view.categories.clientTemp.cleanableBytes;
  assert.equal(view.cleanableBytes, sum, '可清理合计等于三类互不重叠入口之和');
  assert.ok(view.categories.logs.cleanableBytes >= 9);

  const noDisk = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir,
    statfsSync: () => { throw new Error('ENOSYS'); },
  });
  await noDisk.refresh();
  assert.equal(plain(noDisk.getOverview()).disk, null, '磁盘接口不可用时返回空 不阻断统计');

  const badValues = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir,
    statfsSync: () => ({ bsize: 0, blocks: 0, bavail: 0 }),
  });
  await badValues.refresh();
  assert.equal(plain(badValues.getOverview()).disk, null, '异常容量值视为不可用');
});

test('上次清理摘要持久化到数据目录 重启后仍可读取 损坏文件不影响统计', async (t) => {
  const dataDir = makeTempDir(t, 'workdaddy-cleanup-state-');
  const systemTempDir = makeTempDir(t, 'workdaddy-cleanup-sys-');
  touch(path.join(dataDir, 'daemon.log.1'), 9);
  const service = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir,
    now: () => NOW_UI,
  });
  await service.refresh();
  const logRun = plain(service.runLogCleanup());
  assert.equal(logRun.removed, 1);
  const afterLogs = plain(service.getOverview());
  assert.deepEqual(afterLogs.categories.logs.lastResult, {
    at: NOW_UI, removed: 1, removedBytes: 9, skipped: 0,
  }, '日志清理后记录上次清理摘要');
  assert.equal(afterLogs.categories.backups.lastResult, null);
  const backupRun = plain(service.runSyncBackupCleanup());
  assert.equal(backupRun.removed, 0);
  const afterBackups = plain(service.getOverview());
  assert.deepEqual(afterBackups.categories.backups.lastResult, {
    at: NOW_UI, removed: 0, removedBytes: 0, skipped: 0, retainedRecovery: 0,
  });

  const restarted = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir,
  });
  const restartedView = plain(restarted.getOverview());
  assert.deepEqual(restartedView.categories.logs.lastResult, {
    at: NOW_UI, removed: 1, removedBytes: 9, skipped: 0,
  }, '重启后从数据目录恢复上次清理摘要');
  assert.deepEqual(restartedView.categories.backups.lastResult, {
    at: NOW_UI, removed: 0, removedBytes: 0, skipped: 0, retainedRecovery: 0,
  });

  fs.writeFileSync(path.join(dataDir, 'storage-cleanup-state.json'), '{broken');
  const broken = storageUsage.createStorageUsageService({
    dataDir, profile: WB_PROFILE, platform: 'win32', sharedDataDir: dataDir, systemTempDir,
  });
  const brokenView = plain(broken.getOverview());
  assert.equal(brokenView.categories.logs.lastResult, null, '损坏的状态文件按无记录处理');
  assert.equal(brokenView.categories.backups.lastResult, null);
});

test('存储占用新增文案在英文界面无中文残留', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(', start);
  assert.ok(start > 0 && end > start, '词典与翻译函数必须可定位');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'storage-i18n.js' });
  const samples = [
    '存储占用', '当前程序占用', '管理', '存储空间', '用户的临时文件', '日志', '备份',
    '一键清理', '正在统计', '统计失败', '占据磁盘 25.0%', '临时文件',
    '正式数据 仅统计', '去会话页清理',
    '正在统计客户端数据', '统计失败 请重新刷新',
    '占用 9.0 MB 共 30 个文件 统计不完整',
    '会话转录 6.0 MB 附属数据 3.0 MB',
    '可清理 1.0 MB 共 1 项', ' 统计不完整 无法读取的项目将保留', ' 已安排下次启动清理',
    ' 上次清理 释放 2.0 MB', ' 跳过 1 个',
    '上次清理 2026/12/01 10:00 释放 2.0 MB', ' 保留 1 份待恢复备份',
    '核对中', '清理中', '清理', '修改于', '仅列出前 2 个 共 12 个',
    '本次可清理 12 项 共 2.0 MB',
    '仅清理 7 天未修改的临时项目 保留近期文件和更新缓存',
    '正在使用的项目会跳过 其余清理后不可恢复',
    '仅清理旧轮转日志和过期更新日志',
    '仅清理旧会话同步备份 保留待恢复备份和最近一份',
    '保留待恢复的备份和最近一份同步备份 其余已结束或超过 30 天的旧备份会被清理',
    '清理旧日志', '清理旧备份', '清理临时文件',
    '没有可清理的旧日志', '没有可清理的旧备份 共享池备份和模型备份保留不清理',
    '没有可清理的临时项目',
    '旧日志 1', '旧备份 1', '临时项目 1',
    '已清理 2 个旧日志 释放 2.0 MB', '已清理 1 个旧备份 释放 1.0 MB',
    '已清理 2 个临时项目 释放 2.0 MB', '已清理 1 个旧日志 释放 1.0 MB 跳过 2 个',
    '清理旧日志失败 请重试', '清理旧备份失败 请重试', '清理临时文件失败 请重试',
    '读取存储占用失败 请重试', '重试', '刷新',
    '睡眠模式已切换为 持续禁止睡眠 保持唤醒 显示器可单独睡眠',
    '睡眠模式已切换为 允许电脑睡眠 系统默认',
    '睡眠模式已切换为 会话结束后自动睡眠 暂禁睡眠',
    '睡眠模式已切换为 持续禁止睡眠 保持唤醒',
  ];
  for (const text of samples) {
    const translated = sandbox.wbsTranslateString(text, 'en');
    assert.ok(!/[\u4e00-\u9fff]/.test(translated), `英文界面不得残留中文：${text} → ${translated}`);
    assert.notEqual(translated, text, `必须配置英文译文：${text}`);
  }
});
