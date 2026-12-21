'use strict';

// 小窗额度模块：浮层里只显示当前模型这一行，完整一张表留在模型下拉的灯与模型页。
// 锁定五件事：
//   1. 当前模型永远只有一行且带 is-current；
//   2. 其他模型的限流与反推都不进小窗，避免把浮层顶高；
//   3. 整张表读不到时按宿主 freeQuota 顶一行，都没有就整块收起；
//   4. 模型下拉每行的额度灯按剩余百分比分绿黄红灰四档；
//   5. 模块注册与显隐链路齐全，显隐关掉后设置模式外不显示。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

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

function makeNodes() {
  const body = { innerHTML: '' };
  const headReset = { textContent: '', hidden: true };
  const section = {
    hidden: true,
    querySelector(selector) {
      if (selector === '.wbs-session-usage-quota-body') return body;
      if (selector === '.wbs-session-usage-quota-reset') return headReset;
      return null;
    },
  };
  const popover = {
    querySelector(selector) {
      return selector === '.wbs-session-usage-quota' ? section : null;
    },
  };
  return { popover, section, body, headReset };
}

// 直接跑 renderUsagePopoverQuota 本体：断言真实渲染结果，不断言源码里的词。
function renderPopoverQuota(state) {
  const nodes = makeNodes();
  const sandbox = {
    isFinite, Number, String, Math, Object, Array,
    Date,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    fmtCredits: (value) => Number(value).toFixed(2),
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    formatUsageTokens: (value) => String(Math.round(value || 0)),
    esc: (value) => String(value),
    escAttr: (value) => String(value),
    api: () => ({ then() { return this; }, catch() { return this; } }),
    usageProviderBridge: () => sandbox.__bridge,
    __bridge: state.bridge || null,
    wbsUsagePlacement: (key) => (state.placement && state.placement[key]) || 'pop',
    conversationUsage: {
      popover: nodes.popover,
      modelOfficial: state.official || null,
      configuring: !!state.configuring,
      quotaHasRows: true,
    },
  };
  vm.createContext(sandbox);
  const helpersStart = injectSource.indexOf('function usageModelFreeQuota(');
  const helpersEnd = injectSource.indexOf('function usageOfficialContext(');
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart, '额度助手必须在当前模型上下文之前');
  vm.runInContext(injectSource.slice(helpersStart, helpersEnd), sandbox);
  for (const marker of [
    'function usageModelQuotaNum(',
    'function usageModelQuotaRows(',
    'function usageQuotaConvertParts(',
    'function usageQuotaResetTextForRow(',
    'function usageModelQuotaRowHtml(',
    'function usagePopoverQuotaKey(',
    'function usagePopoverQuotaRows(',
    'function renderUsagePopoverQuota(',
  ]) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = {
    // 刚取过数：渲染里的节流刷新直接早退，测试不会真的发请求。
    at: Date.now(),
    retryAt: 0,
    models: state.models || [],
    account: state.account || null,
    pending: false,
  };
  sandbox.renderUsagePopoverQuota();
  return Object.assign(nodes, { sandbox });
}

// 模型下拉的额度灯只吃剩余百分比：绿超过 50，黄 10 到 50，红 1 到 9，
// 空心红环是 0 已耗尽，灰是还没限额也没估算；6004 但没有估值按 0 算耗尽，
// 6000 不算额度用完。
function quotaLights(models) {
  const sandbox = {
    isFinite, Number, String, Math, Object, Array, Date,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    api: () => ({ then() { return this; }, catch() { return this; } }),
  };
  vm.createContext(sandbox);
  for (const marker of [
    'function usageModelQuotaNum(',
    'function usageModelQuotaRows(',
    'function usagePopoverQuotaKey(',
    'function usageModelQuotaLightFor(',
    'function usageModelQuotaLightLabel(',
  ]) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  sandbox.modelQuotaOfficial = { at: Date.now(), retryAt: 0, models: models || [], account: null, pending: false };
  return {
    kind: (id) => sandbox.usageModelQuotaLightFor(id),
    label: (id) => sandbox.usageModelQuotaLightLabel(sandbox.usageModelQuotaLightFor(id)),
  };
}

// 渲染内部用真实时间判断限流与重置，测试的基准也要同一条时间轴。
const now = Date.now();

