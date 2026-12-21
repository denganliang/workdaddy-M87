'use strict';

// 模型额度代查：模型目录给出免费额度行与每个模型的积分倍率，进度接口只给免费行的
// 已用百分比。守护进程把两处数据拼成面板唯一认的额度表，锁定四件事：
//   1. 免费额度行只取有 freeId 的条目，缺字段不猜；
//   2. 百分比是「已用」，要换算成「剩余」；reset_at 是秒，要换算成毫秒；
//   3. shared_models 共享同一份额度，匹配时大小写不敏感；
//   4. 倍率只取 xN 里的数字，账单与目录的模型名按字母数字归一后对齐。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function quotaModule() {
  const start = daemonSource.indexOf('/* ================= 模型额度与计费进度');
  const end = daemonSource.indexOf('async function listDailyUsage');
  assert.ok(start > 0, '守护进程必须保留模型额度代码段');
  assert.ok(end > start, '模型额度代码段必须在每日用量之前');
  const sandbox = {
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' },
    log: () => {},
    fetch: () => { throw new Error('测试不允许联网'); },
    AbortSignal: { timeout: () => null },
    JSON, Math, Number, String, Date, Array, Object, Map, Promise,
    fs, path,
    currentAccount: () => null,
    accountBackupFile: () => '',
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatAuthToken: () => '',
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return sandbox;
}

const helpers = quotaModule();

// 执行真实的额度汇总与借用逻辑：只替换读目录、读进度、扫 token 与账单存储这些外部边界，
// 共享估值汇总、别名校验、账单重算与落库判断都走 daemon.js 源码本身。
function resolverSandbox(options = {}) {
  const now = Number(options.now) || Date.now();
  const uid = options.uid || 'A';
  const calls = {
    listAll: 0,
    creditTotals: [],
    tokenWindows: [],
    saved: [],
    refreshed: [],
    cyclesSaved: [],
  };
  const catalog = options.catalog || { lines: [], models: [] };
  const creditTotals = options.creditTotals || (() => ({}));
  const windowTokenTotals = options.windowTokenTotals || (() => ({}));
  const start = daemonSource.indexOf('/* ================= 模型额度与计费进度');
  const end = daemonSource.indexOf('async function listDailyUsage');
  const sandbox = {
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' },
    log: () => {},
    fetch: () => { throw new Error('测试不允许联网'); },
    AbortSignal: { timeout: () => null },
    JSON, Math, Number, String, Date, Array, Object, Map, Promise, Set, Error,
    fs: { readFileSync: () => JSON.stringify({ auth: { accessToken: 'token-' + uid } }) },
    path,
    currentAccount: () => ({ uid }),
    accountBackupFile: () => 'account-auth.json',
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatAuthToken: (auth) => (auth && auth.accessToken) || '',
    todayStr: () => '2026-12-16',
    listDailyUsage: async () => ({}),
    accountCreditCache: { get: () => ({}) },
    syncCurrentCreditUsage: async () => {},
    CREDIT_USAGE_STORE: {
      listModelRateLimits: async () => ({ [uid]: options.rateLimits || [] }),
      listModelUsage: async () => ({}),
      listModelQuotaEstimates: async () => options.ownEstimates || {},
      listAllModelQuotaEstimates: async () => {
        calls.listAll += 1;
        return options.allEstimates || {};
      },
      listModelQuotaCycles: async () => ({}),
      listModelCreditTotals: async (ownerUid, from, to) => {
        calls.creditTotals.push({ ownerUid, start: from, end: to });
        return creditTotals(ownerUid, { start: from, end: to }) || {};
      },
      saveModelQuotaEstimate: async (row) => { calls.saved.push(row); },
      saveModelQuotaCycle: async (row) => { calls.cyclesSaved.push(row); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  sandbox.loadModelQuotaCatalog = async () => catalog;
  sandbox.loadModelQuotaProgress = async () => options.progress || [];
  sandbox.modelQuotaDayTokenTotals = async () => new Map();
  sandbox.modelQuotaWindowTokenTotals = async (ownerUid, window) => {
    calls.tokenWindows.push({ uid: ownerUid, window });
    return windowTokenTotals(ownerUid, window) || {};
  };
  sandbox.modelQuotaCycleAnchor = async () => options.anchor || (now - 2 * 60 * 60 * 1000);
  sandbox.refreshAccountBilling = async (ownerUid, opts) => {
    calls.refreshed.push({ ownerUid, opts });
    return true;
  };
  return { sandbox, calls, now };
}

test('免费额度行只保留有 freeId 的条目', () => {
  const lines = helpers.normalizeModelQuotaLines({
    productFeaturesConfig: {
      ModelRateLimitCap: {
        lines: [
          { freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash', allowPaidSwitch: true },
          { freeId: '', paidId: 'broken', displayName: '坏数据' },
          { paidId: 'no-free-id' },
          null,
        ],
      },
    },
  });
  assert.equal(lines.length, 1, '缺 freeId 的行没有额度可查');
  assert.deepEqual({ ...lines[0] }, { freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash' });
});

test('没有免费额度配置时返回空列表，不按模型倍率猜', () => {
  assert.equal(helpers.normalizeModelQuotaLines(null).length, 0);
  assert.equal(helpers.normalizeModelQuotaLines({}).length, 0);
  assert.equal(helpers.normalizeModelQuotaLines({ productFeaturesConfig: {} }).length, 0);
  assert.equal(helpers.normalizeModelQuotaLines({ productFeaturesConfig: { ModelRateLimitCap: { lines: [] } } }).length, 0);
});

test('已用百分比换算成剩余百分比，重置秒换算成毫秒', () => {
  const normal = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 0, reset_at: 1797215549 });
  assert.equal(normal.remainPercent, 100);
  assert.equal(normal.resetAt, 1797215549000, 'reset_at 是秒');
  assert.equal(normal.status, 'normal');
  assert.equal(normal.models.join(','), 'hy4flash-free');

  const low = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 81, reset_at: 0 });
  assert.equal(low.remainPercent, 19);
  assert.equal(low.status, 'low');
  assert.equal(low.resetAt, 0, '没有重置时间就不给倒计时');

  const exhausted = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 100, reset_at: 10 });
  assert.equal(exhausted.remainPercent, 0);
  assert.equal(exhausted.status, 'exhausted');
  assert.equal(exhausted.models.join(','), 'hy4flash-free');
});

