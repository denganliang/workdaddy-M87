'use strict';

// 模型额度：守护进程把免费额度行、全部模型的积分倍率、今日消耗与限流状态拼成一张表，
// daddy 小窗的额度块按行显示（模型页不再有额度块）。锁定三件事：
//   1. 字段归一化不猜数：缺 remainPercent 就不给百分比，不编一个出来；
//   2. 重置时间按分钟 / 小时 / 天降级，过了重置点显示「即将重置」；
//   3. 行渲染器只由数据驱动，不认识的字段不猜。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function quotaHelpers() {
  const start = injectSource.indexOf('function usageModelFreeQuota(');
  const end = injectSource.indexOf('function usageOfficialContext(');
  assert.ok(start > 0 && end > start, '额度助手必须在当前模型上下文之前');
  const sandbox = {
    isFinite,
    Number,
    String,
    Math,
    Object,
    Date,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    usageProviderBridge: () => sandbox.__bridge,
    __bridge: null,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return sandbox;
}

const helpers = quotaHelpers();

// 直接跑共享行渲染器：小窗额度块用的就是它，只断言真实渲染结果。
function functionBlock(marker) {
  const start = injectSource.indexOf(marker);
  assert.ok(start > 0, `缺少 ${marker}`);
  let depth = 0;
  for (let i = injectSource.indexOf('{', start); i < injectSource.length; i++) {
    if (injectSource[i] === '{') depth += 1;
    else if (injectSource[i] === '}') {
      depth -= 1;
      if (depth === 0) return injectSource.slice(start, i + 1);
    }
  }
  throw new Error(`花括号不配对: ${marker}`);
}

function renderQuotaRows(state) {
  const sandbox = {
    isFinite, Number, String, Math, Object,
    Date: { now: () => state.now === undefined ? 0 : state.now },
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    formatUsageTokens: (value) => String(Math.round(value || 0)),
    usageProviderBridge: () => sandbox.__bridge,
    __bridge: state.bridge || null,
    // 节流取数只在内部状态到期时走 api；测试里给一个永不回调的 thenable。
    api: () => ({ then() { return this; }, catch() { return this; } }),
    esc: (value) => String(value),
    escAttr: (value) => String(value),
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('function usageModelFreeQuota(');
  const end = injectSource.indexOf('function usageOfficialContext(');
  assert.ok(start > 0 && end > start, '额度助手必须在当前模型上下文之前');
  vm.runInContext(injectSource.slice(start, end), sandbox);
  for (const marker of ['function usageModelQuotaNum(', 'function usageModelQuotaRows(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(', 'function usageModelQuotaRowHtml(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = { at: 1, retryAt: 0, models: state.models || [], account: state.account || null, pending: false };
  const now = state.now === undefined ? 0 : state.now;
  const html = sandbox.usageModelQuotaRows().map((row) => sandbox.usageModelQuotaRowHtml(row, now)).join('');
  return { html };
}

test('freeQuota 归一化只认官方字段，缺字段时返回 null', () => {
  assert.deepEqual(helpers.usageModelFreeQuota(null), null);
  assert.deepEqual(helpers.usageModelFreeQuota({}), null, '没有 freeQuota 就是没有额度');
  assert.deepEqual(helpers.usageModelFreeQuota({ freeQuota: {} }), null, '没有剩余百分比不能编造');
  assert.deepEqual(helpers.usageModelFreeQuota({ freeQuota: { remainPercent: 'abc' } }), null, '非法百分比要丢弃');

  const normal = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: 22.9, resetAt: 1797215549000 } });
  assert.equal(normal.percent, 22, '百分比向下取整，只显示剩余多少');
  assert.equal(normal.exhausted, false);
  assert.equal(normal.resetAt, 1797215549000);
});

