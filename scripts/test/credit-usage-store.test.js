'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCreditUsageStore } = require('../credit-usage-store.js');
const { classifyCheckinResult } = require('../checkin-result.js');
const { checkinDisplayValue } = require('../lib.js');

function temporaryStore(t, profileId = 'workbuddy-cn') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-checkin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId }) };
}

function checkedResult({ httpOk = true, code = 0, message = 'ok' } = {}) {
  return classifyCheckinResult({ httpOk, code, message });
}

async function persistOutcome(store, outcome, { uid = 'account-a', date = '2026-12-08', checkedAt = 1796700000000 } = {}) {
  const result = checkedResult(outcome);
  if (!result.ok) return result;
  await store.saveDailyCheckin({
    uid, date, checkedAt, code: result.code, message: result.message,
    result: { ok: result.ok, code: result.code, message: result.message, httpOk: outcome.httpOk !== false },
  });
  return result;
}

test('限流记录：后到的空 reset_at 不覆盖解封时间，observed_at 只前进', async t => {
  const { store } = temporaryStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const base = {
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    source: 'ide-log', reasonCode: 6004,
  };
  await store.saveModelRateLimit({ ...base, resetAt: now + 3600 * 1000, observedAt: now - 60 * 1000 });
  // qua.end 行先出现、stream loop 行后补 reset_at；反过来时不能把已知解封时间抹掉。
  await store.saveModelRateLimit({ ...base, resetAt: null, observedAt: now });
  let limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].resetAt, now + 3600 * 1000, '空 reset_at 不得覆盖已有非空值');
  assert.equal(limits['account-a'][0].observedAt, now, 'observed_at 取较大值');

  // 迟到的旧日志不能把观察时间改早，也不能覆盖解封时间。
  await store.saveModelRateLimit({ ...base, resetAt: null, observedAt: now - 10 * 60 * 1000 });
  limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].observedAt, now);
  assert.equal(limits['account-a'][0].resetAt, now + 3600 * 1000);

  // 新的非空 reset_at 仍应更新。
  await store.saveModelRateLimit({ ...base, resetAt: now + 7200 * 1000, observedAt: now + 1 });
  limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].resetAt, now + 7200 * 1000);

  // 乱序迟到的旧事件即使带非空 reset_at，也不能把解封时间改早。
  await store.saveModelRateLimit({ ...base, resetAt: now + 1800 * 1000, observedAt: now - 5 * 60 * 1000 });
  limits = await store.listModelRateLimits(['account-a'], now);
  assert.equal(limits['account-a'][0].resetAt, now + 7200 * 1000, '旧事件的 reset_at 不得覆盖较新值');
  assert.equal(limits['account-a'][0].observedAt, now + 1, 'observed_at 仍只前进');
});

test('限流记录：生效中的 6004 额度耗尽不让后到的 6000 覆盖，反过来 6004 可升级 6000', async t => {
  const { store } = temporaryStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const base = {
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    source: 'ide-log',
  };
  await store.saveModelRateLimit({ ...base, reasonCode: 6004, resetAt: now + 3600 * 1000, observedAt: now });
  await store.saveModelRateLimit({ ...base, reasonCode: 6000, resetAt: now + 7200 * 1000, observedAt: now + 1000 });
  let limits = await store.listModelRateLimits(['account-a'], now + 2000);
  assert.equal(limits['account-a'][0].reasonCode, 6004, '生效中的 6004 不能被 6000 降级');
  assert.equal(limits['account-a'][0].resetAt, now + 3600 * 1000, '降级时也不能改写 6004 的解封时间');
  assert.equal(limits['account-a'][0].source, 'ide-log');
  assert.equal(limits['account-a'][0].observedAt, now + 1000, 'observed_at 只前进');

  // 6004 过期后允许 6000 接管。
  await store.saveModelRateLimit({ ...base, reasonCode: 6000, resetAt: now + 10800 * 1000, observedAt: now + 4000 * 1000 });
  limits = await store.listModelRateLimits(['account-a'], now + 4001 * 1000);
  assert.equal(limits['account-a'][0].reasonCode, 6000, '过期的 6004 可被 6000 替换');
  assert.equal(limits['account-a'][0].resetAt, now + 10800 * 1000);
});