test('非法进度记录直接丢弃', () => {
  assert.equal(helpers.normalizeModelQuotaRecord(null), null);
  assert.equal(helpers.normalizeModelQuotaRecord({}), null);
  assert.equal(helpers.normalizeModelQuotaRecord({ percent: 10 }), null, '没有模型名无法归属');
  assert.equal(helpers.normalizeModelQuotaRecord({ model: 'x', percent: 'abc' }), null);
  assert.equal(helpers.normalizeModelQuotaRecord({ model: 'x', percent: -1 }), null);
});

test('共享额度按 shared_models 归属，大小写不敏感', () => {
  const record = helpers.normalizeModelQuotaRecord({
    model: 'hy4flash-free',
    percent: 40,
    reset_at: 0,
    shared_models: ['Hy4-Flash-Free-Alt', ''],
  });
  assert.equal(record.models.join(','), 'hy4flash-free,Hy4-Flash-Free-Alt');
  const picked = helpers.pickModelQuotaRecord([record], 'HY4-FLASH-FREE-ALT');
  assert.equal(picked, record);
  assert.equal(helpers.pickModelQuotaRecord([record], 'hy4flash'), null, '付费行没有独立额度记录');
  assert.equal(helpers.pickModelQuotaRecord([record], ''), null);
});

test('接口路由与面板回落都接在唯一来源上', () => {
  assert.match(daemonSource, /p === '\/api\/model-quota'/, '守护进程必须有额度接口');
  assert.match(daemonSource, /resolveModelQuotaForCurrentAccount\(\)/, '接口要走同一份代查实现');
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8');
  assert.match(injectSource, /api\('\/api\/model-quota'\)/, '面板要调用额度接口');
  assert.match(injectSource, /try \{ usageModelQuotaRefresh\(\); \} catch \(_\) \{\}/, '模型页每次重绘都走同一条节流取数');
});

test('模型倍率只取 xN 里的数字，缺字段不给默认值', () => {
  assert.equal(helpers.modelQuotaCreditRate('x0.69 credits'), 0.69);
  assert.equal(helpers.modelQuotaCreditRate('x1.62'), 1.62);
  assert.equal(helpers.modelQuotaCreditRate('x0.00'), 0);
  assert.equal(helpers.modelQuotaCreditRate(''), null);
  assert.equal(helpers.modelQuotaCreditRate(undefined), null);
  assert.equal(helpers.modelQuotaCreditRate('免费'), null, '没有倍率文案就不猜 1.0');
  assert.equal(helpers.modelQuotaCreditRate('x'), null);
});

