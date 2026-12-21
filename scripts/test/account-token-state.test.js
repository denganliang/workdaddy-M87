'use strict';

// CodeDaddy 切号后「账号过期 → 自动恢复 → 再被拒」死循环的守卫：
//   1. 服务端已拒绝（refresh 返回 401/revoked）的备份不再用于自动恢复；
//   2. 同一 uid 在窗口内恢复 2 次即熔断，等用户重新登录，不再每 15 秒写回死凭据；
//   3. 拒绝结论随备份签名变化自动失效，成功刷新会覆盖它。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { chooseRecoveryUid, recoveryBlockedUid, recordRecoveryAttempt, RECOVERY_WINDOW_MS } = require('../codebuddy-native-recovery.js');
const { isAuthRejectedError } = require('../token-refresh.js');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function account(uid, extra) {
  return Object.assign({ uid, authValid: true, lastRefreshTime: 1000 }, extra || {});
}

test('换发期间备份被改写时合并写回，不丢弃刚换到的凭据', () => {
  const start = daemonSource.indexOf('function persistRefreshedAccount');
  const end = daemonSource.indexOf('async function performAccountTokenRefresh');
  assert.ok(start > 0 && end > start, '找不到换发落盘函数');
  const block = daemonSource.slice(start, end);
  // 旧实现遇到文件被改写就丢弃这次换发结果；服务端此时已把旧 refresh token 作废，
  // 丢掉等于让账号下次刷新触发复用检测、整条链被吊销。
  assert.doesNotMatch(block, /account-changed-during-refresh/,
    '换发结果绝不能因为备份被宿主改写就丢弃');
  assert.match(block, /已把新凭据合并写回/,
    '备份被改写时要合并写回新凭据');
  assert.match(block, /宿主在我们之后换发过/,
    '宿主已经换发过时保留宿主的凭据，不能覆盖');
});

test('自动恢复只选可用备份：绝不换成另一个账号', () => {
  const accounts = [
    account('dead-account', { authRejected: true, lastRefreshTime: 9000 }),
    account('live-account', { lastRefreshTime: 1000 }),
  ];
  assert.equal(chooseRecoveryUid(accounts, { uid: 'dead-account' }, 'dead-account'), '',
    '过期账号不能自动切到另一个账号：会话归属留在原账号，用户会看到对话没了');
  assert.equal(chooseRecoveryUid(accounts, { uid: 'live-account' }, 'live-account'), 'live-account',
    '只恢复登录位上原本那个账号');
});

test('自动恢复尊重显式退出与只读凭据', () => {
  assert.equal(chooseRecoveryUid([account('user-a')], { explicitLogout: true }, 'user-a'), '');
  assert.equal(chooseRecoveryUid([account('user-a', { authValid: false })], {}, 'user-a'), '');
  assert.equal(chooseRecoveryUid([account('user-a')], {}, 'user-a'), 'user-a');
});

test('同一 uid 窗口内恢复两次后熔断，窗口外重新计数', () => {
  const start = 1_000_000;
  const first = recordRecoveryAttempt({}, 'user-a', start);
  assert.deepEqual({ uid: first.uid, attempts: first.attempts, blockedAt: first.blockedAt }, { uid: 'user-a', attempts: 1, blockedAt: 0 });

  const second = recordRecoveryAttempt({ recovery: first }, 'user-a', start + 15_000);
  assert.equal(second.attempts, 2);
  assert.equal(second.blockedAt, start + 15_000, '第二次恢复后必须熔断');

  const state = { recovery: second };
  assert.equal(recoveryBlockedUid(state, start + 20_000), 'user-a');
  assert.equal(chooseRecoveryUid([account('user-a')], state, 'user-a', start + 20_000), '',
    '熔断期间不能再自动恢复同一 uid');
  assert.equal(recoveryBlockedUid(state, start + 20_000 + RECOVERY_WINDOW_MS + 1), '',
    '窗口结束后自动解除熔断');

  const later = recordRecoveryAttempt(state, 'user-a', start + 20_000 + RECOVERY_WINDOW_MS + 1);
  assert.equal(later.attempts, 1, '窗口外的恢复重新计数');
  assert.equal(later.blockedAt, 0);

  const switched = recordRecoveryAttempt(state, 'user-b', start + 20_000);
  assert.equal(switched.attempts, 1, '换账号重新计数');
});

test('刷新接口的 401 与吊销响应归类为需要重新登录', () => {
  assert.equal(isAuthRejectedError('12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)'), true);
  assert.equal(isAuthRejectedError('HTTP 401'), true);
  assert.equal(isAuthRejectedError('请求失败 401 Unauthorized'), true);
  assert.equal(isAuthRejectedError('fetch failed'), false);
  assert.equal(isAuthRejectedError('HTTP 500'), false);
  assert.equal(isAuthRejectedError(''), false);
  assert.equal(isAuthRejectedError(undefined), false);
});

