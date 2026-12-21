'use strict';

// Issue #96 回归：保活刷新写入的新凭据不能被旧的原生登录文件覆盖；
// 原生会话短暂读空时也不能删除登录文件（否则后续备份全部失败）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const scriptsDir = path.join(__dirname, '..');
const libPath = path.join(scriptsDir, 'lib.js');

function readSource(...segments) {
  return fs.readFileSync(path.join(scriptsDir, ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

function extract(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return source.slice(start, end);
}

test('备份新鲜度保护：旧登录文件不得覆盖保活刚刷新的新凭据', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-backup-freshness-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const script = `
const fs = require('node:fs');
const path = require('node:path');
const lib = require(${JSON.stringify(libPath)});
const root = process.env.WBSWITCH_TEST_ROOT;
const authFile = process.env.WBSWITCH_AUTH_FILE;
const dataDir = process.env.WBSWITCH_DATA_DIR;
const uid = 'user-a';
const backupFile = path.join(dataDir, 'accounts', uid + '.info');
const authJson = (auth) => JSON.stringify({
  account: { uid, nickname: 'n', lastLogin: true },
  auth: Object.assign({ domain: 'https://www.workbuddy.cn', tokenType: 'Bearer' }, auth),
}, null, 2);
const logs = [];
const reset = (existing, incoming) => {
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(backupFile, existing);
  fs.writeFileSync(authFile, incoming);
  logs.length = 0;
};
const run = () => lib.backupCurrent(dataDir, (line) => logs.push(line));

// 1. 既有备份更新（保活刷新结果），原生登录文件更旧 -> 必须保留备份。
const newer = authJson({ accessToken: 'token-new', refreshToken: 'refresh-new', lastRefreshTime: 2000, expiresAt: 5000 });
const older = authJson({ accessToken: 'token-old', refreshToken: 'refresh-old', lastRefreshTime: 1000, expiresAt: 4000 });
reset(newer, older);
run();
const kept = { intact: fs.readFileSync(backupFile, 'utf8') === newer, logs: logs.slice() };

// 2. 登录文件确实更新 -> 正常覆盖，不能被保护逻辑误拦。
const freshest = authJson({ accessToken: 'token-newest', refreshToken: 'refresh-newest', lastRefreshTime: 3000, expiresAt: 6000 });
reset(older, freshest);
run();
const updated = { written: fs.readFileSync(backupFile, 'utf8') === freshest, logs: logs.slice() };

// 3. 登录文件时间不更新且丢掉 refreshToken -> 不能覆盖带 refreshToken 的既有备份。
const noRefresh = authJson({ accessToken: 'token-same', lastRefreshTime: 2000, expiresAt: 5000 });
reset(newer, noRefresh);
run();
const protectedRefresh = { intact: fs.readFileSync(backupFile, 'utf8') === newer, logs: logs.slice() };

process.stdout.write(JSON.stringify({ kept, updated, protectedRefresh }));
`;

  const authFile = path.join(root, 'auth', 'workbuddy-desktop.info');
  const dataDir = path.join(root, 'data');
  const run = spawnSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      WBSWITCH_TEST_ROOT: root,
      WBSWITCH_AUTH_FILE: authFile,
      WBSWITCH_DATA_DIR: dataDir,
      WBSWITCH_PROFILE: 'workbuddy-cn',
    },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const output = JSON.parse(run.stdout);

  assert.equal(output.kept.intact, true, '旧的登录文件不能覆盖备份里的新凭据');
  assert.equal(
    output.kept.logs.some((line) => /跳过覆盖 user-a 当前登录文件凭据较旧 保留更新的备份/.test(line)),
    true,
    '跳过覆盖必须留日志'
  );
  assert.equal(output.updated.written, true, '登录文件更新时必须正常更新备份');
  assert.equal(output.protectedRefresh.intact, true, '丢失 refreshToken 的旧登录文件不能覆盖可用备份');
});

test('原生会话暂不可读时保留登录文件，只有显式退出才删除', async (t) => {
  const block = extract(
    readSource('daemon.js'),
    'function syncCodeBuddyAuth() {',
    '// renderer 里的账号由官方 SDK 提供'
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-keep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  async function runSync(initialText, state) {
    const authFile = path.join(root, `auth-${Math.random().toString(36).slice(2)}`, 'native-current.info');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, initialText);
    const logs = [];
    const writes = [];
    const sandbox = {
      fs,
      path,
      AUTH_FILE: authFile,
      nativeAuthSyncTail: Promise.resolve(),
      nativeAuthUnreadableLoggedAt: 0,
      log: (line) => logs.push(line),
      accountIdentity: (value) => String((value && value.uid) || ''),
      writeCodeBuddyNativeState: (uid, explicitLogout) => writes.push({ uid, explicitLogout }),
      readCodeBuddyNativeState: () => ({ uid: 'user-a', explicitLogout: state.explicitLogout === true }),
      recoverCodeBuddyNativeSession: async () => state.recovered || null,
      codeBuddyNative: { read: async () => state.session || null },
    };
    vm.createContext(sandbox);
    vm.runInContext(block + '\nthis.syncCodeBuddyAuth = syncCodeBuddyAuth;', sandbox);
    const result = await sandbox.syncCodeBuddyAuth();
    return { authFile, result, logs, writes };
  }

  // 重启后原生会话短暂读空，且并非用户显式退出：必须保留已有登录文件。
  const kept = await runSync('{"account":{"uid":"user-a"},"auth":{"accessToken":"t"}}', { explicitLogout: false });
  assert.equal(kept.result, null);
  assert.equal(fs.existsSync(kept.authFile), true, '暂不可读时不能删除登录文件');
  assert.equal(kept.logs.some((line) => /保留现有登录文件等待恢复/.test(line)), true, '保留登录文件要留日志');

  // 用户显式退出：仍然删除登录文件，保持原有假退出语义。
  const removed = await runSync('{"account":{"uid":"user-a"},"auth":{"accessToken":"t"}}', { explicitLogout: true });
  assert.equal(removed.result, null);
  assert.equal(fs.existsSync(removed.authFile), false, '显式退出必须清空登录文件');
});