test('模型目录列出全部模型，缺 id 的条目丢弃', () => {
  const models = helpers.normalizeModelQuotaModels({
    models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits' },
      { id: 'step-5', name: 'Step-5', credits: 'x0.33', aliases: ['step-5-preview', ''] },
      { id: '', name: '缺 id' },
      { name: '没有 id 字段' },
      null,
    ],
  });
  assert.equal(models.length, 3);
  assert.deepEqual(
    [models[0].id, models[0].name, models[0].creditRate, models[0].aliases.length].join('|'),
    'hy4flash-free|Hy4 flash|0|0'
  );
  assert.equal(models[1].creditRate, 0.11);
  assert.equal(models[2].aliases.join(','), 'step-5-preview', '别名参与账单对齐，空别名丢弃');
  assert.equal(helpers.normalizeModelQuotaModels(null).length, 0);
  assert.equal(helpers.normalizeModelQuotaModels({ models: 'oops' }).length, 0);
});

test('模型目录带出官方说明与有效活动文案，链接与过期活动都清掉', () => {
  const now = Date.parse('2026-12-15T12:00:00+08:00');
  const payload = {
    models: [
      {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek-V4.1-Flash',
        credits: 'x0.11 credits',
        descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
        descriptionEn: 'DeepSeek flagship model, supporting 1M context window, native multimodal model',
      },
      {
        id: 'hy4flash-free',
        name: 'Hy4 flash',
        aliases: ['hy4free'],
        credits: 'x0.00',
        tags: ['craft', 'badge:限时免费:#FF0000', 'badge:限时免费:#FF0000', 'badge:'],
        descriptionZh: '<b>轻量</b>日常模型',
      },
      { id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69', tags: ['craft', 'badge:夜间折扣:#1E90FF'] },
    ],
    modelPromotions: [
      {
        id: 'deepseek-offpeak',
        enabled: true,
        modelIds: ['deepseek-v4.1-flash'],
        schedule: { validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2026-12-31T23:59:59+08:00' },
        hover: {
          textZh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折去使用',
          textEn: 'Peak hours are full price; off-peak is 50% off',
          action: { labelZh: '去使用', type: 'selectModel' },
        },
      },
      {
        id: 'expired',
        enabled: true,
        modelIds: ['deepseek-v4.1-flash'],
        schedule: { validFrom: '2026-11-16T00:00:00+08:00', validUntil: '2026-12-01T00:00:00+08:00' },
        hover: { textZh: '过期活动不该再出现' },
      },
      {
        id: 'disabled',
        enabled: false,
        modelIds: ['glm-5.3'],
        hover: { textZh: '停用活动' },
      },
      {
        id: 'alias-anchor',
        enabled: true,
        modelIds: ['hy4free'],
        hover: { textZh: '<a href="https://example.com">去使用</a>限时免费' },
      },
    ],
  };
  const models = helpers.normalizeModelQuotaModels(payload, now);
  const deepseek = models.find((m) => m.id === 'deepseek-v4.1-flash');
  assert.equal(deepseek.descriptionZh, '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态');
  assert.equal(deepseek.descriptionEn, 'DeepSeek flagship model, supporting 1M context window, native multimodal model');
  assert.equal(deepseek.promotions.length, 1, '过期活动不能混进来');
  assert.equal(deepseek.promotions[0].zh, '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折', '尾部链接文案去使用要去掉');
  assert.equal(deepseek.promotions[0].en, 'Peak hours are full price; off-peak is 50% off');

  const hy4 = models.find((m) => m.id === 'hy4flash-free');
  assert.equal(hy4.descriptionZh, '轻量日常模型', 'HTML 标签不进展示文案');
  assert.equal(hy4.promotions.length, 1, '活动按别名也能归到模型');
  assert.equal(hy4.promotions[0].zh, '限时免费', '整段链接连同去使用文字一起去掉');
  assert.deepEqual(JSON.parse(JSON.stringify(hy4.badges)), [{ label: '限时免费', color: '#FF0000' }],
    '官方 tags 里的 badge 标签与颜色透传，重复与坏标签丢弃');

  const glm = models.find((m) => m.id === 'glm-5.3');
  assert.equal(glm.promotions.length, 0, '停用活动不展示');
  assert.equal(glm.descriptionZh, '');
  assert.deepEqual(JSON.parse(JSON.stringify(glm.badges)), [{ label: '夜间折扣', color: '#1E90FF' }],
    '夜间折扣 badge 同样保留');
  assert.equal(helpers.modelInfoCleanText(null), '');
  assert.equal(helpers.modelInfoCleanText('https://example.com 查看 去使用'), '查看');
});

test('账单与目录的模型名按字母数字归一对齐', () => {
  assert.equal(helpers.modelQuotaMatchKey('hy4-flash-free'), helpers.modelQuotaMatchKey('hy4flash-free'));
  assert.equal(helpers.modelQuotaMatchKey('DeepSeek-V4.1-Flash'), helpers.modelQuotaMatchKey('deepseek-v4.1-flash'));
  assert.equal(helpers.modelQuotaMatchKey('hy4'), 'hy4', '名字不同的模型不能被强行对齐');
  assert.notEqual(helpers.modelQuotaMatchKey('hy4'), helpers.modelQuotaMatchKey('hy4std'));
  assert.equal(helpers.modelQuotaMatchKey(null), '');
  assert.equal(helpers.modelQuotaMatchKey(''), '');
});

test('反推窗口贴近本轮限额，解封时刻倒推一天，时间缺失不猜', () => {
  const at = 1797200000000;
  const day = 24 * 60 * 60 * 1000;
  const withoutReset = helpers.modelQuotaEstimateWindow(at, 0);
  assert.equal(withoutReset.end, at, '没有解封时间就截至报错时刻');
  assert.equal(withoutReset.end - withoutReset.start, day, '一天的使用量才是这次额度');

  const resetAt = at + 5 * 60 * 60 * 1000;
  const withReset = helpers.modelQuotaEstimateWindow(at, resetAt);
  assert.equal(withReset.start, resetAt - day, '窗口起点按解封时刻倒推');
  assert.equal(withReset.end, at, '账单只统计到报错时刻，不查未来');
  assert.equal(helpers.modelQuotaEstimateWindow(0, 0), null);
  assert.equal(helpers.modelQuotaEstimateWindow(null, 0), null);
  assert.equal(helpers.modelQuotaEstimateWindow('abc', 0), null);
});

test('额度按解封时刻起每 24 小时一轮，未解封时不再算剩余', () => {
  const day = 24 * 60 * 60 * 1000;
  const anchor = 10 * day;
  const waiting = helpers.modelQuotaEstimatePeriod(anchor, anchor - 1000);
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.end, anchor, '未解封时倒计时指向解封时刻');

  const fresh = helpers.modelQuotaEstimatePeriod(anchor, anchor + 1000);
  assert.equal(fresh.waiting, false);
  assert.equal(fresh.start, anchor);
  assert.equal(fresh.end, anchor + day);

  const later = helpers.modelQuotaEstimatePeriod(anchor, anchor + 2 * day + 5000);
  assert.equal(later.start, anchor + 2 * day, '跨天后锚点跟着日期推进');
  assert.equal(later.end, anchor + 3 * day);

  assert.equal(helpers.modelQuotaEstimatePeriod(0, anchor), null, '没有解封时间不给周期');
  assert.equal(helpers.modelQuotaEstimatePeriod(anchor, 0), null);
});

test('剩余百分比按估值折算，超额封底为零，非法输入不显示', () => {
  assert.equal(helpers.modelQuotaEstimatePercent(1000, 250), 75);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, 0), 100);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, 999.6), 0, '剩余不足 1% 向下取整为 0');
  assert.equal(helpers.modelQuotaEstimatePercent(1000, 1200), 0, '超出估值按用完');
  assert.equal(helpers.modelQuotaEstimatePercent(1000, -5), 100, '负数消耗不能抬高剩余');
  assert.equal(helpers.modelQuotaEstimatePercent(0, 1), null);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, NaN), null);
});