test('用量限制与积分接管的状态都要显示出来', () => {
  const low = helpers.usageModelFreeQuota({ freeQuota: { status: 'low', remainPercent: 5 } });
  assert.equal(low.percent, 5);
  assert.equal(low.exhausted, false, 'low 仍然有剩余，不是用完');

  const exhausted = helpers.usageModelFreeQuota({ freeQuota: { status: 'exhausted', remainPercent: 0 } });
  assert.equal(exhausted.exhausted, true);

  const creditUsing = helpers.usageModelFreeQuota({ freeQuota: { status: 'creditUsing', remainPercent: 0 } });
  assert.equal(creditUsing.exhausted, true);
  assert.equal(creditUsing.creditUsing, true, '积分接管要能单独识别');

  const capped = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: 180 } });
  assert.equal(capped.percent, 100, '百分比上限 100');
  const floored = helpers.usageModelFreeQuota({ freeQuota: { status: 'normal', remainPercent: -4 } });
  assert.equal(floored.percent, 0);
  assert.equal(floored.exhausted, true);
});

test('重置时间按分钟、小时、天降级，到点沿用即将重置', () => {
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  // 沙箱里返回的是另一个 realm 的对象，先摊平成普通对象再比较。
  const parts = (resetAt, now) => {
    const value = helpers.usageQuotaResetParts(resetAt, now);
    return value ? { unit: value.unit, n: value.n, m: value.m } : null;
  };

  assert.deepEqual(parts(30 * 1000, 0), { unit: 'minutes', n: 1, m: 0 });
  assert.deepEqual(parts(90 * minute, 0), { unit: 'hours', n: 1, m: 30 });
  assert.deepEqual(parts(hour, 0), { unit: 'hours', n: 1, m: 0 });
  assert.deepEqual(parts(2 * day, 0), { unit: 'days', n: 2, m: 0 });
  assert.deepEqual(parts(hour, hour), { unit: 'soon', n: 0, m: 0 }, '到点显示即将重置');
  assert.deepEqual(parts(0, 0), null, '没有重置时间就不显示倒计时');

  assert.equal(helpers.usageQuotaResetText({ resetAt: 90 * minute }, 0), '约 1 小时 30 分后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: 30 * 1000 }, 0), '约 1 分钟后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: hour }, 0), '约 1 小时后重置');
  assert.equal(helpers.usageQuotaResetText({ resetAt: 2 * day }, 0), '约 2 天后重置');
});

test('当前模型额度按选中的模型 id 匹配，宿主没有额度时整块为空', () => {
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [
    { id: 'hy4std', name: 'Hy4' },
    { id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'normal', remainPercent: 22, resetAt: 1797215549000 } },
  ] } };
  const snapshot = helpers.usageModelQuotaSnapshot();
  assert.equal(snapshot.modelId, 'hy4flash-free');
  assert.equal(snapshot.modelName, 'Hy4 flash');
  assert.equal(snapshot.quota.percent, 22);

  helpers.__bridge = { model: { selectedModel: { id: 'hy4std' }, options: [{ id: 'hy4std', name: 'Hy4' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '这个模型没有免费额度');

  helpers.__bridge = { model: { selectedModel: { id: 'missing' }, options: [{ id: 'hy4std', name: 'Hy4' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '选中项不在模型目录里时不猜额度');

  helpers.__bridge = null;
  assert.equal(helpers.usageModelQuotaSnapshot(), null);
});

test('宿主没有 freeQuota 时按官方免费额度行回落，只认 freeId', () => {
  const officialLine = {
    id: 'hy4flash-free',
    name: 'Hy4 flash',
    freeId: 'hy4flash-free',
    paidId: 'hy4flash',
    remainPercent: 19,
    resetAt: 1797215549000,
    status: 'low',
  };
  helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: [officialLine], account: null, pending: false };
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [
    { id: 'hy4flash-free', name: 'Hy4 flash' },
    { id: 'hy4flash', name: 'Hy4 flash' },
  ] } };

  const snapshot = helpers.usageModelQuotaSnapshot();
  assert.equal(snapshot.fromOfficial, true);
  assert.equal(snapshot.quota.percent, 19);
  assert.equal(snapshot.quota.resetAt, 1797215549000);

  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash' }, options: [{ id: 'hy4flash', name: 'Hy4 flash' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '付费行不挂免费额度');

  helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: [], account: null, pending: false };
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash' }] } };
  assert.equal(helpers.usageModelQuotaSnapshot(), null, '官方没有额度行时整块隐藏');
});

