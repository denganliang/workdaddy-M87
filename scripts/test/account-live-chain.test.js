'use strict';

// 「一条刷新链只能有一个换发者」的回归：
//   官方刷新接口会轮换 refresh token，换发成功的一瞬间旧值就被吊销。真实事故是
//   CodeDaddy 无感登录成功后，daemon 立刻拿刚采集到的 refresh token 给 WorkDaddy
//   换发了一份「独立凭据」，七分钟后这个新账号在两边都变成 refresh token revoked，
//   用户看到的是「刚登录、还没使用就身份过期」。
// 锁定的行为：
//   1. 换发前先找这条链是否正被某个产品的登录态使用；被使用就只同步、不发请求；
//   2. 同步只允许用更新的登录态覆盖，不能把本产品刚换发的凭据退回去；
//   3. 没人使用时才换发，换发成功后立刻镜像给同区其它产品，避免它们拿着旧值等死；
//   4. 无感登录的跨产品同步只复制快照，不再换发。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const accountBridge = require('../account-bridge.js');
const { accountIdentity } = require('../account-identity.js');
const { normalizeTimestamp } = require('../token-refresh.js');

const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const UID = '31adf5b6-ac53-4d51-a406-53fe8dda5eb7';
const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;

function profileTable(root) {
  return {
    'workbuddy-cn': {
      id: 'workbuddy-cn', region: 'cn', appName: 'WorkDaddy',
      authFile: path.join(root, 'workbuddy-cn', 'native-current.info'),
    },
    'codebuddy-cn': {
      id: 'codebuddy-cn', region: 'cn', appName: 'CodeDaddy CN',
      authFile: path.join(root, 'codebuddy-cn', 'native-current.info'),
    },
    'workbuddy-ai': {
      id: 'workbuddy-ai', region: 'intl', appName: 'WorkDaddy AI',
      authFile: path.join(root, 'workbuddy-ai', 'native-current.info'),
    },
    'codebuddy-intl': {
      id: 'codebuddy-intl', region: 'intl', appName: 'CodeDaddy',
      authFile: path.join(root, 'codebuddy-intl', 'native-current.info'),
    },
  };
}

function session(uid, overrides = {}) {
  return {
    account: { uid, nickname: overrides.nickname || '账号', uin: '330144645288', type: 'personal' },
    auth: {
      accessToken: overrides.accessToken || 'access-' + (overrides.tag || 'live'),
      refreshToken: overrides.refreshToken || 'refresh-' + (overrides.tag || 'live'),
      domain: 'www.codebuddy.cn',
      lastRefreshTime: overrides.lastRefreshTime || NOW,
      expiresAt: overrides.expiresAt || NOW + 28 * DAY,
    },
  };
}

function writeSession(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function liveChainBlock() {
  const start = daemonSource.indexOf('/* [account-live-chain] begin');
  const end = daemonSource.indexOf('/* [account-live-chain] end */');
  assert.ok(start > 0 && end > start, '登录态持有者代码块必须可定位');
  return daemonSource.slice(start, end);
}

function createSandbox(root, options = {}) {
  const profiles = profileTable(root);
  const logs = [];
  const backups = new Map();
  const state = { accounts: {} };
  const sandbox = {
    fs,
    path,
    JSON,
    String,
    Number,
    Object,
    Date,
    Promise,
    process,
    sharedDataDir: () => root,
    PROFILE: profiles[options.profileId || 'workbuddy-cn'],
    PROFILES: profiles,
    getProfile: (id) => profiles[id],
    accountIdentity,
    normalizeTokenTimestamp: normalizeTimestamp,
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    accountBackupFile: (uid) => path.join(root, 'workbuddy-cn', 'accounts', uid + '.info'),
    backupAuthRuntimeCache: new Map(),
    rememberTokenRefreshSuccess: (uid, file, auth) => {
      state.accounts[uid] = { signature: 'sig:' + fs.statSync(file).size, lastRefreshTime: auth.lastRefreshTime };
    },
    clearTokenRejected: (uid) => { delete state.accounts[uid].authRejected; },
    persistedAccountRejection: (uid) => (state.accounts[uid] && state.accounts[uid].authRejected ? state.accounts[uid] : null),
    accountBackupSignature: (file) => {
      try { return 'sig:' + fs.statSync(file).size; } catch (_) { return ''; }
    },
    accountBridge: options.accountBridge || accountBridge,
    accountProfileDataDir: (id) => path.dirname(profiles[id].authFile),
    redactDiagnosticText: (value) => String(value || ''),
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(liveChainBlock(), sandbox);
  return { sandbox, logs, state, profiles };
}

test('换发前先认领登录态：别的产品正在用的链只同步不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW + 5000 }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'old', lastRefreshTime: NOW }));

  const { sandbox, logs } = createSandbox(root);
  const holder = sandbox.liveAccountHolder(UID);
  assert.ok(holder, '必须能识别出 CodeDaddy 正在使用这个账号');
  assert.equal(holder.profileId, 'codebuddy-cn');

  const adopted = sandbox.adoptLiveAccountSession(UID, holder);
  assert.equal(adopted, true, '本产品这份更旧时必须用登录态覆盖');
  const mine = JSON.parse(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8'));
  assert.equal(mine.auth.refreshToken, 'refresh-live', '同步的必须是登录态那份凭据');
  assert.equal(logs.length, 0, '同步本身不写日志，由调用方记录');

  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), false, '两边一致时不再重复写盘');
});