test('账单按别名记账时算到同一个模型头上', () => {
  const models = [
    { id: 'hy4flash-free', aliases: ['hy4flash-dev'] },
    { id: 'hy4std', aliases: ['hy4free'] },
  ];
  assert.equal(helpers.modelQuotaKeysFor(models, 'hy4-flash-free').join(','), 'hy4flashfree,hy4flashdev');
  assert.equal(helpers.modelQuotaKeysFor(models, 'hy4flash-dev').join(','), 'hy4flashfree,hy4flashdev');
  assert.equal(helpers.modelQuotaKeysFor(models, 'hy4').join(','), 'hy4', '对不上的名字不做联想');
  assert.equal(helpers.modelQuotaKeysFor(models, '').length, 0);
});

test('只有 6004 用量限制参与反推，6000 请求受限不算额度', async () => {
  const now = Date.now();
  const catalog = {
    lines: [],
    models: helpers.normalizeModelQuotaModels({
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }],
    }),
  };

  const blocked = resolverSandbox({
    now,
    uid: 'A',
    catalog,
    rateLimits: [{ modelId: 'glm-5.3', reasonCode: 6000, observedAt: now - 1000, resetAt: now + 3600000 }],
    creditTotals: () => ({ 'glm-5.3': { used: 100 } }),
  });
  const blockedResult = await blocked.sandbox.resolveModelQuotaForCurrentAccount();
  const blockedModel = blockedResult.models.find((m) => m.id === 'glm-5.3');
  assert.equal(blocked.calls.saved.length, 0, '6000 请求受限不能反推额度');
  assert.equal(blockedModel.limitReason, 6000);
  assert.equal(blockedModel.estimateQuota, null);
  assert.equal(blockedModel.estimateShared, false);

  const exhaust = resolverSandbox({
    now,
    uid: 'A',
    catalog,
    rateLimits: [{ modelId: 'glm-5.3', reasonCode: 6004, observedAt: now - 1000, resetAt: now + 60000 }],
    creditTotals: () => ({ 'glm-5.3': { used: 112.5 } }),
    windowTokenTotals: () => ({ 'glm-5.3': { used: 88000 } }),
  });
  const exhaustResult = await exhaust.sandbox.resolveModelQuotaForCurrentAccount();
  const exhaustModel = exhaustResult.models.find((m) => m.id === 'glm-5.3');
  assert.equal(exhaust.calls.saved.length, 1, '6004 撞限额要当场反推并落库');
  assert.equal(exhaust.calls.saved[0].uid, 'A');
  assert.equal(exhaust.calls.saved[0].quotaCredit, 112.5);
  assert.equal(exhaust.calls.saved[0].quotaTokens, 88000, 'token 额度随积分一起落库');
  assert.equal(exhaust.calls.saved[0].tokensMetric, 2);
  assert.equal(exhaustModel.estimateQuota, 112.5);
  assert.equal(exhaustModel.estimateQuotaTokens, 88000);
  assert.equal(exhaustModel.estimateShared, false);
  assert.equal(exhaust.calls.tokenWindows.length, 1, '同一轮反推窗口只扫一次 token');
  assert.equal(exhaust.calls.tokenWindows[0].uid, 'A');
  assert.ok(exhaust.calls.tokenWindows[0].window.start < exhaust.calls.tokenWindows[0].window.end, 'token 与积分共用反推窗口');

  // 事件入口（超出额度代码段）仍要在 6004 时当场调用反推
  assert.match(daemonSource, /reasonCode === MODEL_QUOTA_EXHAUST_REASON[\s\S]{0,600}saveModelQuotaEstimateForLimit/,
    '上报 6004 要当场反推，不能等切过去查额度');
});