test('宿主给了 freeQuota 就以宿主为准，不再使用回落', () => {
  helpers.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: [{
    id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 90, resetAt: 0, status: 'normal',
  }], account: null, pending: false };
  helpers.__bridge = { model: { selectedModel: { id: 'hy4flash-free' }, options: [{
    id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'low', remainPercent: 19, resetAt: 1797215549000 },
  }] } };
  const snapshot = helpers.usageModelQuotaSnapshot();
  assert.equal(snapshot.fromOfficial, false, '宿主字段优先');
  assert.equal(snapshot.quota.percent, 19, '显示宿主给的 19%，不是回落数据的 90%');
});

test('官方额度记录换算成与宿主同形的 quota', () => {
  const line = { freeId: 'x-free', remainPercent: 0, resetAt: 123, status: 'exhausted' };
  const quota = helpers.usageModelQuotaFromOfficial(line);
  assert.equal(quota.exhausted, true);
  assert.equal(quota.resetAt, 123);
  assert.equal(helpers.usageModelQuotaFromOfficial({ freeId: 'x-free' }), null, '缺百分比不能编造');
  assert.equal(helpers.usageModelQuotaFromOfficial(null), null);
});

test('全模型额度表按行渲染，免费行显示官方额度刷新倒计时', () => {
  const { html } = renderQuotaRows({
    now: 0,
    account: { credits: 1234.5, todayCredits: 1838.78 },
    models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', remainPercent: 19, resetAt: 90 * 60 * 1000, status: 'low', creditRate: 0, todayCredits: 0 },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, todayCredits: 1838.78 },
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, todayCredits: 0 },
    ],
  });
  assert.match(html, /Hy4 flash/);
  assert.match(html, /免费额度/);
  assert.match(html, /剩余 19%/);
  assert.match(html, /约 1 小时 30 分后重置/, '官方额度进度给的 resetAt 照常显示倒计时');
  assert.match(html, /class="wbs-model-quota-row is-low"/, '低额度行单独标色');
  assert.match(html, /DeepSeek-V4\.1-Flash/);
  assert.match(html, /Kimi-K3/);
  assert.equal((html.match(/wbs-model-quota-row/g) || []).length, 3, '所有模型都要出现');
  assert.doesNotMatch(html, /额度已耗尽/, '没有用完的模型不能被标成用完');
  // 付费行没有官方百分比：只留说明，不给百分比也不给进度条。
  assert.equal((html.match(/剩余 \d+%/g) || []).length, 1, '只有免费行有剩余百分比');
});

test('额度行颜色阈值与下拉灯一致：高于50绿、10到50黄、低于10红', () => {
  // 之前模块进度条用的是 <=20 判黄、且没有红档，导致 29% 落空档仍显绿（截图 bug）。
  // 这里锁定与模型下拉额度灯同一套阈值：>50 绿 / 10–50 黄 / <10 红。
  const renderPct = (pct) => renderQuotaRows({
    now: 0,
    models: [
      { id: 'm', name: 'M', freeId: 'm', paidId: 'm-paid', remainPercent: pct, resetAt: 0, status: 'normal', creditRate: 0, todayCredits: 0 },
    ],
  }).html;

  const green = renderPct(60);
  assert.match(green, /剩余 60%/, '60% 行要正常渲染');
  assert.doesNotMatch(green, /is-low|is-crit|is-exhausted/, '高于 50% 是绿档，不打任何级别类');

  assert.match(renderPct(29), /class="wbs-model-quota-row is-low"/, '29% 落在黄档（对应截图里仍显绿的 bug）');
  assert.match(renderPct(50), /class="wbs-model-quota-row is-low"/, '正好 50% 算黄档');
  assert.match(renderPct(10), /class="wbs-model-quota-row is-low"/, '10% 仍是黄档，低于 10% 才进红');
  assert.match(renderPct(9), /class="wbs-model-quota-row is-crit"/, '低于 10% 是红档 is-crit');
  assert.match(renderPct(5), /class="wbs-model-quota-row is-crit"/, '5% 是红档');
  assert.match(renderPct(0), /class="wbs-model-quota-row is-exhausted"/, '剩余 0% 标记耗尽');
});

