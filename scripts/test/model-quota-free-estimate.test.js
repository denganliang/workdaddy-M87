'use strict';

// 免费模型也纳入自身额度估算，且三种值优先级固定：官方百分比 > 本账号反推 > 同套餐借用。
// 锁定四件事：
//   1. 免费行有自身估值时，即使官方百分比在，也透传估算绝对值供悬浮条换算 token 与积分；
//   2. 官方进度失效（没有有效 record）时，免费行用自身估值算估算百分比接管展示；
//   3. 本账号没有估值才借用同套餐账号，借用只换额度大小，锚点用本账号自己的；
//   4. 免费行不会因有 line 就被跳过反推，官方在也不会盖掉自身估值的绝对值。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function functionBlock(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start > 0, `缺少 ${marker}`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`花括号不配对: ${marker}`);
}

// 载入真实的辅助函数与 resolve 本体，IO 与全局状态全部用 mock 控制。
function resolver(state) {
  const RealDate = Date;
  const FakeDate = function (...args) { return new RealDate(...args); };
  FakeDate.now = () => state.now;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  const sandbox = {
    isFinite, Number, String, Math, Object, Array, Map, Promise, JSON,
    Date: FakeDate,
    console,
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' },
    log: () => {},
    fs: {
      readFileSync: () => JSON.stringify({}),
    },
    path,
    AbortSignal: { timeout: () => null },
    fetch: () => { throw new Error('测试不允许联网'); },
    fetchUsageSinceAnchor: state.fetchUsage ? async (args) => {
      state.billingCalls = state.billingCalls || [];
      state.billingCalls.push(args);
      return state.fetchUsage(args);
    } : undefined,
    // 账号与凭据
    currentAccount: () => ({ uid: state.uid || 'A' }),
    accountBackupFile: (uid) => `account-${uid}.json`,
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatAuthToken: () => 'token',
    // 模型目录 + 官方进度
    loadModelQuotaCatalog: async () => state.catalog || { lines: [], models: [] },
    loadModelQuotaProgress: async () => state.records || [],
    pickModelQuotaRecord: (records, freeId) => (records || []).find(
      (r) => r && r.models && r.models.indexOf(freeId) !== -1) || null,
    normalizeModelQuotaRecord: (raw) => raw,
    // 限流与账单
    todayStr: () => '2026-12-14',
    listDailyUsage: async () => ({}),
    accountCreditCache: new Map(),
    // 反推落库（面板打开时的补算）
    saveModelQuotaEstimateForLimit: async (args) => {
      state.recomputed = state.recomputed || [];
      state.recomputed.push(args);
      return { quotaCredit: 100, windowEnd: 9999999999999, resetAt: 0 };
    },
    // 套餐与借用
    modelQuotaPlanName: async () => state.planName || 'PRO',
    modelQuotaAccountToken: () => 'token',
    // 存储
    CREDIT_USAGE_STORE: {
      listModelRateLimits: async () => state.limits || {},
      listModelUsage: async () => state.usage || {},
      listModelQuotaEstimates: async (uid) => (state.estimates && state.estimates[uid]) || {},
      listAllModelQuotaEstimates: async () => state.estimates || {},
      listModelCreditTotals: async (uid, from, to) => (from >= to ? {}
        : (state.totalsByUid ? (state.totalsByUid[uid] || {}) : (state.totals || {}))),
      listModelCreditSamples: async (uid, from, to) => (state.creditSamples || [])
        .filter((sample) => sample && sample.requestTime >= from && sample.requestTime < to),
      listModelQuotaCycles: async (uid) => (state.cycles && state.cycles[uid]) || {},
      saveModelQuotaCycle: async ({ uid, modelId, anchorAt }) => {
        state.cycles = state.cycles || {};
        state.cycles[uid] = state.cycles[uid] || {};
        const prev = state.cycles[uid][modelId];
        state.cycles[uid][modelId] = { anchorAt: prev && prev.anchorAt < anchorAt ? prev.anchorAt : anchorAt };
        state.savedCycles = state.savedCycles || [];
        state.savedCycles.push({ uid, modelId, anchorAt });
      },
      saveModelQuotaEstimate: async (row) => {
        state.savedEstimates = state.savedEstimates || [];
        state.savedEstimates.push(row);
      },
      saveCreditRecords: async (uid, records) => {
        state.billingSaved = state.billingSaved || [];
        state.billingSaved.push({ uid, records });
        if (state.billingTotals) {
          state.totalsByUid = state.totalsByUid || {};
          state.totalsByUid[uid] = state.billingTotals;
          return;
        }
        state.totalsByUid = state.totalsByUid || {};
        state.totalsByUid[uid] = state.totalsByUid[uid] || {};
        for (const record of records || []) {
          const prev = state.totalsByUid[uid][record.model] || { used: 0, count: 0 };
          state.totalsByUid[uid][record.model] = { used: prev.used + Number(record.credit), count: prev.count + 1 };
        }
      },
    },
    // 账号当日 token 累加：本组测试只验证额度估值，换算比不在覆盖范围。
    modelQuotaDayTokenTotals: async () => new Map(),
    modelQuotaWindowTokenTotals: async (uid, window) => {
      state.tokenWindows = state.tokenWindows || [];
      state.tokenWindows.push({ uid, window });
      const raw = typeof state.windowTokens === 'function' ? state.windowTokens(uid, window) : state.windowTokens;
      return raw || {};
    },
  };
  vm.createContext(sandbox);

  // 常量与纯函数用真实源码切片，避免复制实现造成测试与生产漂移。
  for (const marker of [
    'const MODEL_QUOTA_LOW_PERCENT =',
    'const MODEL_QUOTA_EXHAUST_REASON =',
    'const MODEL_QUOTA_ESTIMATE_WINDOW_MS =',
    'const MODEL_QUOTA_PERIOD_MS =',
    'const MODEL_QUOTA_TOKEN_METRIC =',
  ]) {
    const lineEnd = daemonSource.indexOf('\n', daemonSource.indexOf(marker));
    vm.runInContext(daemonSource.slice(daemonSource.indexOf(marker), lineEnd + 1), sandbox);
  }
  for (const marker of [
    'function modelQuotaMatchKey(',
    'function modelQuotaEstimateWindow(',
    'function modelQuotaEstimatePeriod(',
    'function modelQuotaEstimatePercent(',
    'function modelQuotaKeysFor(',
    'function modelQuotaSumKeys(',
    'function modelQuotaBillableTokens(',
  ]) {
    vm.runInContext(functionBlock(daemonSource, marker), sandbox);
  }
  for (const marker of [
    'const accountBillingRefreshAt = new Map();',
    'const accountBillingRefreshPending = new Map();',
    'const ACCOUNT_BILLING_REFRESH_MS =',
  ]) {
    const lineEnd = daemonSource.indexOf('\n', daemonSource.indexOf(marker));
    vm.runInContext(daemonSource.slice(daemonSource.indexOf(marker), lineEnd + 1), sandbox);
  }
  // refreshAccountBilling 的参数带对象默认值，花括号计数会在默认参数处提前闭合，按区间切片。
  const refreshStart = daemonSource.indexOf('async function refreshAccountBilling(');
  const refreshEnd = daemonSource.indexOf('async function resolveModelQuotaForCurrentAccount()', refreshStart);
  assert.ok(refreshStart > 0 && refreshEnd > refreshStart, '账单刷新函数必须能定位');
  vm.runInContext(daemonSource.slice(refreshStart, refreshEnd), sandbox);
  // 周期锚点与旧估值 token 回填走真实实现，避免 mock 掩盖漏算已用积分。
  const backfillConst = daemonSource.indexOf('const modelQuotaTokenBackfills = new Map();');
  const backfillFn = daemonSource.indexOf('async function backfillModelQuotaTokens(');
  assert.ok(backfillConst > 0 && backfillFn > backfillConst, '缺少旧估值 token 回填状态');
  vm.runInContext(daemonSource.slice(backfillConst, backfillFn), sandbox);
  for (const marker of [
    'async function modelQuotaCycleAnchor(',
    'async function backfillModelQuotaTokens(',
  ]) {
    vm.runInContext(functionBlock(daemonSource, marker), sandbox);
  }
  // resolve 函数体里有对象字面量与注释，用花括号计数会在注释处提前闭合；
  // 改用从函数声明到下一个顶层函数声明的明确行区间切片。
  const resolveStart = daemonSource.indexOf('async function resolveModelQuotaForCurrentAccount()');
  const resolveEnd = daemonSource.indexOf('async function listDailyUsage(', resolveStart);
  assert.ok(resolveStart > 0 && resolveEnd > resolveStart, 'resolve 函数必须能定位到完整区间');
  vm.runInContext(daemonSource.slice(resolveStart, resolveEnd), sandbox);
  return sandbox;
}