test('跨账号共享走真实汇总：按模型归一键，取 windowEnd 最新一份，积分与 token 一起共享', async () => {
  const now = Date.now();
  const catalog = {
    lines: [],
    models: helpers.normalizeModelQuotaModels({
      models: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits', aliases: ['DeepSeek-V4.1-Flash-Alt'] },
        { id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' },
      ],
    }),
  };
  const allEstimates = {
    B: {
      'deepseek-v4.1-flash': { quotaCredit: 100, quotaTokens: 5000, tokensMetric: 2, windowStart: now - 400000, windowEnd: now - 30000, resetAt: 0 },
      'glm-5.3': { quotaCredit: 300, quotaTokens: 12000, tokensMetric: 2, windowStart: now - 300000, windowEnd: now - 5000, resetAt: 0 },
    },
    C: {
      // 别的账号存的是目录别名写法，模型归一键后仍应归到同一个模型
      'deepseek-v4.1-flash-alt': { quotaCredit: 200, quotaTokens: 9000, tokensMetric: 2, windowStart: now - 200000, windowEnd: now - 1000, resetAt: 0 },
      'glm-5.3': { quotaCredit: 999, quotaTokens: 99999, tokensMetric: 2, windowStart: now - 500000, windowEnd: now - 60000, resetAt: 0 },
    },
  };
  const { sandbox, calls } = resolverSandbox({
    now,
    uid: 'A',
    catalog,
    allEstimates,
    creditTotals: (ownerUid) => (ownerUid === 'C'
      ? { 'deepseek-v4.1-flash': { used: 50 } }
      : { 'glm-5.3': { used: 80 } }),
  });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  assert.equal(result.error, '');
  const deepseek = result.models.find((m) => m.id === 'deepseek-v4.1-flash');
  const glm = result.models.find((m) => m.id === 'glm-5.3');
  assert.equal(deepseek.estimateShared, true, '没有自身估值时借用其他账号估值');
  assert.equal(deepseek.estimateQuota, 200, 'C 的 windowEnd 最新，覆盖 B 的旧值，别名写法同样归键');
  assert.equal(deepseek.estimateQuotaTokens, 9000, '积分与 token 取自同一条最新估值');
  assert.equal(glm.estimateShared, true);
  assert.equal(glm.estimateQuota, 300, '同一模型按 windowEnd 取最新，不按账号遍历顺序取');
  assert.equal(glm.estimateQuotaTokens, 12000);
  assert.equal(calls.listAll, 1, '多个模型共享同一次全量估值读取');
  assert.ok(calls.creditTotals.some((call) => call.ownerUid === 'C'
    && call.start === now - 200000 && call.end === now - 1000), '借用 C 的估值就按 C 的窗口读 C 的账单');
  assert.ok(calls.creditTotals.some((call) => call.ownerUid === 'B'
    && call.start === now - 300000 && call.end === now - 5000), '借用 B 的估值就按 B 的窗口读 B 的账单');
  assert.ok(calls.refreshed.some((call) => call.ownerUid === 'C'), '借用前刷新估值所属账号的账单');
  assert.ok(calls.refreshed.some((call) => call.ownerUid === 'B'));
});