test('小窗只显示当前模型一行，其他模型的限流与反推都不进来', () => {
  const { body } = renderPopoverQuota({
    official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' },
    models: [
      { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, todayCredits: 12 },
      { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 74, resetAt: now + 3 * 60 * 60 * 1000, status: 'normal', creditRate: 0 },
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, limitResetAt: now + 30 * 60 * 1000, limitReason: 6000 },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11, estimateQuota: 500, estimateUsed: 300, estimatePercent: 40, estimateResetAt: now + 5 * 60 * 60 * 1000 },
    ],
  });
  const rows = body.innerHTML.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 1, '小窗只放当前模型');
  assert.match(rows[0], /^ is-current"/);
  assert.match(rows[0], /Hy4 flash/);
  assert.match(rows[0], /剩余 74%/);
  assert.equal(body.innerHTML.includes('Kimi-K3'), false, '非当前模型的限流不进小窗');
  assert.equal(body.innerHTML.includes('DeepSeek-V4.1-Flash'), false, '非当前模型的反推进小窗');
});

test('当前模型同时限流时只出现一次，恢复时间照常显示', () => {
  const rendered = renderPopoverQuota({
    official: { modelId: 'kimi-k3-1', modelName: 'Kimi-K3' },
    models: [
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62, limitResetAt: now + 30 * 60 * 1000, limitReason: 6000 },
      { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, limitResetAt: now + 5 * 60 * 1000, limitReason: 6004 },
    ],
  });
  const body = rendered.body;
  const rows = body.innerHTML.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /is-current/);
  assert.match(rows[0], /请求受限/, '6000 只是请求太频繁');
  assert.equal(rows[0].includes('约 30 分钟后重置'), false, '重置时间不再挤在进度条右侧');
  assert.equal(rendered.headReset.textContent, '', '6000 请求受限不是额度耗尽，不显示重置倒计时');
  assert.equal(rendered.headReset.hidden, true, '非 6004 限流时右上角重置时间收起');
  assert.equal(body.innerHTML.includes('GLM-5.4'), false, '别的模型用完不影响当前模型这一行');
});

test('当前模型 6004 额度耗尽限流生效时才在右上角显示重置倒计时', () => {
  const rendered = renderPopoverQuota({
    official: { modelId: 'glm-5.4', modelName: 'GLM-5.4' },
    models: [
      { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, limitResetAt: now + 45 * 60 * 1000, limitReason: 6004 },
    ],
  });
  assert.equal(rendered.headReset.textContent, '约 45 分钟后重置', '只有 6004 限流生效才显示倒计时');
  assert.equal(rendered.headReset.hidden, false, '右上角重置时间显示');
  assert.equal(rendered.body.innerHTML.includes('后重置'), false, '行内不重复显示');

  const cleared = renderPopoverQuota({
    official: { modelId: 'glm-5.4', modelName: 'GLM-5.4' },
    models: [
      { id: 'glm-5.4', name: 'GLM-5.4', creditRate: 0.69, limitResetAt: now - 60 * 1000, limitReason: 6004 },
    ],
  });
  assert.equal(cleared.headReset.hidden, true, '限流已解封后倒计时立即消失');
});

test('免费额度行右上角显示官方额度刷新倒计时，不读反推的 estimateResetAt', () => {
  const rendered = renderPopoverQuota({
    official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' },
    models: [
      {
        id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash',
        remainPercent: 36, resetAt: now + 90 * 60 * 1000, status: 'low', creditRate: 0,
        estimateQuota: 100, estimatePercent: 36, estimateResetAt: now + 20 * 60 * 60 * 1000,
      },
    ],
  });
  assert.equal(rendered.headReset.textContent, '约 1 小时 30 分后重置', '官方 resetAt 给的是刷新时刻');
  assert.equal(rendered.headReset.hidden, false, '免费额度有官方刷新时刻就显示倒计时');
  assert.equal(rendered.body.innerHTML.includes('约 20 小时后重置'), false, '反推的 estimateResetAt 不显示');
  assert.match(rendered.body.innerHTML, /剩余 36%/);

  const expired = renderPopoverQuota({
    official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' },
    models: [
      { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 100, resetAt: now - 60 * 1000, status: 'normal', creditRate: 0 },
    ],
  });
  assert.equal(expired.headReset.hidden, true, '官方刷新时刻已过就收起，不再倒数到负数');
});

