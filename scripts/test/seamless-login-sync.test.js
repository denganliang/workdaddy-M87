'use strict';

// 无感登录多产品同步回归：
//   1. 新账号除写入当前产品账号池外，还要同步到同区域的其它产品（CN 组 WorkDaddy <-> CodeDaddy CN），
//      目标列表立即可见；同步只复制快照，不再换发（换发会吊销宿主正在使用的登录态）；
//   2. 显式导入时仍可换发，account-bridge 保留 separate 能力，跨区域产品不写入；
//   3. 目标已有更新备份时不覆盖，避免用旧快照改掉刚刷新过的登录态；
//   4. 面板在无感登录自动切换失败时也要刷新账号列表，保证新账号出现在列表里。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const accountBridge = require('../account-bridge.js');
const { accountIdentity } = require('../account-identity.js');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const UID = 'aaaa1111-2222-3333-4444-555566667777';
const NOW = 1_800_000_000_000;

function makeSession(uid, overrides = {}) {
  const account = {
    uid,
    nickname: overrides.nickname || '新账号',
    uin: '330144645288',
    phoneNumber: '137****1152',
    type: 'personal',
    lastLogin: true,
    pluginEnabled: true,
  };
  const auth = {
    accessToken: overrides.accessToken || 'source-access-token-1234567890',
    refreshToken: overrides.refreshToken || 'source-refresh-token-1234567890',
    tokenType: 'Bearer',
    domain: 'www.codebuddy.cn',
    lastRefreshTime: overrides.lastRefreshTime || NOW,
    expiresAt: overrides.expiresAt || NOW + 28 * 24 * 3600 * 1000,
    refreshExpiresAt: NOW + 29 * 24 * 3600 * 1000,
  };
  return { account, auth, accounts: [account], allAccounts: [account] };
}

function profileTable() {
  return {
    'workbuddy-cn': { id: 'workbuddy-cn', region: 'cn', appName: 'WorkDaddy', apiHost: 'https://www.codebuddy.cn' },
    'codebuddy-cn': { id: 'codebuddy-cn', region: 'cn', appName: 'CodeDaddy CN', apiHost: 'https://www.codebuddy.cn' },
    'workbuddy-ai': { id: 'workbuddy-ai', region: 'intl', appName: 'WorkDaddy AI', apiHost: 'https://www.workbuddy.ai' },
    'codebuddy-intl': { id: 'codebuddy-intl', region: 'intl', appName: 'CodeDaddy', apiHost: 'https://www.codebuddy.ai' },
  };
}

test('账号互通同步：显式导入可换发独立凭据，跨区域不写', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-peer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = {
    'workbuddy-cn': path.join(root, 'workbuddy-cn'),
    'codebuddy-cn': path.join(root, 'codebuddy-cn'),
    'workbuddy-ai': path.join(root, 'workbuddy-ai'),
    'codebuddy-intl': path.join(root, 'codebuddy-intl'),
  };
  const profiles = profileTable();
  const session = makeSession(UID);
  const separateCalls = [];
  const result = await accountBridge.syncBridgeAccountToPeers({
    uid: UID,
    sourceSession: session,
    currentProfileId: 'workbuddy-cn',
    profileIds: Object.keys(profiles),
    dataDirOf: (id) => dirs[id],
    regionOf: (id) => profiles[id].region,
    decrypt: (value) => value,
    now: NOW,
    separate: async (profileId, targetSession) => {
      separateCalls.push({ profileId, authToken: targetSession.auth.refreshToken });
      return {
        ok: true,
        auth: Object.assign({}, targetSession.auth, {
          accessToken: 'peer-access-' + profileId,
          refreshToken: 'peer-refresh-' + profileId,
          lastRefreshTime: NOW + 1000,
        }),
      };
    },
  });

  assert.deepEqual(result.results.map((item) => item.profileId), ['codebuddy-cn'], '只同步同区域其它产品');
  assert.equal(result.results[0].synced, true);
  assert.equal(result.results[0].separated, true);
  assert.equal(separateCalls.length, 1);
  assert.equal(separateCalls[0].authToken, session.auth.refreshToken, '换发必须基于新登录快照');

  const peerFile = path.join(dirs['codebuddy-cn'], 'accounts', UID + '.info');
  const peer = JSON.parse(fs.readFileSync(peerFile, 'utf8'));
  assert.equal(peer.account.uid, UID);
  assert.equal(peer.account.nickname, '新账号');
  assert.equal(peer.auth.accessToken, 'peer-access-codebuddy-cn', '目标产品必须换发独立 accessToken');
  assert.equal(peer.auth.refreshToken, 'peer-refresh-codebuddy-cn', '目标产品必须换发独立 refreshToken');
  assert.equal(session.auth.accessToken, 'source-access-token-1234567890', '源产品凭据不能被改写');
  assert.equal(fs.existsSync(path.join(dirs['workbuddy-cn'], 'accounts', UID + '.info')), false, '当前产品账号池不重复写');
  assert.equal(fs.existsSync(path.join(dirs['workbuddy-ai'], 'accounts', UID + '.info')), false, '跨区域 international 产品不写');
  assert.equal(fs.existsSync(path.join(dirs['codebuddy-intl'], 'accounts', UID + '.info')), false, '跨区域 international 产品不写');
});