test('账号自身估值始终优先于跨账号共享估值', async () => {
  const now = Date.now();
  const catalog = {
    lines: [],
    models: helpers.normalizeModelQuotaModels({
      models: [{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }],
    }),
  };
  const { sandbox, calls } = resolverSandbox({
    now,
    uid: 'A',
    catalog,
    ownEstimates: {
      'glm-5.3': { quotaCredit: 150, quotaTokens: 7000, tokensMetric: 2, windowStart: now - 100000, windowEnd: now - 5000, resetAt: now + 3600000 },
    },
    allEstimates: {
      C: { 'glm-5.3': { quotaCredit: 900, quotaTokens: 99000, tokensMetric: 2, windowStart: now - 50000, windowEnd: now - 1000, resetAt: 0 } },
    },
  });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  const glm = result.models.find((m) => m.id === 'glm-5.3');
  assert.equal(glm.estimateShared, false, '有自己的估值就不借用别人的');
  assert.equal(glm.estimateQuota, 150);
  assert.equal(glm.estimateQuotaTokens, 7000);
  assert.equal(calls.listAll, 0, '自身估值齐全时不读取其他账号估值');
});

test('撞限额当场反推落库，只取本账号账单里该模型的消耗', async () => {
  assert.equal(typeof helpers.saveModelQuotaEstimateForLimit, 'function', '反推必须抽成可复用函数');

  const saved = [];
  helpers.CREDIT_USAGE_STORE = {
    listModelCreditTotals: async (uid, from, to) => {
      assert.equal(uid, 'owner', '反推只读撞限额账号自己的账单');
      assert.ok(to > from);
      return {
        'deepseek-v4.1-flash': { used: 112.17, count: 15 },
        'other-model': { used: 999, count: 3 },
      };
    },
    saveModelQuotaEstimate: async (row) => { saved.push(row); },
  };
  const observedAt = 1797238126708;
  const resetAt = 1797307253000;
  const estimate = await helpers.saveModelQuotaEstimateForLimit({
    uid: 'owner', modelId: 'deepseek-v4.1-flash', observedAt, resetAt,
    tokenTotalsFor: async (window) => {
      assert.ok(window.start < window.end, 'token 与积分共用同一个反推窗口');
      return {
        'deepseek-v4.1-flash': { used: 88000, count: 15 },
        'other-model': { used: 999999, count: 3 },
      };
    },
  });
  assert.equal(estimate.quotaCredit, 112.17, '别的模型消耗不能算进来');
  assert.equal(estimate.quotaTokens, 88000, 'token 额度与积分额度同一窗口一起反推，别的模型不算');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].uid, 'owner');
  assert.equal(saved[0].quotaCredit, 112.17);
  assert.equal(saved[0].quotaTokens, 88000, 'token 额度一并落库');

  const skipped = await helpers.saveModelQuotaEstimateForLimit({
    uid: 'owner', modelId: 'deepseek-v4.1-flash', observedAt, resetAt,
    stored: new Map([['deepseekv41flash', { windowEnd: observedAt + 1 }]]),
  });
  assert.equal(skipped, null, '已有更新一轮估值时不要重复落库');
  delete helpers.CREDIT_USAGE_STORE;
});

test('免费模型账单 credit=0 也落估值行：积分记 0、token 照常反推', async () => {
  // CodeDaddy 的 IDE 客户端对免费模型不记积分账单，credit 恒为 0。撞 6004 仍要落一行，
  // 悬浮浮层才能显示「剩余约 0 积分 + token 估算」，不能再因 quota<=0 把整行吞掉。
  const saved = [];
  helpers.CREDIT_USAGE_STORE = {
    listModelCreditTotals: async () => ({
      'hy4-flash-free': { used: 0, count: 5 },
    }),
    saveModelQuotaEstimate: async (row) => { saved.push(row); },
  };
  const estimate = await helpers.saveModelQuotaEstimateForLimit({
    uid: 'owner', modelId: 'hy4flash-free', observedAt: 1797407343515, resetAt: 1797468755000,
    tokenTotalsFor: async () => ({
      'hy4-flash-free': { used: 3900000, count: 60 },
    }),
  });
  assert.ok(estimate, 'credit=0 也必须返回估值，不能 null');
  assert.equal(estimate.quotaCredit, 0, '积分账单记 0 就如实记 0');
  assert.equal(estimate.quotaTokens, 3900000, 'token 额度照常按同窗口反推');
  assert.equal(saved.length, 1, '免费模型也要落库');
  assert.equal(saved[0].quotaCredit, 0);
  assert.equal(saved[0].quotaTokens, 3900000);
  delete helpers.CREDIT_USAGE_STORE;
});