test('同步不允许倒退：本产品刚换发过的凭据优先', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'fresh', lastRefreshTime: NOW + 60_000 }));

  const { sandbox } = createSandbox(root);
  const holder = sandbox.liveAccountHolder(UID);
  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), false, '更旧的登录态不能覆盖刚换发的备份');
  const mine = JSON.parse(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8'));
  assert.equal(mine.auth.refreshToken, 'refresh-fresh');
});

test('跨区与过期登录态都不算持有者', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 国际版登录位不能拦住国内版账号的换发。
  writeSession(path.join(root, 'workbuddy-ai', 'native-current.info'), session(UID));
  let ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '跨区产品不算这条链的持有者');

  // 登录位上的 accessToken 已过期：宿主这份登录态本身也失效了，不能永久阻止续期。
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { expiresAt: Date.now() - 1000 }));
  ctx = createSandbox(root);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, '过期登录态不能阻止备份续期');
});

test('凭据可用判定：沿用登录态视为可用，被服务端拒绝则不算', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-chain4-'));
  const { sandbox } = createSandbox(root);
  try {
    assert.equal(sandbox.accountCredentialAccepted({ live: true, adopted: true, rejected: false }), true);
    assert.equal(sandbox.accountCredentialAccepted({ live: true, rejected: true }), false);
    assert.equal(sandbox.accountCredentialAccepted({ live: true }), true);
    assert.equal(sandbox.accountCredentialAccepted({ refreshed: true, persisted: true }), true);
    assert.equal(sandbox.accountCredentialAccepted({ refreshed: true, persisted: false }), false);
    assert.equal(sandbox.accountCredentialAccepted(null), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('换发成功后镜像给同区其它产品：只复制字节，绝不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-mirror-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  const peerFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  const otherRegion = path.join(root, 'workbuddy-ai', 'accounts', UID + '.info');
  writeSession(source, session(UID, { tag: 'refreshed', lastRefreshTime: NOW + 10_000 }));
  writeSession(peerFile, session(UID, { tag: 'stale', lastRefreshTime: NOW }));
  writeSession(otherRegion, session(UID, { tag: 'stale', lastRefreshTime: NOW }));

  const result = accountBridge.mirrorAccountFileToPeers({
    uid: UID,
    sourceFile: source,
    currentProfileId: 'workbuddy-cn',
    profileIds: ['workbuddy-cn', 'codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl'],
    dataDirOf: (id) => path.join(root, id),
    regionOf: (id) => (id.indexOf('ai') >= 0 || id.indexOf('intl') >= 0 ? 'intl' : 'cn'),
    decrypt: (value) => value,
    now: NOW + 20_000,
  });
  assert.deepEqual(result.results.filter((item) => item.mirrored).map((item) => item.profileId), ['codebuddy-cn'],
    '只镜像同区其它产品');
  assert.equal(fs.readFileSync(peerFile, 'utf8'), fs.readFileSync(source, 'utf8'), '镜像必须是逐字节复制');
  assert.deepEqual(JSON.parse(fs.readFileSync(otherRegion, 'utf8')).auth.refreshToken, 'refresh-stale',
    '跨区产品不能写入');
});

test('换发锁：同一账号同一时刻只允许一个产品换发，过期锁可接管', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { sandbox } = createSandbox(root);

  const first = sandbox.acquireAccountChainLock(UID);
  assert.ok(first, '第一次必须拿到锁');
  assert.equal(sandbox.acquireAccountChainLock(UID), '', '另一个产品的 daemon 不能同时换发同一条链');

  sandbox.releaseAccountChainLock(first);
  const again = sandbox.acquireAccountChainLock(UID);
  assert.ok(again, '释放后可以重新获取');
  sandbox.releaseAccountChainLock(again);

  // 进程崩溃留下的锁不能永久锁死换发：超过 TTL 直接接管。
  const stuck = sandbox.acquireAccountChainLock(UID);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(stuck, old, old);
  const takeover = sandbox.acquireAccountChainLock(UID);
  assert.equal(takeover, stuck, '过期锁必须被接管，否则这个账号再也不会续期');
  sandbox.releaseAccountChainLock(takeover);
});

test('被服务端拒绝后，允许用更旧但可用的源副本接回', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-live-older-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const peerDir = path.join(root, 'codebuddy-cn', 'accounts');
  const localDir = path.join(root, 'workbuddy-cn', 'accounts');
  writeSession(path.join(peerDir, UID + '.info'), session(UID, { tag: 'older-but-alive', lastRefreshTime: NOW }));
  writeSession(path.join(localDir, UID + '.info'), session(UID, { tag: 'newer-but-dead', lastRefreshTime: NOW + 60_000 }));

  const base = {
    uid: UID,
    sourceProfile: 'codebuddy-cn',
    currentProfileId: 'workbuddy-cn',
    dataDirOf: (id) => path.join(root, id),
    regionOf: (id) => (id.indexOf('ai') >= 0 || id.indexOf('intl') >= 0 ? 'intl' : 'cn'),
    decrypt: (value) => value,
    overwrite: true,
    now: NOW + 120_000,
    separate: async () => true,
  };
  const strict = await accountBridge.importBridgeAccount(Object.assign({}, base));
  assert.equal(strict.imported, false, '默认只接受更新的副本，避免把好的换坏');
  const relaxed = await accountBridge.importBridgeAccount(Object.assign({}, base, { allowOlderSource: true }));
  assert.equal(relaxed.imported, true, '本产品这份已被拒绝时，更旧但可用的副本也必须能接回来');
  const replaced = JSON.parse(fs.readFileSync(path.join(localDir, UID + '.info'), 'utf8'));
  assert.equal(replaced.auth.refreshToken, 'refresh-older-but-alive');
});