test('限流记录：6004 可以升级覆盖已有 6000', async t => {
  const { store } = temporaryStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const base = {
    uid: 'account-b', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    source: 'ide-log',
  };
  await store.saveModelRateLimit({ ...base, reasonCode: 6000, resetAt: now + 1800 * 1000, observedAt: now });
  await store.saveModelRateLimit({ ...base, reasonCode: 6004, resetAt: now + 3600 * 1000, observedAt: now + 500 });
  const limits = await store.listModelRateLimits(['account-b'], now + 1000);
  assert.equal(limits['account-b'][0].reasonCode, 6004);
  assert.equal(limits['account-b'][0].resetAt, now + 3600 * 1000);
});

test('限流记录：官方成功用量晚于观察时间后自动失效', async t => {
  const { store } = temporaryStore(t);
  const at = Date.UTC(2026, 11, 10, 7, 13, 34);
  const later = at + 20 * 60 * 1000;
  await store.saveModelRateLimit({
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    resetAt: at + 20 * 3600 * 1000, observedAt: at, source: 'renderer-error', reasonCode: 6004,
  });
  // 限流之前就有过成功请求：不能据此解除，否则真实的限流会被自己抹掉。
  await store.saveSuccessfulSync({
    uid: 'account-a',
    records: [{ requestId: 'req-before', requestTime: at - 60 * 1000, usageDate: '2026-12-10', credit: 1, model: 'deepseek-v4.1-flash' }],
    anchorRequestId: 'req-before', syncedAt: at,
  });
  let limits = await store.listModelRateLimits(['account-a'], at + 60 * 1000);
  assert.equal((limits['account-a'] || []).length, 1, '早于观察时间的成功请求不算解除');

  // 别的账号在限流之后跑通同一个模型，不能解除本账号的记录。
  await store.saveSuccessfulSync({
    uid: 'account-b',
    records: [{ requestId: 'req-other', requestTime: later, usageDate: '2026-12-10', credit: 3, model: 'deepseek-v4.1-flash' }],
    anchorRequestId: 'req-other', syncedAt: later,
  });
  limits = await store.listModelRateLimits(['account-a'], later + 60 * 1000);
  assert.equal((limits['account-a'] || []).length, 1, '跨账号的成功用量不得解除本账号限流');

  // 本账号在观察时间之后真的成功用到了这个模型 说明这条 429 已不成立。
  await store.saveSuccessfulSync({
    uid: 'account-a',
    records: [{ requestId: 'req-after', requestTime: later, usageDate: '2026-12-10', credit: 2, model: 'deepseek-v4.1-flash' }],
    anchorRequestId: 'req-after', syncedAt: later,
  });
  limits = await store.listModelRateLimits(['account-a'], later + 60 * 1000);
  assert.deepEqual(limits['account-a'] || [], [], '成功用量晚于观察时间即解除');
});

test('限流记录：成功回执只解除不晚于回执时间的记录', async t => {
  const { store } = temporaryStore(t);
  const at = Date.UTC(2026, 11, 10, 7, 13, 34);
  const limit = {
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash',
    resetAt: at + 3600 * 1000, observedAt: at, source: 'renderer-error', reasonCode: 6004,
  };
  await store.saveModelRateLimit(limit);
  // 回执早于限流观察时间：不能把之后才出现的 429 一起抹掉。
  assert.equal(await store.clearModelRateLimit({ uid: 'account-a', modelId: 'deepseek-v4.1-flash', clearedAt: at - 1 }), 0);
  let limits = await store.listModelRateLimits(['account-a'], at + 1000);
  assert.equal((limits['account-a'] || []).length, 1);

  assert.equal(await store.clearModelRateLimit({ uid: 'account-a', modelId: 'deepseek-v4.1-flash', clearedAt: at + 1000 }), 1);
  limits = await store.listModelRateLimits(['account-a'], at + 1000);
  assert.deepEqual(limits['account-a'] || [], []);
});