test('借用账号账单总额大于已存估值时按最新账单重算并回写落库', async () => {
  const now = Date.now();
  const start = now - 20 * 3600000;
  const end = now - 3600000;
  const allEstimates = {
    B: {
      'glm-5.3': {
        quotaCredit: 166.72, quotaTokens: 9000000, tokensMetric: 2,
        windowStart: start, windowEnd: end, resetAt: end + 3600000,
      },
    },
  };
  const { sandbox, calls } = resolverSandbox({
    now,
    uid: 'A',
    catalog: {
      lines: [],
      models: helpers.normalizeModelQuotaModels({ models: [{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }] }),
    },
    allEstimates,
    creditTotals: (ownerUid, window) => (ownerUid === 'B' && window.start === start && window.end === end
      ? { 'glm-5.3': { used: 407.69, count: 14 } }
      : {}),
  });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  const glm = result.models.find((m) => m.id === 'glm-5.3');
  assert.equal(glm.estimateShared, true, '没有自身估值时借用 B 的估值');
  assert.equal(glm.estimateQuota, 407.69, '按借用账号最新窗口账单抬高额度');
  assert.equal(glm.estimateQuotaTokens, 9000000, 'token 额度沿用原估值');
  assert.ok(calls.refreshed.some((call) => call.ownerUid === 'B'), '重算前刷新出借账号账单');
  const write = calls.saved.find((row) => row.uid === 'B' && row.modelId === 'glm-5.3');
  assert.ok(write, '重算后的额度必须回写出借账号估值');
  assert.equal(write.quotaCredit, 407.69);
  assert.equal(write.windowStart, start);
  assert.equal(write.windowEnd, end);
  assert.equal(write.quotaTokens, 9000000);
  assert.equal(write.tokensMetric, 2, '回写保留原 token 口径');
  assert.equal(calls.saved.length, 1, '只回写一次');
});

test('旧估值 quotaTokens=0 且 tokensMetric=1 时按原窗口回填 token 并落库', async () => {
  const now = Date.now();
  const start = now - 26 * 3600000;
  const end = now - 2 * 3600000;
  const { sandbox, calls } = resolverSandbox({
    now,
    uid: 'A',
    catalog: {
      lines: [],
      models: helpers.normalizeModelQuotaModels({ models: [{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }] }),
    },
    ownEstimates: {
      'glm-5.3': {
        quotaCredit: 500, quotaTokens: 0, tokensMetric: 1,
        windowStart: start, windowEnd: end, resetAt: now - 2 * 3600000,
      },
    },
    creditTotals: () => ({ 'glm-5.3': { used: 100, count: 4 } }),
    windowTokenTotals: (uid, window) => (window.start === start && window.end === end
      ? { 'glm-5.3': { used: 420000, count: 30 } }
      : {}),
  });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  const glm = result.models.find((m) => m.id === 'glm-5.3');
  assert.equal(glm.estimateQuotaTokens, 420000, '旧估值按原反推窗口回填 token 额度');
  assert.equal(glm.estimateQuota, 500, '积分额度不变');
  assert.equal(glm.estimatePercent, 80, '积分剩余仍按周期账单计算');
  assert.equal(calls.tokenWindows.length, 1, '同一窗口只扫描一次 token');
  assert.equal(calls.tokenWindows[0].uid, 'A');
  assert.equal(calls.tokenWindows[0].window.start, start);
  assert.equal(calls.tokenWindows[0].window.end, end);
  const write = calls.saved.find((row) => row.uid === 'A' && row.modelId === 'glm-5.3');
  assert.ok(write, 'token 回填结果必须回写同一行');
  assert.equal(write.quotaTokens, 420000);
  assert.equal(write.tokensMetric, 2, '回写升级为可计费 token 口径');
  assert.equal(write.quotaCredit, 500);
});