const CATALOG = {
  lines: [{ freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash' }],
  models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', aliases: [] },
    { id: 'hy4std', name: 'Hy4 std', aliases: [] },
  ],
};
const NOW = 1797300000000;

test('免费行有自身估值：透传估算绝对值，官方百分比优先展示', async () => {
  // 官方进度给了有效 record，自身也有估值（撞过 6004 反推出来）。
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [{ models: ['hy4flash-free'], remainPercent: 35, resetAt: NOW + 1000, status: 'normal' }],
    estimates: { A: { hy4flashfree: { quotaCredit: 500, quotaTokens: 400000, windowEnd: NOW, resetAt: NOW - 1000 } } },
    totals: { hy4flashfree: { used: 100, count: 4 } },
  });
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.remainPercent, 35, '官方百分比优先展示，不被估算盖掉');
  assert.equal(free.estimateQuota, 500, '估算总额度仍透传，悬浮条要用它换算积分与 token');
  assert.equal(free.estimateQuotaTokens, 400000, 'token 额度与积分额度一起透传');
  assert.equal(free.estimateShared, false, '自身有估值不算借用');
  // 自身 24 小时周期：从 resetAt 起算一轮，本周期用了 100 / 500，剩余 80%。
  assert.equal(free.estimatePercent, 80, '估算百分比按自身账单算，官方失效时接管');
  assert.equal(free.estimateResetAt, NOW - 1000 + 86400000, '倒计时指向本轮结束');
});