test('daemon 接线：换发前查持有者、换发后镜像、无感登录同步不再换发', () => {
  const refreshBlock = daemonSource.slice(
    daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {'),
    daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {'),
  );
  assert.match(refreshBlock, /const holder = liveAccountHolder\(uid\);[\s\S]{0,900}reason: 'live-session'/,
    '换发前必须先确认这条链有没有被登录态使用');
  assert.ok(
    refreshBlock.indexOf('liveAccountHolder(uid)') < refreshBlock.indexOf('await refreshAuthToken('),
    '持有者检查必须在刷新请求之前',
  );
  assert.match(refreshBlock, /if \(saved && saved\.persisted === true\) mirrorAccountToPeers\(uid\)/,
    '换发成功后必须立刻镜像给同区其它产品，否则对方手里的旧 refresh token 已被吊销');

  const seamlessBlock = daemonSource.slice(
    daemonSource.indexOf('function syncSeamlessAccountToPeers(uid, session) {'),
    daemonSource.indexOf('// 把无感登录采集到的账号写入 accounts/<uid>.info 备份'),
  );
  assert.doesNotMatch(seamlessBlock, /separate:/,
    '无感登录同步不能换发：会当场把宿主正在使用的登录态吊销');
  assert.doesNotMatch(seamlessBlock, /refreshAuthToken\(/,
    '无感登录同步不发任何刷新请求');

  assert.equal((daemonSource.match(/return accountCredentialAccepted\(refreshed\);|return accountCredentialAccepted\(revalidated\);/g) || []).length >= 3, true,
    '导入、自愈与切号复核都要接受「沿用登录态」这一结论');
  assert.match(daemonSource, /async function reseedAccountFromBridge[\s\S]{0,1200}liveAccountHolder\(id\)/,
    '被拒绝后要优先从其它产品的登录态同步，而不是拿死链反复换发');

  const switchBlock = daemonSource.slice(
    daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {'),
    daemonSource.indexOf('if (!codeBuddyNative) {', daemonSource.indexOf('async function switchAccountForProfile(uid, options = {}) {')),
  );
  assert.match(switchBlock, /ACCOUNT_IN_USE_ELSEWHERE/,
    '目标账号正在别的产品使用时必须拦下切号：两边同时登录会让整条链一起被吊销');
  assert.doesNotMatch(switchBlock, /reseedAccountFromBridge\(uid, 'switch-prepare'/,
    '切号不许先把对方副本导进来再换发：多一次刷造就多一次和宿主刷新撞车的机会');
  assert.doesNotMatch(switchBlock, /const prepared = await refreshAccountBackupToken/,
    '切号不许无条件换发：宿主自己会在切号后刷新，抢先换发会让它拿旧值触发复用检测');
  assert.match(switchBlock, /if \(rejectedNow\) \{[\s\S]{0,400}refreshAccountBackupToken\(uid, \{ force: true \}\)/,
    '只有这份凭据已被服务端拒绝过才允许在切号前换发一次');
  assert.match(daemonSource, /allowOlderSource: localRejected/,
    '本产品这份已被拒绝时才允许用更旧的源副本接回');

  const recoveryBlock = daemonSource.slice(
    daemonSource.indexOf('async function recoverCodeBuddyNativeSession() {'),
    daemonSource.indexOf('function syncCodeBuddyAuth() {'),
  );
  assert.doesNotMatch(recoveryBlock, /adoptLiveAccountSession/,
    '宿主掉线时不能把别的产品正在使用的登录态复制回来，否则制造第二个持有者');
  assert.match(recoveryBlock, /正在 \$\{holderName\} 使用 不在本产品恢复登录态/,
    '账号在别的产品手上时要保持未登录，不能反复写回已作废的凭据');
  assert.match(switchBlock, /if \(stillRejected && !accountCredentialAccepted\(revalidated\)\)/,
    '只有服务端明确拒绝才拦切号，网络失败仍要允许用现有 accessToken 切换');
});