test('付费模型 6004 限流时右上角读官方重置时刻，反推剩余不挡', () => {
  const rendered = renderPopoverQuota({
    official: { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' },
    models: [
      {
        id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11,
        estimateQuota: 500, estimateUsed: 200, estimatePercent: 60, estimateResetAt: now + 20 * 60 * 60 * 1000,
        limitResetAt: now + 3 * 60 * 60 * 1000, limitReason: 6004,
      },
    ],
  });
  assert.equal(rendered.headReset.textContent, '约 3 小时后重置', '官方 6004 重置时刻优先于自己反推的剩余');
  assert.equal(rendered.headReset.hidden, false, '右上角重置时间显示');
  assert.match(rendered.body.innerHTML, /DeepSeek-V4.1-Flash/);
  assert.equal(rendered.body.innerHTML.includes('后重置'), false, '行内不重复显示');
});

test('当前模型没有额度数据时仍出一行提示，别的模型有数据也不借来用', () => {
  const { body } = renderPopoverQuota({
    official: { modelId: 'kimi-k3-1', modelName: 'Kimi-K3' },
    models: [
      { id: 'a', name: 'Model A', estimatePercent: 80, estimateQuota: 100, estimateResetAt: now + 1000 },
      { id: 'b', name: 'Model B', estimatePercent: 5, estimateQuota: 100, estimateResetAt: now + 1000 },
      { id: 'c', name: 'Model C', limitResetAt: now + 9 * 60 * 1000, limitReason: 6000 },
      { id: 'd', name: 'Model D', limitResetAt: now + 2 * 60 * 1000, limitReason: 6004 },
      { id: 'kimi-k3-1', name: 'Kimi-K3', creditRate: 1.62 },
    ],
  });
  const rows = body.innerHTML.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 1, '只有当前模型这一行');
  assert.match(rows[0], /Kimi-K3/);
  assert.match(rows[0], /该模型额度需使用一天后达到限额后估算/);
  assert.equal((body.innerHTML.match(/wbs-model-quota-row/g) || []).length, 1);
});

test('小窗额度只画当前模型一行，别的模型再多也不铺开', () => {
  const models = [];
  for (let i = 0; i < 6; i++) {
    models.push({ id: 'm' + i, name: 'Model ' + i, limitResetAt: now + (i + 1) * 60 * 1000, limitReason: 6000 });
  }
  models.push({ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 50, resetAt: 0, status: 'normal' });
  const { body } = renderPopoverQuota({
    official: { modelId: 'hy4flash-free', modelName: 'Hy4 flash' },
    models,
  });
  const rows = body.innerHTML.split('class="wbs-model-quota-row').slice(1);
  assert.equal(rows.length, 1, '小窗只有当前模型一行');
  assert.match(rows[0], /Hy4 flash/);
  assert.match(rows[0], /剩余 50%/);
});

test('整张表读不到时按宿主 freeQuota 顶一行，都没有才收起', () => {
  const fallback = renderPopoverQuota({
    models: [],
    bridge: { model: { selectedModel: { id: 'hy4flash-free' }, options: [{ id: 'hy4flash-free', name: 'Hy4 flash', freeQuota: { status: 'low', remainPercent: 19, resetAt: now + 90 * 60 * 1000 } }] } },
  });
  assert.equal(fallback.section.hidden, false);
  assert.match(fallback.body.innerHTML, /剩余 19%/);
  assert.equal(fallback.headReset.textContent, '约 1 小时 30 分后重置', '宿主 freeQuota 的官方 resetAt 同样实时显示');
  assert.equal(fallback.headReset.hidden, false, '免费额度官方刷新时刻显示在右上角');
  assert.equal(fallback.body.innerHTML.includes('后重置'), false, '进度条行不再重复显示重置时间');
  assert.equal(fallback.sandbox.conversationUsage.quotaHasRows, true);

  const empty = renderPopoverQuota({ models: [], bridge: null });
  assert.equal(empty.section.hidden, true, '没有额度数据就整块收起');
  assert.equal(empty.body.innerHTML, '');
  assert.equal(empty.headReset.hidden, true, '没有数据时右上角重置时间收起');
  assert.equal(empty.headReset.textContent, '');
  assert.equal(empty.sandbox.conversationUsage.quotaHasRows, false);
});

test('目录里没有当前模型记录时仍出一行，提示用完一天后才有额度', () => {
  const { body, section } = renderPopoverQuota({
    models: [],
    bridge: null,
    official: { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' },
  });
  assert.equal(section.hidden, false, '当前模型这一行不能凭空消失');
  assert.match(body.innerHTML, /DeepSeek-V4\.1-Flash/);
  assert.match(body.innerHTML, /该模型额度需使用一天后达到限额后估算/);
  assert.equal(body.innerHTML.includes('%'), false, '没有数据就不给百分比');
});

test('小窗额度不显示账户积分，只有每行的剩余与提示', () => {
  const models = () => [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 60, resetAt: 0, status: 'normal' }];
  const official = { modelId: 'hy4flash-free', modelName: 'Hy4 flash' };
  const rendered = renderPopoverQuota({
    account: { credits: 1234.5, todayCredits: 88.8 },
    official,
    models: models(),
  });
  assert.equal(rendered.body.innerHTML.includes('积分'), false, '账户读数不再进小窗');
  assert.match(rendered.body.innerHTML, /剩余 60%/);
  assert.equal(injectSource.includes('usageModelQuotaAccountText'), false, '账户读数函数要整段删掉');
  assert.equal(injectSource.includes('wbs-session-usage-quota-account'), false, '表头账户节点与样式要一起删掉');
});