test('缺额度字段的付费模型不显示百分比，也不被当成已耗尽', () => {
  const { html } = renderQuotaRows({
    now: 0,
    models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 0, resetAt: 0, status: 'exhausted', creditRate: 0 },
      { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, remainPercent: null, resetAt: 0, status: '' },
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, remainPercent: null, todayCredits: 0 },
    ],
  });
  assert.match(html, /额度已耗尽/);
  // 付费行的 null 不能被 Number(null) 变成 0% 再判成耗尽。
  assert.equal((html.match(/额度已耗尽/g) || []).length, 1);
  assert.doesNotMatch(html, /剩余 0%/);
});

test('限流中的模型显示状态与恢复时间', () => {
  const { html } = renderQuotaRows({
    now: 0,
    models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 100, resetAt: 0, status: 'normal', creditRate: 0 },
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, limitResetAt: 30 * 60 * 1000, limitReason: 6000 },
      { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, limitResetAt: 5 * 60 * 1000, limitReason: 6004 },
    ],
  });
  assert.match(html, /额度已耗尽/);
  assert.match(html, /请求受限/);
  assert.match(html, /约 5 分钟后重置/, '只有 6004 额度耗尽限流显示重置倒计时');
  assert.doesNotMatch(html, /约 30 分钟后重置/, '6000 请求受限不是额度耗尽，不显示重置倒计时');
  assert.equal((html.match(/额度已耗尽/g) || []).length, 1, '两条限流分别是受限与耗尽，各按自己的原因显示');
});