test('官方进度失效：免费行用自身估值接管估算百分比', async () => {
  // 没有有效 record（官方 progress 没给数据），但有自身估值。
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { A: { hy4flashfree: { quotaCredit: 500, windowEnd: NOW, resetAt: NOW - 1000 } } },
    totals: { hy4flashfree: { used: 125, count: 5 } },
  });
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.remainPercent, null, '官方没有有效百分比');
  assert.equal(free.estimateQuota, 500);
  assert.equal(free.estimatePercent, 75, '自身估值接管，剩余 = (500-125)/500');
  assert.equal(free.estimateShared, false);
});

test('本账号没有估值才借用：只换额度大小，锚点用本账号自己的', async () => {
  // A 没有估值、没有官方进度；同套餐 B 有估值。A 有一条自己的 6004 限流记录带 resetAt。
  const ownReset = NOW - 3600000;
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: { A: [{ modelId: 'hy4flash-free', reasonCode: 6004, resetAt: ownReset }] },
    totals: { hy4flashfree: { used: 200, count: 8 } },
  });
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateQuota, 800, '借用账号的最新估值');
  assert.equal(free.estimateQuotaTokens, 600000, 'token 额度一起共享');
  assert.equal(free.estimateShared, true, '标记成借用值');
  // 锚点用 A 自己的 resetAt，不继承 B 的 9999999999999。
  assert.equal(free.estimateResetAt, ownReset + 86400000,
    '周期锚点从 A 自己的解封时间起算，不继承借用账号的解封时间');
});

test('6000 请求受限不能当额度周期锚点，仍按本账号最早消耗起算', async () => {
  const earliest = NOW - 5 * 3600000;
  const state = {
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: { A: [{ modelId: 'hy4flash-free', reasonCode: 6000, resetAt: NOW + 6 * 3600000, observedAt: NOW }] },
    totals: { hy4flashfree: { used: 200, count: 8 } },
    creditSamples: [{ model: 'hy4flash-free', requestTime: earliest }],
  };
  const s = resolver(state);
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateResetAt, earliest + 86400000, '6000 的 resetAt 不是额度耗尽周期锚点');
  assert.notEqual(free.estimateResetAt, NOW + 6 * 3600000 + 86400000, '不能把请求受限解封时间当周期起点');
  assert.deepEqual(state.savedCycles, [
    { uid: 'A', modelId: 'hy4flash-free', anchorAt: earliest },
  ]);
});

test('同一模型同时有 6000 与 6004 时展示 6004 额度耗尽', async () => {
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    limits: { A: [
      { modelId: 'hy4flash-free', reasonCode: 6000, resetAt: NOW + 9 * 3600000, observedAt: NOW },
      { modelId: 'hy4flash-free', reasonCode: 6004, resetAt: NOW + 2 * 3600000, observedAt: NOW },
    ] },
    totals: { hy4flashfree: { used: 0, count: 0 } },
  });
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.limitReason, 6004);
  assert.equal(free.limitResetAt, NOW + 2 * 3600000);
});