test('显隐关掉后整块收起，设置模式里保留置灰形态', () => {
  const models = () => [{ id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', remainPercent: 60, resetAt: 0, status: 'normal' }];
  const official = { modelId: 'hy4flash-free', modelName: 'Hy4 flash' };
  const off = renderPopoverQuota({ models: models(), official, placement: { quota: 'off' } });
  assert.equal(off.section.hidden, true);
  assert.notEqual(off.body.innerHTML, '', '数据在，只是整块收起');
  const configuring = renderPopoverQuota({ models: models(), official, placement: { quota: 'off' }, configuring: true });
  assert.equal(configuring.section.hidden, false, '设置模式要能看到刚关掉的那一块');
  const on = renderPopoverQuota({ models: models(), official });
  assert.equal(on.section.hidden, false);
});

test('小窗额度模块在注册、排序、显隐与渲染链路上都登记了', () => {
  assert.match(injectSource, /var quotaSection = el\('div', 'wbs-session-usage-quota'\)/, '要创建额度模块节点');
  assert.match(injectSource, /var modulePairs = \[\['context', hero\], \['model', modelSection\], \['quota', quotaSection\], \['controls', controls\]\]/, '设置模式拖动排序要带上额度块');
  assert.match(injectSource, /readUsageOrder\(USAGE_MODULE_ORDER_KEY, \['context', 'model', 'quota', 'controls'\]\)/, '排序白名单要认 quota');
  assert.match(injectSource, /WBS_USAGE_MODULES = \[[\s\S]{0,400}\{ key: 'quota', label: '模型额度'/, '显示内容要能收起额度块');
  assert.match(injectSource, /var WBS_USAGE_WINDOW_MODULES = \['context', 'models', 'quota', 'contextSlider', 'thinkingSlider'\]/, '额度块算小窗内容，影响空态判定');
  assert.match(injectSource, /renderUsageModelSelector\(popover, metrics\.official\);[\s\S]{0,80}renderUsagePopoverQuota\(metrics\.official\);/, '每次小窗重绘都要带上额度');
  assert.match(injectSource, /quotaPlace: \{ store: 'wbs-usage-place-quota'/, '显隐落点要落盘');
  assert.match(injectSource, /quota\.hidden = \(quotaOff \|\| conversationUsage\.quotaHasRows === false\) && !configuring;/, '显隐与数据两重驱动');
});

test('额度块样式自带隐藏、单行降级与窄窗收口', () => {
  const rule = (selector) => {
    const start = injectSource.indexOf(`\n    '${selector}{`);
    assert.notEqual(start, -1, `缺少样式 ${selector}`);
    return injectSource.slice(start, injectSource.indexOf('}', start));
  };
  assert.match(rule('.wbs-session-usage-popover .wbs-session-usage-quota[hidden]'), /display:none/, '关掉后必须真的消失');
  assert.match(rule('.wbs-session-usage-quota.is-compact .wbs-model-quota-foot'), /display:none/, '高度不够时收掉进度条与重置时间');
  assert.match(rule('.wbs-session-usage-quota.is-compact .wbs-model-quota-row:nth-child(n+2)'), /display:none/, '单行降级只留当前模型');
  assert.match(injectSource, /applyUsageOverlayBudget\(state\) \{[\s\S]{0,1400}quota\.classList\.add\('is-compact'\)/, '高度预算要能触发单行降级');
  assert.match(injectSource, /@container wbs-usage \(max-width:196px\)\{[\s\S]{0,1400}wbs-session-usage-quota \.wbs-model-quota-badge\{display:none\}/, '极窄窗把免费标记让给模型名');
  assert.match(rule('.wbs-session-usage-quota.is-compact .wbs-session-usage-quota-reset'), /display:none/, '高度不够时右上角重置时间一并收起');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-quota \.wbs-session-usage-quota-reset\{display:none\}/, '窄窗隐藏右上角重置时间');
});

test('小窗额度不再显示「模型额度」字样，重置时间固定在卡片右上角', () => {
  assert.doesNotMatch(injectSource, /wbs-session-usage-quota-label/, '标题行不再渲染模型额度标签节点与样式');
  assert.doesNotMatch(injectSource, /'模型额度'\)\)/, '额度区不插入模型额度标签');
  const headResetRule = (injectSource.match(/'\.wbs-session-usage-quota-reset\{[^']*'/) || [''])[0];
  assert.ok(headResetRule, '右上角重置时间样式必须存在');
  assert.match(headResetRule, /margin-left:auto/, '靠右对齐到标题行右上角');
  assert.match(headResetRule, /white-space:nowrap/, '重置时间不换行');
  assert.match(headResetRule, /font-variant-numeric:tabular-nums/, '等宽数字刷新不跳动');
  assert.match(injectSource, /var quotaReset = el\('span', 'wbs-session-usage-quota-reset'\);\s*quotaReset\.hidden = true;\s*quotaHead\.appendChild\(quotaReset\);/, '重置时间节点挂在标题行上');
  assert.match(injectSource, /usageModelQuotaRowHtml\(row, now, row\.isCurrent \? 'is-current' : '', convert, \{ resetToHead: true \}\)/, '小窗渲染时把重置时间挪出进度条行');
});

test('模型下拉的额度灯按剩余百分比分五档', () => {
  const lights = quotaLights([
    { id: 'ok-model', name: 'OK', remainPercent: 80 },
    { id: 'half-model', name: 'Half', remainPercent: 50 },
    { id: 'warn-model', name: 'Warn', remainPercent: 10 },
    { id: 'low-model', name: 'Low', remainPercent: 9 },
    { id: 'out-model', name: 'Out', remainPercent: 0 },
    { id: 'none-model', name: 'None' },
    { id: 'cap-model', name: 'Cap', limitResetAt: now + 60 * 1000, limitReason: 6004 },
    { id: 'busy-model', name: 'Busy', limitResetAt: now + 60 * 1000, limitReason: 6000 },
  ]);
  assert.equal(lights.kind('ok-model'), 'ok', '高于 50% 是绿灯');
  assert.equal(lights.kind('half-model'), 'warn', '正好 50% 不算充足');
  assert.equal(lights.kind('warn-model'), 'warn', '10% 还是黄灯');
  assert.equal(lights.kind('low-model'), 'low', '1% 到 9% 是实心红灯');
  assert.equal(lights.kind('out-model'), 'out', '0% 是空心红环');
  assert.equal(lights.kind('none-model'), 'off', '没限额也没估算就是灰灯');
  assert.equal(lights.kind('cap-model'), 'out', '6004 还没有估值时按 0 算耗尽红环');
  assert.equal(lights.kind('busy-model'), 'off', '6000 只是请求太频繁，不点亮额度灯');
  assert.equal(lights.kind('missing-model'), 'off');
  assert.equal(lights.label('ok-model'), '额度充足');
  assert.equal(lights.label('half-model'), '额度偏低');
  assert.equal(lights.label('low-model'), '额度紧张');
  assert.equal(lights.label('out-model'), '额度已耗尽');
  assert.equal(lights.label('none-model'), '额度未估算');
});

test('额度灯挂在模型行上，额度刷新后菜单签名会重绘', () => {
  assert.match(injectSource, /var lightKind = usageModelQuotaLightFor\(entry\.item\.id\);/, '每行都按模型 id 取灯色');
  assert.match(injectSource, /el\('span', 'wbs-usage-model-light is-' \+ lightKind\)/, '灯节点带档位类名');
  assert.match(injectSource, /pick\.appendChild\(light\);/, '每行都带额度灯，选中行也一样');
  assert.match(injectSource, /sigParts\.push\(entry\.item\.id \+ ':' \+ entry\.count \+ ':' \+ \(entry\.removed \? 1 : 0\) \+ ':' \+ usageModelQuotaLightFor\(entry\.item\.id\)\)/, '灯色与使用次数进菜单签名');
  assert.match(injectSource, /\.wbs-usage-model-light\{flex:0 0 auto;width:8px;height:8px;border-radius:50%/, '8px 圆点');
  assert.match(injectSource, /\.wbs-usage-model-light\.is-ok\{background:var\(--wbs-usage-success,#4fae76\)/, '绿灯用成功色并自带兜底色');
  assert.match(injectSource, /\.wbs-usage-model-light\.is-warn\{background:var\(--wbs-usage-warning,#d4a843\)/, '黄灯用警告色并自带兜底色');
  assert.match(injectSource, /\.wbs-usage-model-light\.is-low\{background:var\(--wbs-usage-danger,#d96b62\)/, '红灯用危险色并自带兜底色');
  assert.match(injectSource, /\.wbs-usage-model-light\.is-out\{background:transparent/, '耗尽灯是透明底的空心环');
  assert.match(injectSource, /\.wbs-usage-model-light\.is-off\{background:transparent/, '灰灯只是空心点');
});

test('额度灯有同色柔光与换色过渡，灰档不发光', () => {
  const rule = (selector) => {
    const start = injectSource.indexOf(`    '.${selector}{`);
    assert.notEqual(start, -1, `缺少样式 ${selector}`);
    return injectSource.slice(start, injectSource.indexOf("',", start));
  };
  assert.match(rule('wbs-usage-model-light'), /transition:background \.18s/, '额度刷新换色时平滑过渡');
  assert.match(rule('wbs-usage-model-light.is-ok'), /box-shadow:0 0 0 2px color-mix\(in srgb,var\(--wbs-usage-success,#4fae76\) 18%,transparent\)/, '绿灯有同色柔光，不占布局');
  assert.match(rule('wbs-usage-model-light.is-warn'), /box-shadow:0 0 0 2px color-mix\(in srgb,var\(--wbs-usage-warning,#d4a843\) 20%,transparent\)/, '黄灯有同色柔光');
  assert.match(rule('wbs-usage-model-light.is-low'), /box-shadow:0 0 0 2px color-mix\(in srgb,var\(--wbs-usage-danger,#d96b62\) 22%,transparent\)/, '红灯有同色柔光');
  const out = rule('wbs-usage-model-light.is-out');
  assert.match(out, /background:transparent/, '耗尽灯不填色，是空心');
  assert.match(out, /box-shadow:inset 0 0 0 1\.5px var\(--wbs-usage-danger,#d96b62\)/, '耗尽灯描红环，用危险色并自带兜底色');
  assert.match(rule('wbs-usage-model-light.is-ok'), /inset 0 0 0 1px rgba\(255,255,255,\.14\)/, '灯面加一圈内描边，深浅底都立体');
  const off = rule('wbs-usage-model-light.is-off');
  assert.match(off, /box-shadow:inset 0 0 0 1px/, '灰档仍是空心点');
  assert.doesNotMatch(off, /0 0 0 2px/, '灰档不发光');
});

test('菜单挂 body 时把额度灯三档颜色一起复制，否则绿灯透明看不见', () => {
  const vars = injectSource.slice(
    injectSource.indexOf('function positionUsageModelMenu('),
    injectSource.indexOf('var rect = trigger.getBoundingClientRect();'),
  );
  assert.match(vars, /'--wbs-usage-success', '--wbs-usage-warning', '--wbs-usage-danger'/, '成功、警告、危险三色跟菜单变量一起走');
  assert.match(vars, /menu\.style\.setProperty\(vars\[v\]/, '逐项复制到菜单节点');
});

// 悬浮浮层：类名与结构必须和账号页「积分明细」浮层逐字一致，
// 样式不另起一套，改的是同一组规则。
function quotaTipSandbox() {
  const mounted = [];
  const sandbox = {
    esc: (value) => String(value),
    wbsTranslateString: (value) => value,
    WBS_LANGUAGE: 'zh',
    el: (tag, cls) => ({
      tagName: String(tag).toUpperCase(),
      className: cls,
      id: '',
      hidden: true,
      innerHTML: '',
      style: {},
      attrs: {},
      isConnected: true,
      setAttribute(name, value) { this.attrs[name] = value; },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 306, bottom: 100, width: 306, height: 100 }),
    }),
    mountPersistentOverlay: (node) => { mounted.push(node); },
    document: { querySelector: () => null },
    window: { innerWidth: 1440, innerHeight: 900 },
    conversationUsage: {},
  };
  vm.createContext(sandbox);
  for (const marker of [
    'function usageQuotaTipNode(',
    'function usageQuotaTipHtml(',
    'function positionUsageQuotaTip(',
    'function hideUsageQuotaTip(',
    'function usageQuotaRowAtPointer(',
    'function syncUsageQuotaTip(',
    'function showUsageQuotaTip(',
  ]) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  return { sandbox, mounted };
}

function quotaTipRow(attrs) {
  return {
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    getBoundingClientRect: () => ({ left: 900, top: 400, right: 1040, bottom: 430, width: 140, height: 30 }),
  };
}

test('额度行悬浮浮层与积分明细用同一组类名，只给剩余积分与 token 两个数', () => {
  const { sandbox, mounted } = quotaTipSandbox();
  const row = quotaTipRow({
    'data-wbs-quota-credit': '剩余约 7.14 积分',
    'data-wbs-quota-token': '约 333.1K token',
  });
  sandbox.showUsageQuotaTip(row);
  const tip = sandbox.conversationUsage.quotaTip;
  assert.equal(tip.className, 'wbs-status-popover wbs-daily-popover is-credit is-passive', '类名与积分明细浮层逐字一致');
  assert.match(
    injectSource,
    /popup\.className = 'wbs-status-popover wbs-daily-popover is-' \+ kind \+ \(kind === 'credit' \? ' is-passive' : ''\)/,
    '积分明细浮层用的就是这组类名',
  );
  assert.equal(mounted.length, 1, '走持久浮层通道挂到 body，主题变量与积分明细同源');
  assert.equal(tip.hidden, false);
  assert.match(
    tip.innerHTML,
    /<div class="wbs-credit-tip-value"><i class="credit"><\/i><b>剩余约 7\.14 积分<\/b><span>约 333\.1K token<\/span><\/div>/,
    '两个数排在同一行',
  );
  assert.doesNotMatch(tip.innerHTML, /wbs-daily-manual/, '不再拆成两行');
  assert.doesNotMatch(tip.innerHTML, /wbs-daily-popover-head/, '不重复模型名与免费额度');
  assert.doesNotMatch(tip.innerHTML, /剩余 \d+%/, '百分比小窗里看得到，浮层不重复');

  const html = tip.innerHTML;
  sandbox.showUsageQuotaTip(row);
  assert.equal(tip.innerHTML, html, '同一行再次悬浮不重绘');
  sandbox.hideUsageQuotaTip();
  assert.equal(tip.hidden, true);
  assert.equal(sandbox.conversationUsage.quotaTipRow, null);
});

test('没有换算时直接收起，不弹空壳；没有 token 比值只给积分一行', () => {
  const { sandbox, mounted } = quotaTipSandbox();
  sandbox.showUsageQuotaTip(quotaTipRow({}));
  assert.equal(sandbox.conversationUsage.quotaTip, undefined, '没有换算就不创建浮层');
  assert.equal(mounted.length, 0);

  sandbox.showUsageQuotaTip(quotaTipRow({ 'data-wbs-quota-credit': '剩余约 300.00 积分' }));
  const html = sandbox.conversationUsage.quotaTip.innerHTML;
  assert.match(html, /<b>剩余约 300\.00 积分<\/b>/);
  assert.match(html, /<span>未知<\/span>/, '缺 token 时浮层也给第二段「未知」');
});

// 直接跑定位函数：与上下文明细网格同一口径，贴小窗外侧而不是压在行上方。
function quotaTipPosition(popRect, rowRect, tipRect, view) {
  const sandbox = {
    conversationUsage: { popover: { getBoundingClientRect: () => popRect } },
    Math, Number, window: view,
  };
  vm.createContext(sandbox);
  vm.runInContext(functionBlock('function positionUsageQuotaTip('), sandbox);
  const tip = {
    getBoundingClientRect: () => tipRect,
    style: {},
  };
  const row = { getBoundingClientRect: () => rowRect };
  sandbox.positionUsageQuotaTip(tip, row);
  return tip.style;
}

test('额度浮层贴小窗外侧显示，不盖住小窗、不固定在行上方', () => {
  const view = { innerWidth: 1440, innerHeight: 900 };
  // 小窗在右侧：左侧空间足够，浮层应贴到小窗左缘外侧。
  const pop = { left: 1120, top: 120, right: 1360, bottom: 700 };
  const row = { left: 1140, top: 400, right: 1340, bottom: 430 };
  const tip = { width: 306, height: 100 };
  const left = quotaTipPosition(pop, row, tip, view);
  assert.equal(left.left, (1120 - 10 - 306) + 'px', '贴小窗左侧，留 10px 间距');
  assert.equal(left.top, '400px', '纵向对齐悬浮的额度行');
  assert.ok(parseInt(left.left, 10) + tip.width <= pop.left, '浮层完全落在小窗外侧，不压住小窗');

  // 左侧放不下时翻到右侧。
  const popLeft = { left: 40, top: 120, right: 280, bottom: 700 };
  const rowLeft = { left: 60, top: 400, right: 260, bottom: 430 };
  const right = quotaTipPosition(popLeft, rowLeft, tip, view);
  assert.equal(right.left, (280 + 10) + 'px', '左侧不够就贴小窗右侧');
  assert.ok(parseInt(right.left, 10) >= popLeft.right, '右侧浮层同样不压住小窗');

  // 两侧都放不下：夹回视口，不出屏。
  const wide = { width: 1200, height: 100 };
  const squeezed = { left: 120, top: 120, right: 1320, bottom: 700 };
  const clamped = quotaTipPosition(squeezed, row, wide, view);
  assert.ok(parseInt(clamped.left, 10) >= 8, '夹回后左边不出视口');
  assert.ok(parseInt(clamped.left, 10) + wide.width <= 1440 - 8, '夹回后右边不出视口');
});

test('指针离开额度行后浮层立刻收起，判定以命中测试为准', () => {
  const { sandbox } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-credit': '剩余约 7.14 积分' });
  sandbox.conversationUsage.quotaPointer = { x: 10, y: 10 };
  sandbox.document.elementFromPoint = () => ({ closest: (sel) => (sel === '.wbs-model-quota-row' ? row : null) });
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, false, '指针还在行上就出浮层');

  sandbox.document.elementFromPoint = () => ({ closest: () => null });
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true, '指针离开行就收');
  assert.equal(sandbox.conversationUsage.quotaTipRow, null);

  sandbox.conversationUsage.quotaPointer = null;
  sandbox.syncUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true, '指针离开小窗后同样收');
});

test('悬浮即出、离开即收，全程不需要点击', () => {
  assert.match(
    injectSource,
    /listen\(quotaSection, 'mouseover', function \(event\) \{[\s\S]{0,200}closest\('\.wbs-model-quota-row'\)[\s\S]{0,80}showUsageQuotaTip\(row\)/,
    '悬浮整行任意位置都能唤起',
  );
  assert.match(
    injectSource,
    /listen\(quotaSection, 'mouseout', function \(\) \{\s*\n\s*if \(conversationUsage\.quotaTipRow\) syncUsageQuotaTip\(\);/,
    '离开额度行按命中测试重新判定，行重绘不会把离开事件带走',
  );
  assert.match(
    injectSource,
    /listen\(document, 'mousemove', function \(event\) \{[\s\S]{0,160}conversationUsage\.quotaPointer = \{ x: event\.clientX, y: event\.clientY \};[\s\S]{0,120}syncUsageQuotaTip\(\);/,
    '指针坐标挂在 document 上自己记一份，并在坐标更新后重新判定一次',
  );
  assert.match(
    injectSource,
    /listen\(popover, 'mouseleave', function \(\) \{\s*\n\s*conversationUsage\.quotaPointer = null;\s*\n\s*hideUsageQuotaTip\(\);/,
    '离开小窗即收',
  );
  assert.match(
    injectSource,
    /var hit = document\.elementFromPoint\(point\.x, point\.y\);/,
    '判定用命中测试，不依赖 :hover 与事件冒泡',
  );
  assert.match(
    injectSource,
    /if \(conversationUsage\.quotaTipRow \|\| conversationUsage\.quotaPointer\) syncUsageQuotaTip\(\);/,
    '行重绘后重新命中一次，指针已移开就收',
  );
  assert.match(injectSource, /closeUsageModelMenu\(\);\s*\n\s*hideUsageQuotaTip\(\);/, '小窗收起时浮层一并消失');
  assert.doesNotMatch(injectSource, /wbs-model-quota-row[\s\S]{0,80}addEventListener\('click'/, '额度行没有任何点击才能触发的分支');
});

test('进入设置模式额度浮层与模型菜单、占用网格一样收起，设置期间悬浮也不再弹出', () => {
  // 真实故障：进入设置只关模型菜单与占用网格，额度行的悬浮浮层没有 configuring 门禁，
  // 拖模块或换样式时指针扫过额度行就弹出浮层，盖住设置操作区。
  assert.match(
    injectSource,
    /if \(on\) \{\s*closeUsageModelMenu\(\);\s*hideUsageContextGrid\(\);[\s\S]{0,160}conversationUsage\.quotaPointer = null;\s*hideUsageQuotaTip\(\);\s*\}/,
    '进入设置时三个 body 级浮层一并收起，并清掉指针记录',
  );
  const { sandbox } = quotaTipSandbox();
  const row = quotaTipRow({ 'data-wbs-quota-credit': '剩余约 7.14 积分' });
  sandbox.conversationUsage.configuring = true;
  sandbox.showUsageQuotaTip(row);
  assert.equal(sandbox.conversationUsage.quotaTip, undefined, '设置模式下悬浮额度行连浮层都不创建');
  assert.ok(!sandbox.conversationUsage.quotaTipRow, '设置模式下不记录悬浮行');

  sandbox.conversationUsage.configuring = false;
  sandbox.showUsageQuotaTip(row);
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, false, '普通模式仍照常悬浮显示，不被误伤');

  // 退出设置后指针残留也不能在没重新悬浮时自行点亮：隐藏方向无需门禁。
  sandbox.conversationUsage.configuring = true;
  sandbox.hideUsageQuotaTip();
  assert.equal(sandbox.conversationUsage.quotaTip.hidden, true, '设置模式下收起浮层照常生效');
});

