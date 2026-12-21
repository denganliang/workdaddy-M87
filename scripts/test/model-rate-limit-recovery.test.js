'use strict';

// 模型限流是会「过期」的状态：一次 429 只说明那个瞬间被拒。
// 之后只要有官方成功用量或一次真的跑通的回复，这条记录就不再成立 ——
// 切号时把上个账号的 429 记到新账号、官方提前解封都靠这条回执自愈。
// 另有一类错记没法靠回执救：切号后重新注入会把上个账号留在会话记录里的报错
// 一起带回来，登录态已经是新账号，于是 429 被记到没被限流的人头上。
// 这类只能按「请求发出时间早于最后一次切号」在入口丢弃。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

function readSource(name) {
  return fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
}

test('渲染端：模型跑完一次正常回复后上报成功回执', () => {
  const source = readSource('inject.js');
  assert.match(source, /recordSuccess: acClearModelRateLimit/, '限流观察器必须接上成功回执');
  assert.match(source, /function acClearModelRateLimit\(modelId\)/, '成功回执要有独立的上报函数');
  assert.match(source, /api\('\/api\/model-rate-limit\/clear'/, '成功回执必须走清除接口');
  // 只认本页看到「运行中 → 完成」的那一次；历史消息、恢复出来的旧回复都不能触发。
  assert.match(source, /if \(binding\.messageId !== assistantId\) \{/, '第一次看到的消息只记基线，不回执');
  assert.match(source, /else if \(finished && !binding\.messageFinished\) \{/, '只有状态从运行中变为完成才回执');
  assert.match(source, /extra\.isCancelled !== true && !limitError/, '被取消的回复与真正的限流错误都不算成功回执');
});

test('守护进程：清除接口只解除对应账号与模型，并刷新面板', () => {
  const source = readSource('daemon.js');
  const start = source.indexOf("p === '/api/model-rate-limit/clear'");
  assert.ok(start > 0, '必须提供 /api/model-rate-limit/clear 接口');
  const block = source.slice(start, start + 2000);
  assert.match(block, /clearModelRateLimit\(\{ uid, modelId, clearedAt: Date\.now\(\) \}\)/);
  assert.match(block, /invalid-uid/, 'uid 必须校验');
  assert.match(block, /invalid-model-id/, '模型 ID 必须校验');
  assert.match(block, /account-not-found/, '只接受已备份账号');
  assert.match(block, /notifyAccountsUpdated\(\)/, '解除后要通知面板立即重绘');
});

test('渲染端：上报带请求发出时间，心跳不会把它刷成「现在」', () => {
  const source = readSource('inject.js');
  // 报错自带的时间优先，拿不到时退到消息开始时间 切号判断要的是「请求什么时候发出」。
  assert.match(source, /var startedSource = \[error\.createdAt, error\.createTime, error\.at, error\.timestamp,/,
    '归一化错误时先读错误自带的时间');
  assert.match(source, /startedAt: startedAt,/, '归一化结果要带出请求发出时间');
  assert.match(source, /var requestStartedAt = conversationUsageTimeStart\(assistant\)/,
    '错误没带时间时用助手消息的开始时间兜底');
  assert.match(source, /var limitKey = \[modelId, normalized\.code, normalized\.resetAt \|\| ''\]\.join\('\|'\)/,
    '要按同一份报错绑定时间，换一份报错才重算');
  assert.match(source, /candidateStart < binding\.errorStartedAt/,
    '同一份报错后续读到更早的请求时间要采信，不能被心跳推后');
  assert.match(source, /errorStartedAt: binding\.errorStartedAt \|\| 0,/, '上报体要带 errorStartedAt');
  assert.match(source, /errorStartedAt: errorStartedAt \|\| null,/, 'POST 请求体要带 errorStartedAt');
});

test('守护进程：早于最后一次切号的渲染端限速事件被丢弃', () => {
  const source = readSource('daemon.js');
  const start = source.indexOf("p === '/api/model-rate-limit'");
  const end = source.indexOf("p === '/api/model-rate-limit/clear'");
  assert.ok(start > 0 && end > start, '上报接口与解除接口必须都存在');
  const block = source.slice(start, end);
  assert.match(block, /const errorStartedAt = Number\(body && body\.errorStartedAt\)/);
  assert.match(block, /invalid-error-start-time/, '报错时间必须做范围校验');
  assert.match(block, /if \(accountSwitchWatermark && errorStartedAt < accountSwitchWatermark\) \{/,
    '早于切号水位的报错属于上一个账号，不能记到当前账号');
  assert.match(block, /skipped: 'before-account-switch'/, '丢弃要回执明确原因，不能静默吞掉');
  assert.match(block, /丢弃切号前的渲染端限速事件/, '丢弃时必须留诊断日志');
  // 水位要取切号开始的那一刻：切号过程中的上报仍属于旧账号。
  assert.match(source, /const switchStartedAt = Date\.now\(\);/);
  assert.match(source, /function noteAccountSwitchWatermark\(since\) \{/);
  assert.equal((source.match(/noteAccountSwitchWatermark\(switchStartedAt\)/g) || []).length, 2,
    '两个切号分支都必须按切号开始的时刻记水位');
});

test('存储层：官方成功用量晚于观察时间即可否证限流记录', () => {
  const source = readSource('credit-usage-store.js');
  assert.match(source, /credit_usage_records\.request_time > model_rate_limit_records\.observed_at/,
    '列限流记录时要按官方成功用量清理过期记录');
  assert.match(source, /async function clearModelRateLimit\(\{ uid, modelId, clearedAt \}\)/);
  assert.match(source, /WHERE profile_id = \? AND uid = \? AND model_id = \? AND observed_at <= \?/,
    '成功回执不能解除晚于回执时间的新记录');
});

test('守护进程：上报 6004 即当场反推额度，6000 只记限流', () => {
  const source = readSource('daemon.js');
  const start = source.indexOf("p === '/api/model-rate-limit'");
  const end = source.indexOf("p === '/api/model-rate-limit/clear'");
  assert.ok(start > 0 && end > start, '上报接口与解除接口必须都存在');
  const block = source.slice(start, end);
  assert.match(block, /if \(reasonCode === MODEL_QUOTA_EXHAUST_REASON\) \{/,
    '只有今日用量上限 6004 参与额度反推');
  assert.match(block, /saveModelQuotaEstimateForLimit\(\{ uid, modelId, observedAt, resetAt \}\)/,
    '撞限额当场落库，不依赖切过去打开额度面板');
  assert.match(block, /反推失败不能影响限流记录/, '额度反推失败不能吞掉限流上报');
});

test('守护进程：跨账号去重只压限流记录，不挡本账号自己反推额度', () => {
  const source = readSource('daemon.js');
  const start = source.indexOf("p === '/api/model-rate-limit'");
  const end = source.indexOf("p === '/api/model-rate-limit/clear'");
  const block = source.slice(start, end);
  // 去重结果只用来决定是否落限流记录，不能再早 return 把反推一起跳过。
  assert.match(block, /const duplicateElsewhere = resetAt !== null && await CREDIT_USAGE_STORE\.hasModelRateLimitElsewhere/,
    '去重结果要单独留着判断');
  assert.match(block, /if \(!duplicateElsewhere\) \{\s*await CREDIT_USAGE_STORE\.saveModelRateLimit/,
    '只有非重复的才落限流记录，压住面板重复提示');
  const dedup = block.indexOf('const duplicateElsewhere');
  const save = block.indexOf('saveModelRateLimit', dedup);
  const recompute = block.indexOf('if (reasonCode === MODEL_QUOTA_EXHAUST_REASON)', dedup);
  assert.ok(recompute > save, '反推分支在去重判断之后，且不受 !duplicateElsewhere 包裹');
  assert.match(block, /即使这次被判跨账号重复，也要反推/, '注释锁定反向证据：重复也要反推');
  assert.match(block, /duplicateElsewhere\s*\?\s*\{ ok: true, skipped: 'duplicate-across-accounts' \}/,
    '去重仍回执 skipped，保持自愈契约，不能静默');
});

test('存储层：新的 6004 事件允许下调覆盖旧估值，同窗口仍只升不降', () => {
  const source = readSource('credit-usage-store.js');
  assert.match(source, /WHEN excluded\.window_end > model_quota_estimates\.window_end THEN excluded\.quota_credit/,
    '更大的窗口（新一次限额）整体替换，允许把额度算低');
  assert.match(source, /WHEN excluded\.window_end = model_quota_estimates\.window_end AND excluded\.quota_credit > model_quota_estimates\.quota_credit THEN excluded\.quota_credit/,
    '同一窗口账单迟到只补涨，不被调低');
});
