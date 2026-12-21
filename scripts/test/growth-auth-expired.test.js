'use strict';

// Issue #89 回归：官方网关用 HTML 401 拒绝 token 时，成长中心/签到/积分链路必须
// 归类成「登录身份过期」并触发一次强制续期，而不是报成「接口返回了无法解析的数据」。
//
// 锁定的行为：
//   1. growth-active / growth-daily 的 401 响应抛 expired 错误，文案是登录身份过期。
//   2. daemon 的 401 自愈：续期成功用新 token 重试一次并清掉过期标记；
//      续期失败保留过期标记，供账号卡片显示需要重新登录。
//   3. /api/accounts 下发 authRejected / checkinUnavailable，/api/credits 走同一条自愈链路。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const { fetchGrowthStreak, fetchGrowthTodayActive } = require('../growth-active.js');
const { fetchDailyProgress } = require('../growth-daily.js');

const UNAUTHORIZED_HTML = '<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>';

function unauthorizedResponse() {
  return new Response(UNAUTHORIZED_HTML, { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

test('成长活跃与连登接口：401 HTML 归类为登录身份过期', async () => {
  const streak = await fetchGrowthStreak('token', { fetchImpl: async () => unauthorizedResponse() })
    .then(() => null, (error) => error);
  assert.ok(streak, '401 必须抛错');
  assert.equal(streak.expired, true, '必须带 expired 标记，供 daemon 触发续期');
  assert.equal(streak.message, '登录身份过期');
  assert.notEqual(streak.message, '成长活跃接口返回了无法解析的数据', '不能把 401 说成数据坏');

  const active = await fetchGrowthTodayActive('token', { fetchImpl: async () => unauthorizedResponse() })
    .then(() => null, (error) => error);
  assert.ok(active, '401 必须抛错');
  assert.equal(active.expired, true);
  assert.equal(active.message, '登录身份过期');
});

test('成长中心接口：401 直接归类，不再继续尝试候选路径', async () => {
  const urls = [];
  const error = await fetchDailyProgress('token', {
    apiHost: 'https://www.workbuddy.cn',
    fetchImpl: async (url) => { urls.push(String(url)); return unauthorizedResponse(); },
  }).then(() => null, (thrown) => thrown);
  assert.ok(error, '401 必须抛错');
  assert.equal(error.expired, true);
  assert.equal(error.message, '登录身份过期');
  assert.ok(urls.includes('https://www.workbuddy.cn/v2/activity/growth/tasks'), '至少请求过成长任务首个候选路径');
  assert.equal(urls.includes('https://www.workbuddy.cn/activity/growth/tasks'), false,
    '身份失效与路径无关，不能换下一个候选路径重复请求');
});

function sliceDaemon(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = daemonSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return daemonSource.slice(start, end);
}

const RETRY_SOURCE = sliceDaemon('const TOKEN_REJECTED_TTL_MS = 10 * 60 * 1000;', 'const growthStreakCache = createGrowthStreakCache(');

function retrySandbox(refreshResult) {
  const sandbox = {
    Date, Map, String, Promise, Error,
    wdCompatAuthToken: (auth) => String((auth && auth.accessToken) || ''),
    refreshAccountBackupToken: async () => refreshResult,
    // 401 自愈成功后要撤销刷新接口留下的持久「已拒绝」结论。
    loadTokenRefreshState: () => ({ accounts: {} }),
    saveTokenRefreshState: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(RETRY_SOURCE, sandbox);
  return sandbox;
}

function expiredError() {
  const error = new Error('登录身份过期');
  error.expired = true;
  return error;
}

test('401 自愈：续期成功后用新 token 重试一次并清除过期标记', async () => {
  const box = retrySandbox({ root: { auth: { accessToken: 'fresh-token' } } });
  const seen = [];
  const value = await box.withAccountAuthRetry('u1', 'dead-token', async (token) => {
    seen.push(token);
    if (token === 'dead-token') throw expiredError();
    return { ok: true };
  });
  assert.deepEqual(seen, ['dead-token', 'fresh-token'], '必须只重试一次且换成新 token');
  assert.deepEqual(value, { ok: true });
  assert.equal(box.isTokenRejected('u1'), false, '续期成功后不能留下过期标记');
});

test('401 自愈：续期失败保留需要重新登录标记，非 401 错误不重试', async () => {
  const box = retrySandbox({ error: 'refresh-rejected' });
  let calls = 0;
  const error = await box.withAccountAuthRetry('u2', 'dead-token', async () => {
    calls += 1;
    throw expiredError();
  }).then(() => null, (thrown) => thrown);
  assert.ok(error && error.expired);
  assert.equal(calls, 1, '续期失败时不能反复打官方接口');
  assert.equal(box.isTokenRejected('u2'), true, '续期失败要标记成需要重新登录');

  const other = retrySandbox({ root: { auth: { accessToken: 'fresh-token' } } });
  const plain = new Error('成长活跃接口返回了无法解析的数据');
  let retried = 0;
  const thrown = await other.withAccountAuthRetry('u3', 'token', async () => {
    retried += 1;
    throw plain;
  }).then(() => null, (e) => e);
  assert.equal(thrown, plain, '非 expired 错误原样抛出');
  assert.equal(retried, 1, '非 401 不触发续期重试');
  assert.equal(other.isTokenRejected('u3'), false);
});

test('账号卡片状态：authRejected 与 checkinUnavailable 必须由 daemon 下发', () => {
  assert.match(daemonSource, /authRejected,\s*\n\s*checkinUnavailable: authRejected \|\| a\.tokenUsable === false \|\| a\.credentialVerified === false/,
    '/api/accounts 要让面板知道该账号已被服务端拒绝或凭据不可读');
  assert.match(daemonSource, /const r = await withAccountAuthRetry\(uid, tk, \(current\) => fetchCredits\(current, j\.account\)\)/,
    '/api/credits 查积分必须走 401 自愈');
  assert.match(daemonSource, /r = await withAccountAuthRetry\(uid, tk, async \(current\) => \{/,
    '签到必须走 401 自愈');
  assert.match(daemonSource, /activityStreak: growthStreakCache\.peek\(a\.uid\) \|\|[\s\S]{0,180}\{ status: 'unavailable' \}/,
    '凭据不可读或被拒时连登要下发 unavailable，不能停在读取中');
});