test('官方成功与已签到响应落库后可读，字段与响应一致', async t => {
  const { store } = temporaryStore(t);
  await persistOutcome(store, { code: 10001, message: '今日已签到' });
  const record = await store.getDailyCheckin('account-a', '2026-12-08');
  assert.equal(record.ok, true);
  assert.equal(record.already, true);
  assert.equal(record.code, 10001);
  assert.equal(record.message, '今日已签到');
  assert.equal(record.verified, true);
  assert.deepEqual(await store.listDailyCheckins(['account-a'], '2026-12-08'), { 'account-a': record });
});

test('HTTP 失败、业务失败、无效活动和空 200 均不写成功记录', async t => {
  const { root, store } = temporaryStore(t);
  for (const outcome of [
    { httpOk: false, code: 0, message: 'ok' },
    { code: 500, message: 'ok' },
    { code: 10001, message: '活动已结束，已签到' },
    { code: null, message: '' },
    { code: null, message: 'ok' },
  ]) {
    const result = await persistOutcome(store, outcome);
    assert.equal(result.ok, false);
  }
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-08'), null);
  assert.deepEqual(await store.listDailyCheckins(['account-a'], '2026-12-08'), {});
  assert.equal(fs.existsSync(path.join(root, 'usage.db')), true, '初始化后允许空数据库，但不得有签到行');
});

test('存储层拒绝绕过成功判定的写入，包括伪造 verified 字段', async t => {
  const { store } = temporaryStore(t);
  await assert.rejects(store.saveDailyCheckin({
    uid: 'account-a', date: '2026-12-08', checkedAt: 1000, code: 500, message: 'ok', verified: true,
  }), /签到响应未确认成功/);
  await assert.rejects(store.saveDailyCheckin({
    uid: 'account-a', date: '2026-12-08', checkedAt: 1000, code: 0, message: 'ok', httpOk: false,
  }), /签到响应未确认成功/);
  await assert.rejects(store.saveDailyCheckin({
    uid: 'account-a', date: '2026-12-08', checkedAt: 1000, code: 0, message: 'ok', httpOk: true, result: {},
  }), /签到请求结果无效/);
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-08'), null);
});

test('跨天只读取当日记录，日期校验拒绝不存在的日历日', async t => {
  const { store } = temporaryStore(t);
  await persistOutcome(store, { code: 0 }, { date: '2026-12-08', checkedAt: 1000 });
  await persistOutcome(store, { code: 10001, message: '已签到' }, { date: '2026-12-09', checkedAt: 2000 });
  assert.equal((await store.getDailyCheckin('account-a', '2026-12-08')).code, 0);
  assert.equal((await store.getDailyCheckin('account-a', '2026-12-09')).already, true);
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-10'), null);
  assert.deepEqual(await store.listDailyCheckins(['account-a'], '2026-12-10'), {});
  await assert.rejects(store.getDailyCheckin('account-a', '2026-02-30'), /用量日期无效/);
});

test('账号与 profile 双重隔离，缓存别名查询不制造跨账号假阳性', async t => {
  const first = temporaryStore(t, 'workbuddy-cn');
  const second = temporaryStore(t, 'workbuddy-ai');
  await persistOutcome(first.store, { code: 0 }, { uid: 'account-a' });
  await persistOutcome(second.store, { code: 0 }, { uid: 'account-b' });
  assert.ok(await first.store.getDailyCheckin('account-a', '2026-12-08'));
  assert.ok(await second.store.getDailyCheckin('account-b', '2026-12-08'));
  assert.equal(await first.store.getDailyCheckin('account-b', '2026-12-08'), null);
  assert.equal(await second.store.getDailyCheckin('account-a', '2026-12-08'), null);
  assert.deepEqual(await first.store.listDailyCheckins(['account-a', 'account-b'], '2026-12-08'), {
    'account-a': await first.store.getDailyCheckin('account-a', '2026-12-08'),
  });
});