test('重置倒计时只读官方 6004 限流的重置时刻，反推剩余不挡倒计时', () => {
  const row = (over) => Object.assign({ id: 'm', name: 'M', creditRate: 0.11 }, over);
  // 官方仍有额度 + 反推有剩余，但没有 6004 限流：没有官方重置时刻，不显示倒计时。
  const withQuota = renderQuotaRows({
    now: 0,
    models: [
      row({ remainPercent: 100, resetAt: 20 * 60 * 60 * 1000, status: 'normal' }),
      row({ id: 'n', estimateQuota: 500, estimateUsed: 50, estimatePercent: 90, estimateResetAt: 20 * 60 * 60 * 1000 }),
    ],
  }).html;
  assert.doesNotMatch(withQuota, /后重置/, '没有官方限流就没有官方重置时刻，不显示倒计时');
  // 6004 限流生效：显示到官方解封时刻的倒计时。
  const limited = renderQuotaRows({
    now: 0,
    models: [row({ limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004 })],
  }).html;
  assert.match(limited, /约 3 小时后重置/, '6004 限流生效显示官方重置倒计时');
  // 限流已解封（解封时刻早于 now）：倒计时立即消失。
  const cleared = renderQuotaRows({
    now: 4 * 60 * 60 * 1000,
    models: [row({ limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004 })],
  }).html;
  assert.doesNotMatch(cleared, /后重置/, '限流提前解除后倒计时立即清掉');
  // 付费模型撞到 6004：即使反推估值仍有剩余，也读官方重置时刻显示倒计时。
  const paidEstimateLeft = renderQuotaRows({
    now: 0,
    models: [row({
      id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11,
      estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: 20 * 60 * 60 * 1000,
      limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004,
    })],
  }).html;
  assert.match(paidEstimateLeft, /约 3 小时后重置/, '官方 6004 重置时刻优先于自己反推的剩余');
  assert.doesNotMatch(paidEstimateLeft, /约 20 小时后重置/, '不拿反推的 estimateResetAt 当重置时刻');
  // 官方行残留 6004 限流时同样以官方重置时刻为准。
  const officialWithLimit = renderQuotaRows({
    now: 0,
    models: [row({ remainPercent: 100, resetAt: 20 * 60 * 60 * 1000, status: 'normal', limitResetAt: 3 * 60 * 60 * 1000, limitReason: 6004 })],
  }).html;
  assert.match(officialWithLimit, /约 3 小时后重置/, '官方百分比不挡官方限流的重置时刻');
  // 6000 请求受限不能套红色耗尽类，也不显示重置倒计时。
  const requestLimited = renderQuotaRows({
    now: 0,
    models: [row({ limitResetAt: 30 * 60 * 1000, limitReason: 6000 })],
  }).html;
  assert.match(requestLimited, /请求受限/);
  assert.doesNotMatch(requestLimited, /后重置/, '6000 请求受限不是额度耗尽，不显示重置倒计时');
  assert.doesNotMatch(requestLimited, /is-exhausted/, '6000 不是额度耗尽，不套耗尽类');
  assert.match(requestLimited, /wbs-model-quota-row"/, '6000 行不带耗尽红类');
});

test('模型页不再有额度块：额度只在 daddy 小窗里显示', () => {
  assert.doesNotMatch(injectSource, /id="wbs-model-quota"/, '模型页不能有额度容器');
  assert.doesNotMatch(injectSource, /function renderModelQuota\(\)/, '模型页不再有额度渲染函数');
  assert.doesNotMatch(injectSource, /\.wbs-model-quota\{/, '模型页额度容器样式已移除');
  // 行渲染器仍要留给小窗额度块，别一起删掉。
  assert.match(injectSource, /function usageModelQuotaRowHtml\(/, '小窗额度块继续用共享行渲染器');
  assert.match(injectSource, /\.wbs-session-usage-quota-body \.wbs-model-quota-row\{/, '小窗额度块的行样式仍在');
});

test('长模型名截断，进度条与重置时间不互相挤压', () => {
  const rule = (selector) => {
    // 只能认 CSS 数组里以这条选择器开头的条目：小窗额度块的
    // `.wbs-session-usage-quota-body .wbs-model-quota-name` 也包含同样的后缀。
    const start = injectSource.indexOf(`\n    '${selector}{`);
    assert.notEqual(start, -1, `缺少样式 ${selector}`);
    return injectSource.slice(start, injectSource.indexOf('}', start));
  };
  const name = rule('.wbs-model-quota-name');
  assert.match(name, /min-width:0/);
  assert.match(name, /overflow:hidden/);
  assert.match(name, /text-overflow:ellipsis/);
  assert.match(name, /white-space:nowrap/);
  const track = rule('.wbs-model-quota-track');
  assert.match(track, /height:10px/, '额度条是 10px 圆角条，与参考图一致');
  assert.match(track, /border-radius:999px/, '两端全圆角');
  assert.match(track, /background:var\(--wbs-usage-track/, '底轨走统一轨道色');
});

test('额度行与额度灯共用同色系主题变量，深色档位直接给本色', () => {
  const rule = (selector) => {
    const start = injectSource.indexOf(`\n    '${selector}{`);
    assert.notEqual(start, -1, `缺少样式 ${selector}`);
    return injectSource.slice(start, injectSource.indexOf('}', start));
  };
  assert.match(rule('.wbs-model-quota-value'), /color:var\(--wbs-usage-success-ink,var\(--wbs-usage-success,#4fae76\)\)/, '充足色取自额度灯同一变量');
  assert.match(rule('.wbs-model-quota-value'), /font-variant-numeric:tabular-nums/, '数值等宽，刷新不跳位');
  assert.match(rule('.wbs-model-quota-track i'), /background:var\(--wbs-usage-success,#4fae76\)/, '进度条与灯同色');
  assert.match(rule('.wbs-model-quota-track i'), /transition:width var\(--wbs-usage-duration-progress/, '进度条平滑过渡');
  assert.match(rule('.wbs-model-quota-row.is-low .wbs-model-quota-value'), /color:var\(--wbs-usage-warning-ink,var\(--wbs-usage-warning,#d4a843\)\)/, '低于 50% 用同色系黄');
  assert.match(rule('.wbs-model-quota-row.is-low .wbs-model-quota-track i'), /background:var\(--wbs-usage-warning,#d4a843\)/, '黄档进度段与黄灯同色');
  assert.match(rule('.wbs-model-quota-row.is-crit .wbs-model-quota-value'), /color:var\(--wbs-usage-danger-ink,var\(--wbs-usage-danger,#d96b62\)\)/, '低于 10% 用同色系红');
  assert.match(rule('.wbs-model-quota-row.is-crit .wbs-model-quota-track i'), /background:var\(--wbs-usage-danger,#d96b62\)/, '红档进度段与红灯同色');
  const dark = injectSource.slice(
    injectSource.indexOf('// 深色宿主下徽标底加深一点'),
    injectSource.indexOf("'.wbs-sess-list{"),
  );
  assert.match(dark, /\.wbs-model-quota-badge\{/, '深色只保留徽标底加深');
  assert.doesNotMatch(dark, /wbs-model-quota-track|wbs-model-quota-value/, '深色不再另写额度条与数值的抬亮色');
  assert.doesNotMatch(dark, /#6ee7a0|#fbbf24|#f87171|#22c55e|#d4940a|#e24b4a/, '不再散落写死高饱和色');
  // 深浅两套主题变量必须给出同一组低饱和绿黄红与深色底轨。
  assert.match(injectSource, /--wbs-usage-success:#4fae76;--wbs-usage-warning:#d4a843;--wbs-usage-danger:#d96b62;/, '浅色三档同色系');
  assert.match(injectSource, /--wbs-usage-success-ink:#4fae76;--wbs-usage-warning-ink:#d4a843;--wbs-usage-danger-ink:#d96b62;--wbs-usage-track:#37383c;/, '深色三档本色与深色底轨');
});

test('反推额度按行显示，官方百分比优先', () => {
  const { html } = renderQuotaRows({
    now: 0,
    models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 40, resetAt: 0, status: 'normal', creditRate: 0 },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: 90 * 60 * 1000 },
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, estimateQuota: 300, estimateUsed: 300, estimatePercent: 0, estimateResetAt: 30 * 60 * 1000 },
    ],
  });
  assert.equal((html.match(/剩余 40%/g) || []).length, 1, '官方百分比不能被估算覆盖成两行');
  assert.match(html, /剩余 60%/, '估算行按估算百分比显示');
  assert.doesNotMatch(html, /后重置/, '反推估值不是官方 6004 限流，不显示重置倒计时');
  assert.match(html, /width:60%/, '估算进度条按估算百分比画');
  assert.doesNotMatch(html, /width:0%/, '没有剩余时不画空进度条');
  assert.equal((html.match(/is-exhausted/g) || []).length, 1, '只有估算耗尽的模型标红');
});

test('估算字段缺失时只留行内提示，不出现 undefined', () => {
  const { html } = renderQuotaRows({
    now: 0,
    models: [{ id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69 }],
  });
  assert.doesNotMatch(html, /undefined/);
  assert.match(html, /该模型额度需使用一天后达到限额后估算/, '没有额度数据时给出可理解的说明');
  assert.doesNotMatch(html, /wbs-model-quota-track/, '没有数据就不画进度条');
});

// 额度条悬浮换算：积分额度与 token 额度在撞限额时按同一个 24 小时窗口一起反推落库，
// 剩余按同一剩余百分比乘总额度得到，不再拿当日 token/积分 比值换算。
// 这里直接跑 usageQuotaConvertParts 本体，断言真实文案而不是源码里有没有某个词。
function convertParts(row, percent) {
  const sandbox = {
    isFinite, Number, String, Math, Object,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    formatUsageTokens: (value) => String(Math.round(value || 0)),
  };
  vm.createContext(sandbox);
  vm.runInContext(functionBlock('function usageModelQuotaNum('), sandbox);
  vm.runInContext(functionBlock('function usageQuotaConvertParts('), sandbox);
  return sandbox.usageQuotaConvertParts(row, percent);
}

test('悬浮换算按反推总额度乘剩余比例算积分', () => {
  // estimateQuota=500 积分、剩余 60% → 剩余约 300 积分。
  const parts = convertParts({ estimateQuota: 500 }, 60);
  assert.equal(parts.credit, '剩余约 300.00 积分', '没有当日 token 比值时只给积分');
  assert.equal(parts.token, '未知', '缺少 token 额度时显示未知，不编数字');
});

test('悬浮换算按落库的 token 额度乘剩余比例算 token', () => {
  const row = { estimateQuota: 500, estimateQuotaTokens: 1000000 };
  const parts = convertParts(row, 60);
  assert.equal(parts.credit, '剩余约 300.00 积分', '积分仍按总额度乘比例');
  assert.equal(parts.token, '约 600000 token', 'token 按落库的 token 额度乘同一剩余比例');

  // 同一份积分额度，token 额度不同换算结果就跟着变，证明不再依赖当日用量比值。
  const other = convertParts({ estimateQuota: 500, estimateQuotaTokens: 500000 }, 60);
  assert.equal(other.token, '约 300000 token', '换一份 token 额度，token 结果同步变化');
});

test('免费模型积分总额为 0 时照常换算：显示 0 积分与 token 估算', () => {
  // CodeDaddy 免费模型账单 credit=0，估值行 quotaCredit=0。浮层仍要出现并显示 0 积分，
  // 不能再像过去那样因 (total>0) 不成立把整个换算吞掉。
  const parts = convertParts({ estimateQuota: 0, estimateQuotaTokens: 2000000 }, 82);
  assert.equal(parts.credit, '剩余约 0.00 积分', '积分记 0 就显示 0，不吞浮层');
  assert.equal(parts.token, '约 1640000 token', 'token 按总额度乘剩余比例照常换算');

  const withoutToken = convertParts({ estimateQuota: 0 }, 82);
  assert.equal(withoutToken.credit, '剩余约 0.00 积分');
  assert.equal(withoutToken.token, '未知', '缺 token 额度才显示未知');
});

test('悬浮换算不伪造：没有总额度、耗尽或缺少 token 额度都不编数字', () => {
  assert.equal(convertParts({ estimateQuota: null }, 60), null, '免费行没有积分总额，不给换算');
  assert.equal(convertParts({ estimateQuota: 500 }, 0), null, '耗尽剩余 0% 不给换算');
  assert.equal(convertParts({ estimateQuota: 500, estimateQuotaTokens: null }, 60).token, '未知', '没有 token 额度显示未知');
  assert.equal(convertParts({ estimateQuota: 500, estimateQuotaTokens: 0 }, 60).token, '未知', 'token 额度为 0 不编数字');
  assert.equal(convertParts({ estimateQuota: 500, estimateQuotaTokens: -5 }, 60).token, '未知', '非法 token 额度不编数字');
  const viaDayRatio = convertParts({ estimateQuota: 500, dayTokens: 500000, today: 250 }, 60);
  assert.equal(viaDayRatio.token, '未知', '不再用当日 token/积分 比值换算');
});

test('换算提示挂在额度行上，悬浮整行可见', () => {
  const sandbox = {
    isFinite, Number, String, Math, Object,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    formatUsageTokens: (value) => String(Math.round(value || 0)),
    esc: (value) => String(value),
    escAttr: (value) => String(value),
  };
  vm.createContext(sandbox);
  // usageQuotaResetText 依赖 usageQuotaResetParts，整段助手一起载入。
  const hs = injectSource.indexOf('function usageModelFreeQuota(');
  const he = injectSource.indexOf('function usageOfficialContext(');
  vm.runInContext(injectSource.slice(hs, he), sandbox);
  for (const marker of ['function usageModelQuotaNum(', 'function usageQuotaConvertParts(', 'function usageQuotaResetTextForRow(', 'function usageModelQuotaRowHtml(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  const row = { id: 'm', name: 'M', free: false, percent: null, estimatePercent: 60,
    estimateQuota: 500, resetAt: 0, estimateResetAt: 0, exhausted: false, limitResetAt: 0, limitReason: 0 };
  const html = sandbox.usageModelQuotaRowHtml(row, 0, '', { credit: '剩余约 300.00 积分', token: '约 600000 token' });
  assert.match(
    html,
    /class="wbs-model-quota-row[^"]*" data-wbs-quota-credit="剩余约 300\.00 积分" data-wbs-quota-token="约 600000 token"/,
    '两个数挂在整行，悬浮任意子区域可见',
  );
  assert.doesNotMatch(html, / title=/, '额度行不再挂原生提示：悬浮改用与积分明细同款的浮层');
  const plain = sandbox.usageModelQuotaRowHtml(row, 0, '', null);
  assert.doesNotMatch(plain, /data-wbs-quota-credit/, '没有换算时不写空属性');
});