test('账号互通同步：目标已有更新备份时不覆盖，换发失败保留快照并回报', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-peer2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = path.join(root, 'workbuddy-cn');
  const peerDir = path.join(root, 'codebuddy-cn');
  const profiles = profileTable();
  const dirs = { 'workbuddy-cn': localDir, 'codebuddy-cn': peerDir, 'workbuddy-ai': path.join(root, 'ai'), 'codebuddy-intl': path.join(root, 'intl') };

  // 目标产品已有比源更新的一份登录态：不能覆盖。
  const uidNewer = 'bbbb1111-2222-3333-4444-555566667777';
  const newerSession = makeSession(uidNewer, { lastRefreshTime: NOW + 3000, accessToken: 'peer-newer-access' });
  const newerFile = path.join(peerDir, 'accounts', uidNewer + '.info');
  fs.mkdirSync(path.dirname(newerFile), { recursive: true });
  fs.writeFileSync(newerFile, JSON.stringify(newerSession));
  const beforeNewer = fs.readFileSync(newerFile, 'utf8');
  const skipped = await accountBridge.syncBridgeAccountToPeers({
    uid: uidNewer,
    sourceSession: makeSession(uidNewer, { lastRefreshTime: NOW, accessToken: 'source-older-access' }),
    currentProfileId: 'workbuddy-cn',
    profileIds: Object.keys(profiles),
    dataDirOf: (id) => dirs[id],
    regionOf: (id) => profiles[id].region,
    decrypt: (value) => value,
    now: NOW,
    separate: async () => { throw new Error('不应触发换发'); },
  });
  assert.equal(skipped.results.length, 0, '目标已有更新备份时跳过');
  assert.equal(fs.readFileSync(newerFile, 'utf8'), beforeNewer, '较旧的源快照不能覆盖目标');

  // 目标不存在但换发失败：快照仍写入（列表可见），结果回报失败原因。
  const uidFail = 'cccc1111-2222-3333-4444-555566667777';
  const failed = await accountBridge.syncBridgeAccountToPeers({
    uid: uidFail,
    sourceSession: makeSession(uidFail),
    currentProfileId: 'workbuddy-cn',
    profileIds: Object.keys(profiles),
    dataDirOf: (id) => dirs[id],
    regionOf: (id) => profiles[id].region,
    decrypt: (value) => value,
    now: NOW,
    separate: async () => ({ ok: false, error: 'HTTP 500' }),
  });
  assert.equal(failed.results.length, 1);
  assert.equal(failed.results[0].synced, true);
  assert.equal(failed.results[0].separated, false);
  assert.equal(failed.results[0].separateError, 'HTTP 500');
  const failFile = path.join(peerDir, 'accounts', uidFail + '.info');
  const kept = JSON.parse(fs.readFileSync(failFile, 'utf8'));
  assert.equal(kept.auth.accessToken, 'source-access-token-1234567890', '换发失败保留可用快照');
  assert.equal(kept.account.uid, uidFail);
});

function loadSeamlessSandbox(root, refreshImpl) {
  const start = daemonSource.indexOf('function normTs(v) {');
  const end = daemonSource.indexOf('// 轮询一次授权结果：未完成返回 {done:false}；完成则入库并返回账号信息');
  assert.ok(start > 0 && end > start, '无感登录入库代码块必须可定位');
  const block = daemonSource.slice(start, end);
  const localDir = path.join(root, 'workbuddy-cn');
  const profiles = profileTable();
  const logs = [];
  const refreshCalls = [];
  let syncPromise = null;
  const wrappedBridge = Object.assign({}, accountBridge, {
    syncBridgeAccountToPeers(options) {
      syncPromise = accountBridge.syncBridgeAccountToPeers(options);
      return syncPromise;
    },
  });
  const sandbox = {
    fs,
    path,
    URL,
    Buffer,
    Date,
    Number,
    String,
    Object,
    Array,
    Math,
    JSON,
    Promise,
    PROFILE: profiles['workbuddy-cn'],
    PROFILES: profiles,
    DATA_DIR: localDir,
    DAEMON_VERSION: 'test',
    WB_API_ENDPOINT: 'https://www.codebuddy.cn',
    WB_API_PREFIX: '/v2/plugin',
    OAUTH_TIMEOUT_SECONDS: 600,
    OAUTH_RESULT_RETENTION_SECONDS: 300,
    oauthStates: new Map(),
    accountBridge: wrappedBridge,
    accountIdentity,
    getProfile: (id) => profiles[id],
    accountProfileDataDir: (id) => (id === 'workbuddy-cn' ? localDir : path.join(root, id)),
    backupPath: (dir, uid) => path.join(dir, 'accounts', uid + '.info'),
    ensureDirs: (dir) => fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true }),
    migrateAccountIdentities: () => {},
    updateMeta: () => {},
    currentAuthFile: () => null,
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''),
    refreshAuthToken: async (auth, options) => {
      refreshCalls.push({ auth, options });
      return refreshImpl(auth, options);
    },
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);
  return {
    sandbox,
    logs,
    refreshCalls,
    localDir,
    waitSync: async () => { if (syncPromise) await syncPromise; },
  };
}