test('没撞过限额的账号也有自己的 24 小时倒计时，不借用他人重置时间，也不滚动', async () => {
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 800, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: {},
    totals: { hy4flashfree: { used: 50, count: 2 } },
  });
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateQuota, 800, '额度来自共享');
  assert.equal(free.estimateResetAt, NOW + 86400000, '首次看到时以当前时刻为本账号周期起点，24 小时一轮');
  assert.notEqual(free.estimateResetAt, 9999999999999 + 86400000, '不能继承出借账号的重置时间');
  assert.equal(free.estimatePercent, 100, '本周期刚开始，还没有消耗');
});

test('自身估值按 24 小时周期重复计算，不退回滚动窗口', async () => {
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { A: { hy4flashfree: { quotaCredit: 500, windowEnd: NOW, resetAt: NOW - 2 * 86400000 - 3600000 } } },
    limits: {},
    totals: { hy4flashfree: { used: 100, count: 4 } },
  });
  const first = await s.resolveModelQuotaForCurrentAccount();
  const free = first.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimatePercent, 80, '跨过两天后仍按同一 24 小时周期计算');
  assert.equal(free.estimateResetAt, NOW + 86400000 - 3600000, '本轮结束时间按锚点每 24 小时推进');
});

test('官方在也不会盖掉自身估值的绝对值', async () => {
  // 反向守护：只要免费行有自身估值，estimateQuota 就必须给出来。
  const s = resolver({
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [{ models: ['hy4flash-free'], remainPercent: 100, resetAt: 0, status: 'normal' }],
    estimates: { A: { hy4flashfree: { quotaCredit: 320, windowEnd: NOW, resetAt: 0 } } },
    totals: { hy4flashfree: { used: 0, count: 0 } },
  });
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateQuota, 320, '官方 100% 时也要透传估值，悬浮条才能算 token');
});

test('首次借用额度时周期锚点取当前 24 小时最早有效消耗，不把已用积分漏掉', async () => {
  const earliest = NOW - 5 * 3600000;
  const state = {
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: {},
    totals: { hy4flashfree: { used: 200, count: 8 } },
    creditSamples: [
      { model: 'hy4flash-free', requestTime: earliest },
      { model: 'hy4flash-free', requestTime: NOW - 2 * 3600000 },
      { model: 'other-model', requestTime: NOW - 9 * 3600000 },
      { model: 'hy4flash-free', requestTime: NOW - 25 * 3600000 },
    ],
  };
  const s = resolver(state);
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateShared, true, '额度仍来自共享');
  assert.equal(free.estimateResetAt, earliest + 86400000, '周期从本账号最早一笔有效消耗起算');
  assert.equal(free.estimatePercent, 75, '已用 200 / 800，不再显示 100%');
  assert.deepEqual(state.savedCycles, [
    { uid: 'A', modelId: 'hy4flash-free', anchorAt: earliest },
  ], '锚点落库为该账号该模型最早消耗');
});

test('已有更早周期锚点只允许前移，不被后发现的较晚消耗后移', async () => {
  const anchor = NOW - 6 * 3600000;
  const state = {
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: { A: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 0 } } },
    totals: { hy4flashfree: { used: 200, count: 8 } },
    creditSamples: [{ model: 'hy4flash-free', requestTime: NOW - 5 * 3600000 }],
    cycles: { A: { 'hy4flash-free': { anchorAt: anchor } } },
  };
  // 自身估值窗口结束 + 24h 的锚点晚于已有周期锚点时，以自身估值 resetAt 优先；
  // 这里走无自身重置时间的路径，直接验证周期表锚点不被后移。
  state.estimates = { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } };
  const s = resolver(state);
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateResetAt, anchor + 86400000, '保留更早的既有锚点');
  assert.equal(free.estimatePercent, 75, '仍按既有周期内的账单算剩余');
  assert.equal((state.savedCycles || []).length, 0, '锚点未变时不重复落库');
});