test('重启 SQLite 存储后记录仍在，跨天不再算作当天已签到', async t => {
  const { root, store } = temporaryStore(t);
  await persistOutcome(store, { code: 10001, message: '今日已领取' });
  const reopened = createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId: 'workbuddy-cn' });
  const record = await reopened.getDailyCheckin('account-a', '2026-12-08');
  assert.equal(record.ok, true);
  assert.equal(record.already, true);

  // 直接调用生产侧的展示判定，而不是在测试里把三元逻辑重写一遍。
  const today = checkinDisplayValue(record, '2026-12-08');
  assert.equal(today.ok, true);
  assert.equal(today.already, true);
  // 跨天：同一条记录不能继续显示「今天已领取」，按日期查询也必须落空。
  assert.equal(checkinDisplayValue(record, '2026-12-09'), null);
  assert.equal(await reopened.getDailyCheckin('account-a', '2026-12-09'), null);
  // 未成功、已停用的记录同样不进入展示值。
  assert.equal(checkinDisplayValue(Object.assign({}, record, { ok: false }), '2026-12-08'), null);
  assert.equal(checkinDisplayValue(Object.assign({}, record, { inactive: true }), '2026-12-08'), null);
});

test('按模型聚合单日消耗：只算当天与当前账号，空模型名不计入', async t => {
  const { store } = temporaryStore(t);
  const at = (day, hour) => new Date(2026, 11, day, hour, 0, 0).getTime();
  const range = { from: '2026-12-12', to: '2026-12-13', syncedAt: at(13, 20) };
  await store.saveHistoryUsage({ uid: 'account-a', ...range, records: [
    { requestId: 'r1', requestTime: at(13, 9), usageDate: '2026-12-13', credit: 10.25, model: 'hy4-flash-free' },
    { requestId: 'r2', requestTime: at(13, 10), usageDate: '2026-12-13', credit: 2.25, model: 'hy4-flash-free' },
    { requestId: 'r3', requestTime: at(13, 11), usageDate: '2026-12-13', credit: 7, model: 'deepseek-v4.1-flash' },
    { requestId: 'r4', requestTime: at(13, 12), usageDate: '2026-12-13', credit: 5, model: '' },
    { requestId: 'r5', requestTime: at(12, 12), usageDate: '2026-12-12', credit: 9, model: 'hy4-flash-free' },
  ] });
  await store.saveHistoryUsage({ uid: 'account-b', ...range, records: [
    { requestId: 'r6', requestTime: at(13, 13), usageDate: '2026-12-13', credit: 3, model: 'hy4-flash-free' },
  ] });

  const usage = await store.listModelUsage('account-a', '2026-12-13');
  assert.deepEqual(usage['hy4-flash-free'], { used: 12.5, count: 2 }, '同一模型的当天记录要合并');
  assert.deepEqual(usage['deepseek-v4.1-flash'], { used: 7, count: 1 });
  assert.equal(usage[''], undefined, '没有模型名的记录无法按模型展示');
  assert.equal(Object.keys(usage).length, 2, '别的日期与别的账号不能算进来');
  assert.deepEqual(await store.listModelUsage('account-a', '2026-12-14'), {});
});

test('额度估算按模型保存：同一轮只抬高不调低，新一轮整体替换', async t => {
  const { store } = temporaryStore(t);
  const base = { uid: 'account-a', modelId: 'deepseek-v4.1-flash', windowStart: 1000, windowEnd: 2000, updatedAt: 2000 };

  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 120.5, resetAt: 3000 });
  let estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 120.5);
  assert.equal(estimates['deepseek-v4.1-flash'].resetAt, 3000);

  // 账单同步落后：同一轮的窗口只会补出更多消耗，不能把估值改小。
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 118, resetAt: 3000 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 120.5, '同一轮不能改小');

  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 140, resetAt: 3200 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 140, '同一轮补齐后取更大的值');

  // 旧窗口（重算历史记录）不能覆盖新一轮。
  await store.saveModelQuotaEstimate({ ...base, windowStart: 10, windowEnd: 900, quotaCredit: 999, resetAt: 900 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 140, '旧窗口不覆盖新窗口');
  assert.equal(estimates['deepseek-v4.1-flash'].resetAt, 3200);

  // 新的一轮限额：整体替换。
  await store.saveModelQuotaEstimate({ ...base, windowStart: 5000, windowEnd: 6000, quotaCredit: 260, resetAt: 7000 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 260);
  assert.equal(estimates['deepseek-v4.1-flash'].windowEnd, 6000);
  assert.equal(estimates['deepseek-v4.1-flash'].resetAt, 7000);
});