test('daemon 无感登录入库：只复制快照到 CodeDaddy CN，不发任何刷新请求', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-daemon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = loadSeamlessSandbox(root, async () => {
    throw new Error('无感登录同步不允许换发凭据');
  });
  const tokenData = {
    accessToken: 'fresh-login-access-token-1234567890',
    refreshToken: 'fresh-login-refresh-token-1234567890',
    expiresAt: NOW + 28 * 24 * 3600 * 1000,
    refreshExpiresAt: NOW + 29 * 24 * 3600 * 1000,
    domain: 'www.codebuddy.cn',
    sessionState: 'state-1',
  };
  const accData = { uid: UID, nickname: '新登录号', phoneNumber: '138****0000', uin: '123456789', type: 'personal' };

  const saved = ctx.sandbox.saveSeamlessAccount(tokenData, accData);
  assert.equal(saved.uid, UID);
  assert.deepEqual(Object.keys(saved).sort(), ['email', 'nickname', 'uid'], '返回给面板的结果不能带出任何 token');
  assert.equal(JSON.stringify(saved).includes('token'), false);

  const localFile = path.join(ctx.localDir, 'accounts', UID + '.info');
  assert.equal(fs.existsSync(localFile), true, '本产品备份必须写入');
  await ctx.waitSync();

  assert.equal(ctx.refreshCalls.length, 0,
    '拿到刚登录的 refresh token 就去换发会把宿主正在使用的登录态当场吊销');

  const peerFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  assert.equal(fs.existsSync(peerFile), true, '新账号必须同步到 CodeDaddy CN 账号池');
  const peer = JSON.parse(fs.readFileSync(peerFile, 'utf8'));
  assert.equal(peer.account.uid, UID);
  assert.equal(peer.account.nickname, '新登录号');
  assert.equal(peer.auth.accessToken, 'fresh-login-access-token-1234567890', '同步的是同一份可用快照');
  assert.equal(peer.auth.refreshToken, 'fresh-login-refresh-token-1234567890');
  const local = JSON.parse(fs.readFileSync(localFile, 'utf8'));
  assert.equal(local.auth.accessToken, 'fresh-login-access-token-1234567890', '当前产品保留原始登录凭据');
  assert.equal(fs.existsSync(path.join(root, 'workbuddy-ai', 'accounts', UID + '.info')), false);
  assert.equal(fs.existsSync(path.join(root, 'codebuddy-intl', 'accounts', UID + '.info')), false);
  assert.equal(ctx.logs.some((line) => line.includes('无感登录已入库账号')), true);
  assert.equal(ctx.logs.some((line) => line.includes('已同步到 CodeDaddy CN')), true);
});

test('daemon 无感登录入库：换发接口不可用时也能让其它产品立即看到新账号', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-daemon2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = loadSeamlessSandbox(root, async () => ({ ok: false, error: '12153 revoked' }));
  const tokenData = {
    accessToken: 'fresh-login-access-token-1234567890',
    refreshToken: 'fresh-login-refresh-token-1234567890',
    expiresAt: NOW + 28 * 24 * 3600 * 1000,
    refreshExpiresAt: NOW + 29 * 24 * 3600 * 1000,
    domain: 'www.codebuddy.cn',
  };
  ctx.sandbox.saveSeamlessAccount(tokenData, { uid: UID, nickname: '同步成功', uin: '123', type: 'personal' });
  await ctx.waitSync();
  const peerFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  assert.equal(fs.existsSync(peerFile), true, '其它产品列表要立刻看到新账号');
  const peer = JSON.parse(fs.readFileSync(peerFile, 'utf8'));
  assert.equal(peer.auth.accessToken, 'fresh-login-access-token-1234567890');
  assert.equal(ctx.refreshCalls.length, 0, '同步路径不应该调用刷新接口');
});

test('面板：无感登录自动切换失败后也要刷新账号列表', () => {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const end = injectSource.indexOf('// ===== 主题系统', start);
  assert.ok(start > 0 && end > start, '无感登录流程必须可定位');
  const body = injectSource.slice(start, end);
  assert.match(
    body,
    /账号已授权 但自动切换失败[\s\S]{0,400}setBuildTimeout\(refresh/,
    '新账号已入库，切换失败时也要触发列表刷新'
  );
});