function loadTokenStateBlock() {
  const start = daemonSource.indexOf('/* [account-token-state] begin');
  const end = daemonSource.indexOf('/* [account-token-state] end */');
  assert.ok(start > 0 && end > start, '拒绝标记代码块必须可定位');
  return daemonSource.slice(start, end);
}

function tokenStateSandbox() {
  const state = { accounts: {} };
  const logs = [];
  const signatures = new Map();
  const sandbox = {
    Date,
    JSON,
    String,
    loadTokenRefreshState: () => state,
    saveTokenRefreshState: () => {},
    accountBackupFile: (uid) => path.join('C:/backups', uid + '.info'),
    accountBackupSignature: (file) => signatures.get(path.basename(file, '.info')) || '',
    redactDiagnosticText: (value) => String(value || ''),
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(loadTokenStateBlock(), sandbox);
  return { sandbox, state, logs, signatures };
}

test('拒绝标记只在同一份备份上生效，备份被新登录态替换后自动失效', () => {
  const { sandbox, state, signatures } = tokenStateSandbox();
  signatures.set('user-a', 'mtime-1:100');
  sandbox.markAccountAuthRejected('user-a', 'mtime-1:100', 'refresh token revoked (http 401)');
  assert.equal(state.accounts['user-a'].authRejected, true);
  assert.equal(sandbox.persistedAccountRejection('user-a', 'mtime-1:100').rejectedAt > 0, true);
  assert.equal(sandbox.persistedAccountRejection('user-a', 'mtime-2:120'), null,
    '备份被新的登录态替换后不能再沿用已拒绝结论');

  // 成功刷新会整条覆盖记录，拒绝标记随之消失。
  state.accounts['user-a'] = { signature: 'mtime-1:100', credentialsPersisted: true, lastRefreshTime: 1 };
  assert.equal(sandbox.persistedAccountRejection('user-a', 'mtime-1:100'), null);
});

test('daemon 接线：拒绝的凭据不再自动恢复，也不再重复刷新；导入会换发并可自愈', () => {
  assert.match(daemonSource, /const accounts = listAccountsWithRuntimeTokenCache\(\);[\s\S]{0,400}recoverNativeSession\(/,
    '自动恢复必须基于带拒绝标记的账号列表');
  assert.match(daemonSource, /lastUid: nativeLoginFileUid\(\)/,
    '自动恢复只许恢复登录位上原本那个账号，不能换成别的账号');
  assert.match(daemonSource, /authRejected: true, authRejectedAt: rejected\.rejectedAt \|\| null, authValid: false/,
    '已拒绝的账号必须让卡片走「切换并重新登录」，而不是继续写死凭据');
  assert.match(daemonSource, /writeCodeBuddyNativeState\(recovered\.uid, false, recordRecoveryAttempt\(state, recovered\.uid\)\)/,
    '每次恢复都要记账，否则熔断永远不会触发');
  assert.match(daemonSource, /const rejection = persistedAccountRejection\(uid, sourceSignature\);[\s\S]{0,400}reason: 'auth-rejected'/,
    '已拒绝的账号同一天内不能被保活反复刷新');
  assert.match(daemonSource, /if \(isAuthRejectedError\(result\.error\)\) \{[\s\S]{0,160}markAccountAuthRejected\(uid, sourceSignature, result\.error\)/,
    '刷新返回 401/revoked 必须持久标记为需要重新登录');
  assert.match(daemonSource, /markAccountAuthRejected\(uid, sourceSignature, result\.error\);[\s\S]{0,200}reseedAccountFromBridge\(uid, 'auth-rejected'/,
    '被拒绝后要立刻尝试从其它产品接回可用快照');
  assert.equal((daemonSource.match(/separate: async \(id\) => \{\s*\n\s*const refreshed = await refreshAccountBackupToken\(id, \{ force: true \}\);/g) || []).length, 2,
    '单账号导入与批量导入都必须换发本产品凭据，否则四个产品会共用同一条链');
  assert.doesNotMatch(daemonSource, /verify: async \(id\) => accountBridge\.localCredentialUsable/,
    '导入不能退化成只做本地检查，那样副本永远不会独立保活');
  assert.match(daemonSource, /await reseedRejectedAccount\(uid, 'switch', \{ force: true \}\)/,
    '切到已失效的账号前要先从其它产品接回可用快照');
  assert.match(daemonSource, /if \(account\.authRejected !== true\) continue;[\s\S]{0,160}reseedAccountFromBridge\(account\.uid, 'keepalive'\)/,
    '每日保活要顺带修复已被拒绝的账号');
  assert.match(daemonSource, /overwrite: true,\n\s*allowOlderSource: localRejected,\n\s*separate: async \(target\) => \{/,
    '自愈覆盖必须换发，不能把别的产品的死快照留在本产品');
});