test('额度估算同时存积分与 token 额度，同一轮只抬高、新一轮整体替换', async t => {
  const { store } = temporaryStore(t);
  const base = { uid: 'account-a', modelId: 'deepseek-v4.1-flash', windowStart: 1000, windowEnd: 2000, updatedAt: 2000, resetAt: 3000 };
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 120, quotaTokens: 500000 });
  let estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 120);
  assert.equal(estimates['deepseek-v4.1-flash'].quotaTokens, 500000, 'token 额度一起落库');

  // 同一轮账单同步落后：积分与 token 都只能补涨，不能反过来把估值调小。
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 118, quotaTokens: 480000 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 120, '积分额度同轮不改小');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaTokens, 500000, 'token 额度同轮不改小');

  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 130, quotaTokens: 620000 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 130);
  assert.equal(estimates['deepseek-v4.1-flash'].quotaTokens, 620000);

  // 新的一轮限额：积分与 token 一起整体替换，允许比上一轮低。
  await store.saveModelQuotaEstimate({ ...base, windowStart: 5000, windowEnd: 6000, quotaCredit: 90, quotaTokens: 300000, resetAt: 7000 });
  estimates = await store.listModelQuotaEstimates('account-a');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaCredit, 90, '新窗口整体替换积分额度');
  assert.equal(estimates['deepseek-v4.1-flash'].quotaTokens, 300000, '新窗口整体替换 token 额度');
  assert.equal(estimates['deepseek-v4.1-flash'].windowEnd, 6000);
  const all = await store.listAllModelQuotaEstimates();
  assert.equal(all['account-a']['deepseek-v4.1-flash'].quotaTokens, 300000, '共享读取同样带 token 额度');

  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: 5, quotaTokens: -1 }), /估算 token 额度无效/);
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: 5, quotaTokens: Infinity }), /估算 token 额度无效/);
  // 缺省 token 字段按 0 处理，旧调用方不必改签名。
  await store.saveModelQuotaEstimate({ uid: 'account-b', modelId: 'm', windowStart: 1000, windowEnd: 2000, quotaCredit: 12 });
  assert.equal((await store.listModelQuotaEstimates('account-b'))['m'].quotaTokens, 0);
});