test('旧估值缺 token 额度时按原反推窗口补算并回写', async () => {
  const start = NOW - 26 * 3600000;
  const end = NOW - 2 * 3600000;
  const state = {
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: {
      A: {
        hy4flashfree: {
          quotaCredit: 500, quotaTokens: 0, windowStart: start, windowEnd: end, resetAt: NOW - 2 * 3600000,
        },
      },
    },
    totals: { hy4flashfree: { used: 100, count: 4 } },
    windowTokens: { hy4flashfree: { used: 420000, count: 30 } },
  };
  const s = resolver(state);
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateQuotaTokens, 420000, 'token 额度按原窗口补算后透传');
  assert.equal(free.estimateQuota, 500, '积分额度不变');
  assert.equal(free.estimatePercent, 80, '积分剩余仍按周期账单计算');
  assert.equal(state.tokenWindows.length, 1, '只扫描一次');
  assert.equal(state.tokenWindows[0].uid, 'A');
  assert.equal(state.tokenWindows[0].window.start, start);
  assert.equal(state.tokenWindows[0].window.end, end);
  assert.equal(state.savedEstimates.length, 1, '补算结果回写同一行');
  assert.equal(state.savedEstimates[0].quotaTokens, 420000);
  assert.equal(state.savedEstimates[0].tokensMetric, 2, '回写时标记为可计费 token 口径');
  assert.equal(state.savedEstimates[0].windowEnd, end);
  assert.equal(state.savedEstimates[0].resetAt, NOW - 2 * 3600000);
});

test('额度 token 口径排除缓存命中输入，缓存读取按折扣不计入', async () => {
  const s = resolver({ now: NOW, uid: 'A' });
  const fn = s.modelQuotaBillableTokens || (await s.resolveModelQuotaForCurrentAccount(), s.modelQuotaBillableTokens);
  // 输入字段含缓存命中：403.4K 请求里 94% 是 cache read，计费量只算未命中输入 + 输出 + 缓存写入。
  assert.ok(typeof fn === 'function', '可计费 token 换算必须加载');
  assert.equal(fn({ input: 1000000, cacheRead: 940000, output: 2000, cacheWrite: 0 }), 62000);
  assert.equal(fn({ input: 1000, cacheRead: 5000, output: 100, cacheWrite: 50 }), 150, '缓存读取超过输入总量时按输入封顶');
  assert.equal(fn({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), 0);
  assert.equal(fn(null), 0, '空输入不抛错');
});

test('借用的估值在账单修订后抬高积分额度并回写，token 额度不动', async () => {
  const start = NOW - 20 * 3600000;
  const end = NOW - 3600000;
  const state = {
    now: NOW,
    uid: 'A',
    catalog: CATALOG,
    records: [],
    estimates: {
      B: {
        hy4flashfree: {
          quotaCredit: 166.72, quotaTokens: 9000000, tokensMetric: 2,
          windowStart: start, windowEnd: end, resetAt: end + 3600000,
        },
      },
    },
    limits: {},
    totalsByUid: {
      B: { hy4flashfree: { used: 166.72, count: 12 } },
    },
    billingTotals: { hy4flashfree: { used: 407.69, count: 14 } },
    fetchUsage: async () => ({
      records: [
        { requestId: 'old-1', model: 'hy4flash-free', credit: 120 },
        { requestId: 'old-2', model: 'hy4flash-free', credit: 287.69 },
      ],
    }),
  };
  const s = resolver(state);
  const result = await s.resolveModelQuotaForCurrentAccount();
  const free = result.models.find((m) => m.id === 'hy4flash-free');
  // resolve 开头先同步当前账号账单（真实环境走 syncCurrentCreditUsage，等价于刷新 A），
  // 借用估值前再刷新出借账号 B。
  assert.equal(state.billingCalls.length, 2, '当前账号与出借账号都刷新账单');
  assert.equal(state.billingCalls[0].accessToken, 'token');
  assert.deepEqual(state.billingSaved.map((item) => item.uid), ['A', 'B'], '修订账单写回对应账号');
  assert.equal(state.billingSaved[1].records.length, 2, '出借账号账单完整重拉两天');
  assert.equal(free.estimateQuota, 407.69, '额度按修订后的窗口积分总额抬高');
  assert.equal(free.estimateQuotaTokens, 9000000, 'token 额度沿用原估值');
  const write = state.savedEstimates[0];
  assert.equal(write.uid, 'B');
  assert.equal(write.quotaCredit, 407.69, '按新总额回写出借账号估值');
  assert.equal(write.tokensMetric, 2, '回写保留 token 口径版本');
  assert.equal(write.quotaTokens, 9000000);
  assert.equal(free.estimateShared, true);
});