test('反推估值积分与 token 都为 0 时视为无效，不落库也不返回', async () => {
  const saved = [];
  const originalLog = helpers.log;
  helpers.log = () => {};
  helpers.CREDIT_USAGE_STORE = {
    listModelCreditTotals: async () => ({ 'hy4flash-free': { used: 0, count: 5 } }),
    saveModelQuotaEstimate: async (row) => { saved.push(row); },
  };
  try {
    const estimate = await helpers.saveModelQuotaEstimateForLimit({
      uid: 'owner', modelId: 'hy4flash-free', observedAt: 1797407343515, resetAt: 1797468755000,
      tokenTotalsFor: async () => ({}),
    });
    assert.equal(estimate, null, '0/0 估值不能当有效估值下发');
    assert.equal(saved.length, 0, '0/0 估值不尝试落库');
  } finally {
    helpers.log = originalLog;
    delete helpers.CREDIT_USAGE_STORE;
  }
});

test('额度估值落库失败时返回 null 并记录存储错误', async () => {
  const logs = [];
  const originalLog = helpers.log;
  helpers.log = (line) => logs.push(String(line));
  helpers.CREDIT_USAGE_STORE = {
    listModelCreditTotals: async () => ({ 'glm-5.3': { used: 100, count: 2 } }),
    saveModelQuotaEstimate: async () => { throw new Error('disk full'); },
  };
  try {
    const estimate = await helpers.saveModelQuotaEstimateForLimit({
      uid: 'owner', modelId: 'glm-5.3', observedAt: 1797238126708, resetAt: 1797307253000,
      tokenTotalsFor: async () => ({ 'glm-5.3': { used: 88000, count: 2 } }),
    });
    assert.equal(estimate, null, '未持久化的估值不能当有效结果返回');
    assert.equal(logs.length, 1, '不能静默吞掉存储错误');
    assert.match(logs[0], /保存额度估值失败/);
    assert.match(logs[0], /disk full/);
  } finally {
    helpers.log = originalLog;
    delete helpers.CREDIT_USAGE_STORE;
  }
});

test('免费模型积分额度为 0 时按 token 额度与周期内 token 消耗折算估算百分比', async () => {
  const now = Date.now();
  const resetAt = now - 3600000;
  const { sandbox, calls } = resolverSandbox({
    now,
    uid: 'A',
    catalog: {
      lines: [],
      models: helpers.normalizeModelQuotaModels({ models: [{ id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' }] }),
    },
    ownEstimates: {
      'hy4flash-free': {
        quotaCredit: 0, quotaTokens: 400000, tokensMetric: 2,
        windowStart: now - 86400000, windowEnd: resetAt, resetAt,
      },
    },
    creditTotals: () => ({}),
    windowTokenTotals: (uid, window) => ({ 'hy4-flash-free': { used: 100000, count: 10 } }),
  });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateQuota, 0, '免费模型积分额度如实为 0');
  assert.equal(free.estimateQuotaTokens, 400000);
  assert.equal(free.estimateUsedTokens, 100000, '下发周期内已用 token 供展示');
  assert.equal(free.estimatePercent, 75, '积分算不出百分比时按 token 剩余 75% 折算');
  assert.equal(free.estimateResetAt, resetAt + 86400000);
  assert.equal(calls.tokenWindows.length, 1, '按本账号当前周期窗口扫描 token');
  assert.equal(calls.tokenWindows[0].uid, 'A');
});

test('共享额度不再按套餐名隔离：任意账号估值无需套餐匹配即可借用', async () => {
  assert.doesNotMatch(daemonSource, /fetchModelQuotaPlanName|modelQuotaPlanCache|modelQuotaAccountToken/,
    '删除套餐名缓存与账号凭据读取');
  assert.doesNotMatch(daemonSource, /otherPlan !== planName/, '不再因套餐不同跳过账号');
  const now = Date.now();
  const { sandbox, calls } = resolverSandbox({
    now,
    uid: 'A',
    catalog: {
      lines: [],
      models: helpers.normalizeModelQuotaModels({ models: [{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }] }),
    },
    allEstimates: {
      B: {
        'glm-5.3': {
          quotaCredit: 300, quotaTokens: 12000, tokensMetric: 2,
          windowStart: now - 300000, windowEnd: now - 5000, resetAt: 0,
        },
      },
    },
    creditTotals: () => ({ 'glm-5.3': { used: 75, count: 2 } }),
  });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  const glm = result.models.find((m) => m.id === 'glm-5.3');
  assert.equal(glm.estimateShared, true, '没有套餐名信息也能借用其他账号估值');
  assert.equal(glm.estimateQuota, 300);
  assert.equal(glm.estimateQuotaTokens, 12000);
  assert.equal(glm.estimatePercent, 75);
  assert.ok(calls.listAll >= 1, '跨账号估值走全量估值读取');
});