test('旧库缺少 quota_tokens 列时自动补列，旧行按 0 读出后可继续写入', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-checkin-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'usage.db');
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE model_quota_estimates (
    profile_id TEXT NOT NULL, uid TEXT NOT NULL, model_id TEXT NOT NULL,
    quota_credit REAL NOT NULL, window_start INTEGER NOT NULL, window_end INTEGER NOT NULL,
    reset_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (profile_id, uid, model_id)
  )`);
  legacy.exec(`INSERT INTO model_quota_estimates
    (profile_id, uid, model_id, quota_credit, window_start, window_end, reset_at, updated_at)
    VALUES ('workbuddy-cn', 'account-a', 'deepseek-v4.1-flash', 100, 1000, 2000, 3000, 2000)`);
  legacy.close();

  const store = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
  const before = await store.listModelQuotaEstimates('account-a');
  assert.equal(before['deepseek-v4.1-flash'].quotaCredit, 100, '旧行仍可读');
  assert.equal(before['deepseek-v4.1-flash'].quotaTokens, 0, '旧行没有 token 额度按 0 处理');
  await store.saveModelQuotaEstimate({
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', quotaCredit: 120, quotaTokens: 80000,
    windowStart: 1000, windowEnd: 2000, resetAt: 3000, updatedAt: 2500,
  });
  const after = await store.listModelQuotaEstimates('account-a');
  assert.equal(after['deepseek-v4.1-flash'].quotaTokens, 80000, '补列后可以写入 token 额度');
});

test('模型额度周期锚点只允许前移，每账号每模型互不通用', async t => {
  const { store } = temporaryStore(t);
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: 5000 });
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: 2000 });
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: 9000 });
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm2', anchorAt: 5000 });
  await store.saveModelQuotaCycle({ uid: 'account-b', modelId: 'm1', anchorAt: 7000 });
  assert.deepEqual(await store.listModelQuotaCycles('account-a'), {
    m1: { anchorAt: 2000 },
    m2: { anchorAt: 5000 },
  }, '锚点只允许前移，后发现的较晚消耗不能把周期起点往后挪');
  assert.deepEqual(await store.listModelQuotaCycles('account-b'), { m1: { anchorAt: 7000 } }, '各账号锚点独立');
  assert.deepEqual(await store.listModelQuotaCycles('account-c'), {});
  await assert.rejects(() => store.saveModelQuotaCycle({ uid: 'account-a', modelId: '', anchorAt: 1 }), /model id/);
  await assert.rejects(() => store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: -5 }), /周期锚点无效/);
});

test('周期锚点取样只返回窗口内有积分消耗的账单时间，按时间升序', async t => {
  const { store } = temporaryStore(t);
  const at = (hour) => new Date(2026, 11, 13, hour, 0, 0).getTime();
  const records = [
    { requestId: 's1', requestTime: at(14), usageDate: '2026-12-13', credit: 12, model: 'deepseek-v4.1-flash' },
    { requestId: 's2', requestTime: at(9), usageDate: '2026-12-13', credit: 3.5, model: 'deepseek-v4.1-flash' },
    { requestId: 's3', requestTime: at(10), usageDate: '2026-12-13', credit: 0, model: 'deepseek-v4.1-flash' },
    { requestId: 's4', requestTime: at(11), usageDate: '2026-12-13', credit: 8, model: '' },
    { requestId: 's5', requestTime: at(20), usageDate: '2026-12-13', credit: 6, model: 'hy4flash-free' },
  ];
  await store.saveHistoryUsage({ uid: 'account-a', records, from: '2026-12-13', to: '2026-12-13', syncedAt: at(22) });
  const samples = await store.listModelCreditSamples('account-a', at(8), at(18));
  assert.deepEqual(samples, [
    { model: 'deepseek-v4.1-flash', requestTime: at(9) },
    { model: 'deepseek-v4.1-flash', requestTime: at(14) },
  ], '左闭右开、过滤零积分与空模型，并按时间升序');
  assert.deepEqual(await store.listModelCreditSamples('account-b', at(8), at(18)), [], '不串账号');
  await assert.rejects(() => store.listModelCreditSamples('account-a', at(18), at(8)), /用量时间范围无效/);
});

test('额度估算的非法输入直接拒绝，别的账号看不到', async t => {
  const { store } = temporaryStore(t);
  const base = { uid: 'account-a', modelId: 'm', windowStart: 1000, windowEnd: 2000, quotaCredit: 12 };
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: 0 }), /估算额度无效/);
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: -1 }), /估算额度无效/);
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, windowEnd: 1000 }), /估算时间范围无效/);
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, modelId: '' }), /model id/);

  await store.saveModelQuotaEstimate(base);
  assert.deepEqual(await store.listModelQuotaEstimates('account-b'), {}, '不能跨账号复用估值');
});

test('免费模型额度估算：积分 0 但有 token 额度时照常写入并可读回', async t => {
  const { store } = temporaryStore(t);
  const base = { uid: 'account-a', modelId: 'hy4flash-free', windowStart: 1000, windowEnd: 2000, resetAt: 3000, updatedAt: 2000 };
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 0, quotaTokens: 500000, tokensMetric: 2 });
  let row = (await store.listModelQuotaEstimates('account-a'))['hy4flash-free'];
  assert.equal(row.quotaCredit, 0, '积分估值为 0 的免费模型也要落一行并可读回');
  assert.equal(row.quotaTokens, 500000, 'token 额度正常反推保存');
  assert.equal(row.tokensMetric, 2);
  const all = await store.listAllModelQuotaEstimates();
  assert.equal(all['account-a']['hy4flash-free'].quotaCredit, 0, '共享读取同样包含免费模型');
  assert.equal(all['account-a']['hy4flash-free'].quotaTokens, 500000);

  // 同一轮内账单迟到修订把积分抬高时，同窗只涨不跌仍生效。
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 12.5, quotaTokens: 500000, tokensMetric: 2 });
  row = (await store.listModelQuotaEstimates('account-a'))['hy4flash-free'];
  assert.equal(row.quotaCredit, 12.5);
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: 0, quotaTokens: 0 }), /估算额度无效/);
});

test('限流记录：迟到的旧 6004 不能覆盖较新 6000 的 reason_code 与 source', async t => {
  const { store } = temporaryStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const base = { uid: 'account-a', modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash' };
  await store.saveModelRateLimit({ ...base, source: 'newer-6000', reasonCode: 6000, resetAt: now + 3600 * 1000, observedAt: now });
  await store.saveModelRateLimit({ ...base, source: 'late-6004', reasonCode: 6004, resetAt: now + 7200 * 1000, observedAt: now - 5000 });
  const limits = await store.listModelRateLimits(['account-a'], now + 1000);
  assert.equal(limits['account-a'][0].reasonCode, 6000, '迟到的 6004 不得把较新的 6000 改回去');
  assert.equal(limits['account-a'][0].source, 'newer-6000', '迟到的旧记录也不得改写来源');
  assert.equal(limits['account-a'][0].resetAt, now + 3600 * 1000);
  assert.equal(limits['account-a'][0].observedAt, now);
});

test('归属转移：并发登记同一会话仍保持段连续且只有一个开口段', async t => {
  const { store } = temporaryStore(t);
  const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  await store.saveOwnerPeriods([{ sessionId: 'session-1', uid: 'account-a', fromAt: 0, toAt: null }]);
  await Promise.all([
    store.recordOwnershipTransfer({ rows: [{ id: 'session-1', uid: 'account-a' }], targetUid: 'account-b', at: T0 }),
    store.recordOwnershipTransfer({ rows: [{ id: 'session-1', uid: 'account-a' }], targetUid: 'account-c', at: T0 + 1000 }),
  ]);
  const periods = (await store.listOwnerPeriods(['session-1'])).get('session-1');
  assert.deepEqual(periods.map((item) => [item.uid, item.fromAt, item.toAt]), [
    ['account-a', 0, T0],
    ['account-b', T0, T0 + 1000],
    ['account-c', T0 + 1000, null],
  ], '并发转移不能留下重叠段或两个开口段');
});

test('跨账号共享读取全部账号的额度估算，单账号估值仍各自独立', async t => {
  const { store } = temporaryStore(t);
  const base = { modelId: 'deepseek-v4.1-flash', windowStart: 1000, windowEnd: 2000, resetAt: 3000, updatedAt: 2000 };
  await store.saveModelQuotaEstimate({ ...base, uid: 'account-a', quotaCredit: 120 });
  await store.saveModelQuotaEstimate({ ...base, uid: 'account-b', quotaCredit: 180 });

  const all = await store.listAllModelQuotaEstimates();
  assert.deepEqual(Object.keys(all).sort(), ['account-a', 'account-b'], '只返回有估值的账号');
  assert.equal(all['account-a']['deepseek-v4.1-flash'].quotaCredit, 120);
  assert.equal(all['account-b']['deepseek-v4.1-flash'].quotaCredit, 180);
  assert.deepEqual(await store.listModelQuotaEstimates('account-c'), {}, '按账号读取仍然各自独立');
});

test('任意时间窗的模型消耗：左闭右开，跨窗口不重复计数', async t => {
  const { store } = temporaryStore(t);
  const at = (hour) => new Date(2026, 11, 13, hour, 0, 0).getTime();
  const records = [9, 12, 15, 18].map((hour, index) => ({
    requestId: 'w' + index,
    requestTime: at(hour),
    usageDate: '2026-12-13',
    credit: 10,
    model: 'deepseek-v4.1-flash',
  }));
  records.push({ requestId: 'x0', requestTime: at(10), usageDate: '2026-12-13', credit: 4, model: 'step-5' });
  await store.saveHistoryUsage({ uid: 'account-a', records, from: '2026-12-13', to: '2026-12-13', syncedAt: at(20) });

  const morning = await store.listModelCreditTotals('account-a', at(8), at(12));
  assert.equal(morning['deepseek-v4.1-flash'].used, 10, '严格小于右边界，12 点记录不计入');
  assert.equal(morning['step-5'].used, 4);

  const full = await store.listModelCreditTotals('account-a', at(8), at(19));
  assert.equal(full['deepseek-v4.1-flash'].used, 40);
  assert.equal(full['deepseek-v4.1-flash'].count, 4);

  assert.deepEqual(await store.listModelCreditTotals('account-a', at(20), at(23)), {});
  await assert.rejects(() => store.listModelCreditTotals('account-a', 10, 5), /用量时间范围无效/);
});

test('token 额度口径升级：旧口径高值可被新口径覆盖，新口径同窗仍只涨不跌', async t => {
  const { store } = temporaryStore(t);
  const base = { uid: 'account-a', modelId: 'deepseek-v4.1-flash', windowStart: 1000, windowEnd: 2000, updatedAt: 2000, resetAt: 3000 };
  // 旧口径把缓存命中的输入一起累加，额度虚高几十倍。
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 166, quotaTokens: 198964691 });
  let row = (await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'];
  assert.equal(row.quotaTokens, 198964691);
  assert.equal(row.tokensMetric, 0, '旧行按口径 0 读出，触发重算');

  // 新口径重算：数值会显著变小，但口径版本更高，允许覆盖同窗口。
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 407, quotaTokens: 9120000, tokensMetric: 2 });
  row = (await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'];
  assert.equal(row.quotaTokens, 9120000, '新口径覆盖同窗旧值');
  assert.equal(row.tokensMetric, 2);
  assert.equal(row.quotaCredit, 407, '积分额度仍按同窗只涨不跌');

  // 同为新口径同窗口：再写更小的值不能把额度拉低。
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 300, quotaTokens: 8000000, tokensMetric: 2 });
  row = (await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'];
  assert.equal(row.quotaTokens, 9120000, '同口径同窗只涨不跌');
  assert.equal(row.quotaCredit, 407);

  // 迟到的旧窗口（旧口径）不能污染当前窗口的口径版本与额度。
  await store.saveModelQuotaEstimate({ ...base, windowStart: 100, windowEnd: 900, quotaCredit: 999, quotaTokens: 999999999 });
  row = (await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'];
  assert.equal(row.tokensMetric, 2, '旧窗口迟到不改口径版本');
  assert.equal(row.quotaTokens, 9120000, '旧窗口迟到不改 token 额度');

  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: 10, tokensMetric: -1 }), /估算 token 口径无效/);
  await assert.rejects(() => store.saveModelQuotaEstimate({ ...base, quotaCredit: 10, tokensMetric: 1.5 }), /估算 token 口径无效/);
});

test('账单同步写入：同 requestId 的官方修订覆盖旧积分，首次写入自动建库', async t => {
  const { store } = temporaryStore(t);
  const records = [
    { requestId: 'req-r1', requestTime: 1797300000000, usageDate: '2026-12-15', credit: 11.17, model: 'deepseek-v4.1-flash' },
    { requestId: 'req-r2', requestTime: 1797300100000, usageDate: '2026-12-15', credit: 5.37, model: 'deepseek-v4.1-flash' },
  ];
  // refreshAccountBilling 直接调 saveCreditRecords，不经过 saveSuccessfulSync。
  await store.saveCreditRecords('account-a', records);
  let totals = await store.listModelCreditTotals('account-a', 1797299999000, 1797300200000);
  assert.equal(totals['deepseek-v4.1-flash'].used, 16.54, '首次写入可用');

  // 官方结算后按同一 requestId 大幅调高：同步应覆盖旧值，而不是只涨不跌卡在旧数。
  await store.saveCreditRecords('account-a', [
    { requestId: 'req-r1', requestTime: 1797300000000, usageDate: '2026-12-15', credit: 19.74, model: 'deepseek-v4.1-flash' },
  ]);
  totals = await store.listModelCreditTotals('account-a', 1797299999000, 1797300200000);
  assert.equal(totals['deepseek-v4.1-flash'].used, 25.11, '同 requestId 的修订值覆盖');
  assert.equal(totals['deepseek-v4.1-flash'].count, 2, '不重复计数');
});
