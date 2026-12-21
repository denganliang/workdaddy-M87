'use strict';

// 模型列表的元信息契约：倍率只认官方、折扣按时间窗口算、次数只排序不上表。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daddyUiCss = fs.readFileSync(path.join(root, 'scripts', 'daddy-ui.css'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function loadMeta() {
  const start = injectSource.indexOf('function usageModelCatalogEntry(modelId, modelName) {');
  const end = injectSource.indexOf('function usageMessageModelCell(');
  assert.ok(start > 0 && end > start, '模型元信息段落必须保持独立边界');
  const sandbox = {
    conversationUsage: {},
    modelQuotaOfficial: { models: [] },
    WBS_LANGUAGE: 'zh',
    document: { querySelectorAll() { return []; } },
    window: {
      getComputedStyle() { return { backgroundColor: '#ffffff' }; },
      localStorage: (() => {
        const map = new Map();
        return {
          getItem: (key) => (map.has(key) ? map.get(key) : null),
          setItem: (key, value) => { map.set(key, String(value)); },
          removeItem: (key) => { map.delete(key); },
        };
      })(),
    },
    usageNumber(value) {
      const num = Number(value);
      return Number.isFinite(num) ? num : 0;
    },
    el(tag, className, text) {
      return { tagName: tag, className: className || '', textContent: text || '', children: [], attributes: {},
        appendChild(child) { this.children.push(child); return child; },
        setAttribute(key, value) { this.attributes[key] = value; },
        classList: { add() {}, remove() {}, toggle() {} } };
    },
    formatUsageTokens(value) { return String(value); },
    formatUsageCredit(value) { return String(value); },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(start, end) + '\nthis.__api = {' +
      'usageDiscountState, usageClockText, usageDiscountFlip, usageReferenceRate, usageModelRowInfo, usageMessageModels,' +
      'usageFiniteRate, usageRateFromObject, usageModelRateText, usageScanOfficialModelMeta, usageNormalizeModelName,' +
      'usageIconMarkup, usageIconFromOption, usageModelIconHtml, usageOptionIcon, usageOptionById,' +
      'usageStripIconColorVars, usageModelIconFor, usageCachedIcon, usageRememberIcon};' +
      'this.__api.setCatalog = function (models) { modelQuotaOfficial.models = models; };' +
      'this.__usage = conversationUsage;' +
      'this.__setNow = function (ms) { Date.now = function () { return ms; }; };',
    sandbox,
    { filename: 'usage-model-meta.extracted.js' },
  );
  sandbox.__api.setNow = sandbox.__setNow;
  sandbox.__api.ctx = sandbox.__usage;
  return sandbox.__api;
}

const api = loadMeta();
// vm 上下文有自己的 Date 内建，必须从沙箱内部改时间。
const setNow = (ms) => api.setNow(ms);
// 2026-12-10 是周四，用本地时间构造，避免依赖机器时区偏移。
const thursdayAt = (hour, minute) => new Date(2026, 11, 10, hour, minute || 0, 0).getTime();

test('倍率只当倍率用：0–100 之间才算，token 数与余额不会被误读', () => {
  assert.equal(api.usageFiniteRate('0.11'), 0.11);
  assert.equal(api.usageFiniteRate(0), 0);
  assert.equal(api.usageFiniteRate(128000), null, 'token 数不是倍率');
  assert.equal(api.usageFiniteRate(-1), null);
  assert.equal(api.usageFiniteRate('abc'), null);
  // 官方目录字段名不稳定：credits / multiplier / ratio 都要认，且能进一层容器找。
  assert.equal(api.usageRateFromObject({ credits: '0.79' }, 0), 0.79);
  assert.equal(api.usageRateFromObject({ multiplier: 1.62 }, 0), 1.62);
  assert.equal(api.usageRateFromObject({ pricing: { ratio: 0.25 } }, 0), 0.25);
  assert.equal(api.usageRateFromObject({ name: 'x', tokens: 999 }, 0), null);
});

test('DeepSeek 夜间折扣：工作日高峰原价，其余 5 折并给出翻转时刻', () => {
  const peak = api.usageDiscountState('deepseek-v4-flash', 'DeepSeek-V4.1-Flash', thursdayAt(10, 0));
  assert.equal(peak.active, false, '工作日 10:00 是原价时段');
  assert.equal(peak.ratio, 0.5, '非高峰按 5 折');
  assert.equal(new Date(peak.until).getHours(), 12, '12:00 进入折扣期');

  const lunch = api.usageDiscountState('deepseek-v4-flash', 'DeepSeek-V4.1-Flash', thursdayAt(13, 0));
  assert.equal(lunch.active, true, '午休属于折扣期');
  assert.equal(new Date(lunch.until).getHours(), 14, '14:00 退出折扣期');

  const night = api.usageDiscountState('deepseek-v4-flash', 'DeepSeek-V4.1-Flash', thursdayAt(22, 30));
  assert.equal(night.active, true, '夜间在折扣期内');
  assert.ok(night.until - thursdayAt(22, 30) > 10 * 3600000, '要一直折扣到下一个工作日 09:00');
});

test('周末的翻面点在周一 09:00：不能编一个「现在 + 24 小时」', () => {
  // 真实故障：周六 09:02 卡片写着「还有 23 小时 59 分 结束」，而且一分钟都不减。
  // 根因是旧探测只往前看 25 小时，探不到周一 09:00（差 47 小时 58 分）就退回
  // 「现在 + 24 小时」，而这个假时刻每分钟重算一次，倒计时于是永远停在 23:59。
  const saturday = new Date(2026, 11, 12, 9, 2, 0).getTime();
  const state = api.usageDiscountState('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', saturday);
  assert.equal(state.active, true, '官方口径：周末全天按 5 折扣费');
  const until = new Date(state.until);
  assert.equal(until.getDay(), 1, '翻面点是周一');
  assert.equal(until.getHours(), 9, '09:00 进入原价');
  assert.equal(until.getMinutes(), 0);
  const hours = (state.until - saturday) / 3600000;
  assert.ok(hours > 47 && hours < 49, `跨周末要算到 47 小时 58 分，实际 ${hours.toFixed(2)} 小时`);
  assert.equal(api.usageClockText(state.until, saturday), '后天 09:00', '界面直接写钟点（周六看周一是后天）');
});

test('起止时刻写成钟点：今天 / 明天 / 后天 / 周X', () => {
  const base = new Date(2026, 11, 12, 9, 2, 0).getTime(); // 周六
  assert.equal(api.usageClockText(new Date(2026, 11, 12, 12, 0).getTime(), base), '今天 12:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 13, 8, 0).getTime(), base), '明天 08:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 14, 9, 0).getTime(), base), '后天 09:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 15, 9, 0).getTime(), base), '周二 09:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 15, 9, 5).getTime(), base), '周二 09:05', '分钟补零');
});

test('GLM 夜间折扣：23:00–08:00，比例未知时绝不编造折后倍率', () => {
  const late = api.usageDiscountState('glm-5.2', 'GLM-5.2', thursdayAt(23, 30));
  assert.equal(late.active, true, '23:00 之后进入夜间折扣');
  assert.equal(late.ratio, null, '官方没给比例就不猜');
  assert.equal(new Date(late.until).getHours(), 8, '08:00 结束');

  const noon = api.usageDiscountState('glm-5.2', 'GLM-5.2', thursdayAt(12, 0));
  assert.equal(noon.active, false);
  assert.equal(new Date(noon.until).getHours(), 23, '23:00 开始折扣');
});

test('折扣窗口最多看 8 天，探不到边界就不给时刻（绝不编 24 小时）', () => {
  const always = { key: 'always', test: /always/, ratio: 0.5, window() { return { active: true, ratio: 0.5 }; } };
  assert.equal(api.usageDiscountFlip(always, new Date(2026, 11, 12, 9, 2, 0)), 0,
    '永远在折扣里的规则没有翻转点，返回 0 让界面直说「折扣中」');
  const deepseek = { key: 'deepseek', test: /deepseek/, ratio: 0.5, window(date) {
    const day = date.getDay();
    const hour = date.getHours() + date.getMinutes() / 60;
    const peak = day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
    return { active: !peak, ratio: 0.5 };
  } };
  const saturday = new Date(2026, 11, 12, 9, 2, 0);
  assert.equal(api.usageDiscountFlip(deepseek, saturday), new Date(2026, 11, 14, 9, 0, 0).getTime(),
    '周六的下一处翻转点是周一 09:00，必须逐分钟收敛到确切那一分钟');
});

test('折扣期倍率按折后价显示，非折扣期保持原价并标注进入时刻', () => {
  {
    setNow(thursdayAt(13, 0));
    const active = api.usageModelRowInfo({ modelId: 'deepseek-v4-flash', modelName: 'DeepSeek-V4.1-Flash' });
    assert.equal(active.originalRate, 0.06, '原价来自参考表（读不到官方字段时）');
    assert.equal(active.rate, 0.03, '折扣期按 5 折算');
    assert.equal(active.tag, '夜间折扣');
    assert.equal(active.note, '已按 50% 计价 今天 14:00 结束', '结束时刻是钟点，不是倒计时');

    setNow(thursdayAt(10, 0));
    const idle = api.usageModelRowInfo({ modelId: 'deepseek-v4-flash', modelName: 'DeepSeek-V4.1-Flash' });
    assert.equal(idle.rate, 0.06, '原价时段不折叠');
    assert.equal(idle.note, '预计 今天 12:00 起 50% 折扣', '进入时刻同样写钟点');
  }
});

test('免费模型挂免费额度角标、倍率写 ×0.00，不再挂折扣角标与倒计时；其它模型照旧', () => {
  setNow(thursdayAt(13, 0));
  // 官方目录倍率为 0 的免费模型 标签只写「免费额度」，倍率按 ×0.00 显示。
  api.ctx.modelMeta = {
    'deepseek-free': { at: Number.MAX_SAFE_INTEGER, value: { rate: 0, discount: false, discountLabel: '' } },
  };
  const free = api.usageModelRowInfo({ modelId: 'deepseek-free', modelName: 'DeepSeek-V4.1-Flash' });
  assert.equal(free.rate, 0, '免费模型倍率保持 0');
  assert.equal(api.usageModelRateText(free.meta, { rate: free.rate }), '×0.00', '免费模型倍率写 ×0.00');
  assert.equal(free.tag, '免费额度', '免费模型挂免费额度角标');
  assert.equal(free.note, '', '免费模型不显示折扣时间说明');
  assert.equal(free.discount, null, '折扣态一并清掉，倍率不再标折扣色');
  // 参考表兜底为 0 的模型同样是免费额度角标。
  const referenceFree = api.usageModelRowInfo({ modelId: 'hy4-local', modelName: 'HY4' });
  assert.equal(referenceFree.rate, 0);
  assert.equal(referenceFree.tag, '免费额度');
  assert.equal(referenceFree.note, '');
  // 要付积分的模型照旧保留角标与时间说明。
  const paid = api.usageModelRowInfo({ modelId: 'deepseek-v4-flash', modelName: 'DeepSeek-V4.1-Flash' });
  assert.equal(paid.tag, '夜间折扣');
  assert.ok(paid.note, '非免费模型照旧给时间说明');
});

test('折扣角标与时间说明同一行盒对齐，时间不换到角标下面', () => {
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-meta\s*\{[\s\S]{0,160}flex-wrap:\s*nowrap;/, '时间始终贴在角标右侧');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-meta\s*\{[\s\S]{0,220}align-items:\s*flex-start;[\s\S]{0,120}line-height:\s*16px;/, '角标与时间顶部对齐、共用 16px 行盒');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-tag\s*\{[\s\S]{0,520}line-height:\s*14px;/, '角标文字行高与 16px 行盒对齐');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-note\s*\{[\s\S]{0,260}line-height:\s*16px;/, '时间说明同为 16px 行高');
});

test('模型表按真实对话次数排序，调用次数挂在模型名下方第二行且不占独立列', () => {
  const models = api.usageMessageModels({
    models: [
      { modelId: 'a', modelName: 'A', calls: 2, tokens: 900 },
      { modelId: 'b', modelName: 'B', calls: 18, tokens: 400 },
      { modelId: 'c', modelName: 'C', calls: 9, tokens: 1200 },
    ],
  });
  assert.deepEqual(models.map((item) => item.modelId), ['b', 'c', 'a'], '用得最多的排最前');
  assert.doesNotMatch(injectSource.slice(injectSource.indexOf('function usageMessageModelTable('),
    injectSource.indexOf('function buildUsageMessageCard(')), /'次数'/, '表头仍不单占一列次数');
  assert.match(injectSource, /function usageModelCallsText\(count\) \{[\s\S]{0,140}?wbsTranslateString\('调用 \{n\} 次', WBS_LANGUAGE\)/,
    '调用次数文案走翻译模板');
  assert.match(injectSource, /var meta = el\('div', 'wbs-message-usage-model-meta'\);[\s\S]{0,260}?wbs-message-usage-model-calls[\s\S]{0,520}?wbs-message-usage-model-tag[\s\S]{0,520}?wbs-message-usage-model-note/,
    '模型名下方依次是调用次数、折扣角标与折扣倒计时');
  assert.match(injectSource, /var sessionHead = el\('div', 'wbs-message-usage-session-head'\);[\s\S]{0,420}?data-wbs-session-rounds/,
    '共 N 轮挂在会话指标标题行右端');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-calls\s*\{[\s\S]{0,240}?/, '调用次数徽标样式在消息卡内');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-rounds\s*\{/, '共 N 轮胶囊样式在消息卡内');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-meta\s*\{[\s\S]{0,120}grid-column:\s*2 \/ -1;/,
    '折扣/次数信息独占第二行，不挤进名称列');
});

test('模型名完整显示，表头与数据行共用固定列宽', () => {
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-row\s*\{[\s\S]{0,400}grid-template-columns:\s*18px minmax\(0, 1fr\) 50px 64px 54px;/,
    '图标 / 名称 / 倍率 / Token / 积分五列定宽');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-title\s*\{[\s\S]{0,200}overflow-wrap:\s*break-word/,
    '长模型名按词折行显示，不省略也不逐字拆开');
  assert.match(injectSource, /usageModelIconHtml\(usageModelIconFor\(option, modelId\), modelName, modelId\)/,
    '每行都带图标，先读本页模型目录，读不到回落到跨文档缓存');
  assert.match(injectSource, /function usageModelIconFor\(option, modelId\)[\s\S]{0,220}usageCachedIcon\(modelId \|\| \(option && option\.id\)\)/,
    '本页没有宿主目录时（编辑器窗口只有浮层面板）必须读缓存');
  assert.match(injectSource, /function usageIconMarkup\(node, depth\)/, 'React 图标元素能序列化成静态 SVG');
});

test('模型下拉行保留图标、完整名称、额度灯、倍率、活动标签与删除恢复按钮，不再铺倒计时文字', () => {
  const row = injectSource.slice(
    injectSource.indexOf('function usageModelMenuRow('),
    injectSource.indexOf('function renderUsageModelMenu('),
  );
  assert.match(row, /var body = el\('span', 'wbs-usage-model-pick-body'\);/, '名称与标签同处一行容器');
  assert.doesNotMatch(row, /nameNode\.title = name;/, '列表行在悬浮浮层里，不再挂原生提示');
  assert.doesNotMatch(row, /note\.title = info\.note;/, '模型选择列表不再挂倒计时');
  assert.doesNotMatch(row, /wbs-usage-model-pick-note/, '模型选择列表去除「预计…」倒计时说明行');
  assert.match(row, /wbs-usage-model-pick-tag/, '夜间折扣/限时免费等标签仍保留');
  assert.match(row, /if \(info\.tag\) \{[\s\S]{0,220}?wbs-usage-model-pick-tag/);
  assert.match(row, /wbs-usage-model-light is-' \+ lightKind/, '每行都带额度灯，选中行也一样');
  assert.match(row, /usageModelRateText/, '保留积分倍率');
  assert.match(row, /data-usage-model-del/, '每行右侧有删除按钮');
  assert.match(row, /data-usage-model-add/, '已删除分组里的行有恢复按钮');
  assert.doesNotMatch(row, /wbs-usage-model-check/, '选中态只用高亮，不再放对勾');
  assert.match(injectSource, /\.wbs-usage-model-row:hover\{background:color-mix/, '悬浮行有底色反馈');
  assert.match(injectSource, /\.wbs-usage-model-row\.is-active\{background:color-mix/, '选中行整行高亮');
  assert.match(injectSource, /\.wbs-usage-model-pick-body\{flex:1 1 auto;display:flex;flex-direction:row;align-items:center;gap:6px/, '标签与名称并排同一行');
  assert.match(injectSource, /\.wbs-usage-model-pick-name\{[^']*overflow:hidden;text-overflow:ellipsis;white-space:nowrap/, '名称单行显示，过长才省略');
  assert.match(injectSource, /\.wbs-usage-model-pick-tag\{[^']*display:inline-flex[^']*height:17px[^']*border-radius:999px/, '标签是紧凑胶囊样式');
  assert.match(injectSource, /\.wbs-usage-model-row\{display:flex;align-items:center;gap:2px;min-height:30px/, '行高统一收紧到 30px 档');
  assert.match(injectSource, /\.wbs-usage-model-pick\{[^']*min-height:28px;padding:3px 6px/, '行内边距与高度收紧');
  assert.match(injectSource, /\.wbs-usage-model-pick-rate\{[^']*display:inline-flex;align-items:center;height:17px;padding:0 6px;border-radius:999px[^']*color:var\(--wbs-usage-accent-ink,var\(--wbs-usage-accent/, '倍率是主题强调色标签胶囊');
  assert.match(injectSource, /'--wbs-usage-accent', '--wbs-usage-accent-ink', '--wbs-usage-accent-soft',/, '外侧菜单同步主题强调色变量，标签颜色跟主题走');
});

test('活动标签区分夜间折扣与限时免费，免费模型无活动时仍挂免费额度', () => {
  setNow(thursdayAt(13, 0));
  api.setCatalog([
    { id: 'promo-time', name: '限时免费模型', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'promo-night', name: '夜间活动模型', promotions: [{ zh: '夜间折扣', en: 'Off-peak discount' }] },
    { id: 'free-with-promo', name: '免费活动模型', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'badge-time', name: '徽标限时模型', badges: [{ label: '限时免费', color: '#FF0000' }] },
    { id: 'badge-night', name: '徽标夜间模型', badges: [{ label: '夜间折扣', color: '#1E90FF' }] },
  ]);
  const timeFree = api.usageModelRowInfo({ modelId: 'promo-time', modelName: '限时免费模型' });
  assert.equal(timeFree.tag, '限时免费', '官方活动写限时免费就挂限时免费标签');
  const nightPromo = api.usageModelRowInfo({ modelId: 'promo-night', modelName: '夜间活动模型' });
  assert.equal(nightPromo.tag, '夜间折扣', '官方活动写夜间折扣就挂夜间折扣标签');
  assert.equal(api.usageModelRowInfo({ modelId: 'badge-time', modelName: '徽标限时模型' }).tag, '限时免费',
    '官方模型 tags 的 badge:限时免费 直接挂限时免费标签');
  assert.equal(api.usageModelRowInfo({ modelId: 'badge-night', modelName: '徽标夜间模型' }).tag, '夜间折扣',
    '官方模型 tags 的 badge:夜间折扣 直接挂夜间折扣标签');
  assert.equal(api.usageModelRowInfo({ modelId: 'deepseek-v4-flash', modelName: 'DeepSeek-V4.1-Flash' }).tag, '夜间折扣',
    '本地夜间折扣规则同样挂夜间折扣标签');
  // 倍率为 0 的免费模型遇到限时免费活动时，标签优先显示活动口径「限时免费」。
  api.ctx.modelMeta = {
    'free-with-promo': { at: Number.MAX_SAFE_INTEGER, value: { rate: 0, discount: false, discountLabel: '' } },
  };
  const freePromo = api.usageModelRowInfo({ modelId: 'free-with-promo', modelName: '免费活动模型' });
  assert.equal(freePromo.tag, '限时免费', '免费模型有活动时显示限时免费而非泛称免费额度');
  api.setCatalog([]);
});

test('模型列表可选：官方通道缺失时回落到宿主 model.onChange', () => {
  assert.match(injectSource, /function usageSwitchModelTo\(nextId\) \{/, '切模型有统一入口');
  assert.match(injectSource, /if \(official && typeof official\.onModelChange === 'function'\) \{[\s\S]{0,120}official\.onModelChange\(nextId\);/,
    '优先走官方包装好的通道');
  assert.match(injectSource, /var bridge = usageProviderBridge\(\);/, '官方通道缺失时读宿主 provider');
  assert.match(injectSource, /model\.onChange\(\{ id: String\(nextId\), isThinking: isThinking, reasoningEffort: effort \}\);/, '回落通道也带思考档位');
  assert.match(injectSource, /var switched = usageSwitchModelTo\(nextModelId\);/, '点击行就用统一入口切换');
  assert.match(injectSource, /if \(switched\) \{[\s\S]{0,120}syncUsageOfficialViews\(120\)/, '切换成功才补重绘');
});

test('模型列表按 id 去重，并按使用次数降序、同次数保持官方顺序', () => {
  const choices = injectSource.slice(
    injectSource.indexOf('function usageModelChoices('),
    injectSource.indexOf('// 切模型只走宿主真实通道'),
  );
  assert.match(choices, /var seen = Object\.create\(null\);/, '按 id 去重，重复项不再出现');
  assert.match(choices, /if \(seen\[idText\]\) continue;/, '同一模型只保留一条');
  assert.match(choices, /count: usageNumber\(saved\.counts\[idText\]\)/, '读每个模型的选择次数');
  assert.match(choices, /visible\.sort\(function \(a, b\) \{ return \(b\.count - a\.count\) \|\| \(a\.index - b\.index\); \}\);/, '次数多的排前面，同次数保持官方顺序');
  assert.match(choices, /removed: all\.filter\(function \(entry\) \{ return entry\.removed; \}\)/, '删掉的模型进「已删除」分组');
  assert.match(injectSource, /var USAGE_MODEL_STATE_KEY = 'wbs-usage-model-state-v1';/, '次数与删除状态本地持久化');
  assert.match(injectSource, /counts\[id\] = usageNumber\(saved\.counts\[id\]\) \+ 1;/, '同一会话换模型记一次使用');
});

// 直接跑 readUsageModelState / writeUsageModelState / usageModelChoices 本体，
// 用真实 localStorage 替身断言排序与删除结果，而不是只看源码里的词。
test('模型列表真实执行：次数降序、同次数保持官方顺序、删除后可恢复', () => {
  const start = injectSource.indexOf("var USAGE_MODEL_STATE_KEY = 'wbs-usage-model-state-v1';");
  const end = injectSource.indexOf('// ── 按模型记住上下文窗口与思考强度 ──');
  assert.ok(start > 0 && end > start, '模型状态段落边界必须保持独立');
  const store = new Map();
  const sandbox = {
    Object, Array, JSON, String, Number, isFinite,
    usageNumber(value) {
      const num = Number(value);
      return Number.isFinite(num) ? num : 0;
    },
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(start, end) +
      '\nthis.readState = readUsageModelState; this.writeState = writeUsageModelState; this.choices = usageModelChoices;',
    sandbox,
  );
  const options = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
    { id: 'a', name: 'A 重复' },
    { id: 'c', name: 'C' },
    { id: 'd', name: 'D' },
  ];
  const state = sandbox.readState();
  state.counts = { b: 3, c: 1, d: 1 };
  state.removed = { c: 1 };
  sandbox.writeState(state);
  const ids = (list) => Array.from(list, (entry) => entry.item.id).join(',');
  const result = sandbox.choices(options);
  assert.equal(ids(result.visible), 'b,d,a', '次数多的在前，同次数按官方顺序，重复 id 只留一条');
  assert.equal(ids(result.removed), 'c', '删掉的模型从可见列表移出');
  assert.equal(result.visible[0].count, 3, '排序用的次数带在结果里');
  const restored = sandbox.readState();
  delete restored.removed.c;
  sandbox.writeState(restored);
  assert.equal(ids(sandbox.choices(options).visible), 'b,c,d,a', '恢复后按原次数插回');
});

test('没有倍率的模型不会把下拉菜单渲染带崩', () => {
  // 真实故障：宿主只认「免费/无倍率」的模型，info.rate 是 null，
  // 旧实现在 usageModelRateText 里直接 null.toFixed(3) 抛 TypeError；
  // 整张菜单的行渲染中断，只剩一个没定位的 div 挂在 body 末尾（跑到视口外），
  // 表现就是「点模型选择毫无反应」。倍率缺失时必须只返回空串。
  assert.equal(api.usageModelRateText(null, { rate: null }), '', 'null 倍率不出文案');
  assert.equal(api.usageModelRateText(null, { rate: undefined }), '', 'undefined 倍率不出文案');
  assert.equal(api.usageModelRateText(null, { rate: '' }), '', '空串倍率不出文案');
  assert.equal(api.usageModelRateText(null, { rate: 'abc' }), '', '非数字倍率不出文案');
  assert.equal(api.usageModelRateText(null, { rate: 0 }), '×0.00', '倍率 0 写 ×0.00');
  assert.equal(api.usageModelRateText(null, { rate: 0.06 }), '×0.06', '小数倍率照常显示');
  assert.equal(api.usageModelRateText(null, { rate: 2 }), '×2', '整数倍率不带小数点');
  // 菜单定位放在 finally 里：任何一行出错都不该让菜单停在「已展开但没坐标」的状态。
  assert.match(injectSource, /try \{[\s\S]{0,1600}usageModelMenuRow\(entry, entry\.item\.id === activeId, false\)[\s\S]{0,600}finally \{\s*positionUsageModelMenu\(\);/,
    '行渲染异常也要定位菜单');
});

// 真实执行菜单渲染与按钮切换：已删除模型默认收起，点按钮展开，再点收起，重开菜单恢复默认。
test('已删除模型分组默认收起，点击按钮展开，再次点击收起，重新打开菜单恢复默认收起', () => {
  const start = injectSource.indexOf('function closeUsageModelMenu() {');
  const end = injectSource.indexOf('function positionUsageModelMenu() {');
  assert.ok(start > 0 && end > start, '模型菜单渲染段落必须保持独立边界');

  function makeNode(tag, className, text) {
    const node = {
      tagName: String(tag || '').toUpperCase(),
      className: className || '',
      innerHTML: '',
      hidden: false,
      attributes: {},
      children: [],
      parentNode: null,
      _text: text === undefined ? '' : String(text),
      setAttribute(key, value) { this.attributes[key] = String(value); },
      getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; },
      removeAttribute(key) { delete this.attributes[key]; },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      classList: { add() {}, remove() {}, toggle() {} },
    };
    Object.defineProperty(node, 'textContent', {
      get() { return this._text; },
      set(value) { this._text = String(value); this.children.length = 0; },
    });
    return node;
  }

  const menu = makeNode('div', 'wbs-usage-model-menu');
  const trigger = {
    attributes: {},
    setAttribute(key, value) { this.attributes[key] = String(value); },
  };
  const state = {
    modelMenu: menu,
    modelOfficial: { modelId: 'a', modelOptions: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }] },
    modelRemovedOpen: false,
    modelMenuHoverOpen: false,
    popover: { querySelector(selector) { return selector === '.wbs-session-usage-model-trigger' ? trigger : null; } },
  };
  let positionCalls = 0;
  const sandbox = {
    conversationUsage: state,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    document: { createElement(tag) { return makeNode(tag); } },
    el(tag, cls, text) {
      const node = makeNode(tag, cls);
      if (text !== undefined) node.textContent = String(text);
      return node;
    },
    usageModelChoices() {
      return {
        visible: [{ item: { id: 'a', name: 'A' }, count: 3, removed: false }],
        removed: [
          { item: { id: 'b', name: 'B' }, count: 0, removed: true },
          { item: { id: 'c', name: 'C' }, count: 0, removed: true },
        ],
        counts: {},
      };
    },
    usageModelRowInfo() {
      return { icon: '<svg></svg>', tag: '', rate: 0.5, meta: null, rateSource: 'official', discount: null };
    },
    usageModelRateText() { return '×0.5'; },
    usagePopoverQuotaKey() { return ''; },
    usageModelQuotaRefresh() {},
    usageIcon(name) { return '<svg class="lucide lucide-' + name + '"></svg>'; },
    positionUsageModelMenu() { positionCalls++; },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(start, end) +
      '\nthis.__api = { renderUsageModelMenu, toggleUsageModelRemoved, openUsageModelMenu, closeUsageModelMenu };',
    sandbox,
    { filename: 'usage-model-menu.extracted.js' },
  );
  const api = sandbox.__api;
  const hasClass = (node, name) => String(node.className || '').split(/\s+/).includes(name);
  const classes = () => menu.children.map((child) => (hasClass(child, 'wbs-usage-model-group') ? 'wbs-usage-model-group' : 'wbs-usage-model-row'));
  const addButtons = () => menu.children
    .filter((child) => hasClass(child, 'wbs-usage-model-row'))
    .map((row) => row.children[1] && row.children[1].attributes['data-usage-model-add'])
    .filter(Boolean);
  const groupButton = () => menu.children.find((child) => hasClass(child, 'wbs-usage-model-group'));

  api.openUsageModelMenu(true);
  assert.equal(menu.hidden, false, '菜单打开');
  assert.deepEqual(classes(), ['wbs-usage-model-row', 'wbs-usage-model-group'],
    '默认只渲染未删除模型与已删除按钮，不渲染已删除模型行');
  assert.deepEqual(addButtons(), [], '收起时不出现已删除模型行');
  let group = groupButton();
  assert.equal(group.tagName, 'BUTTON', '已删除分组是一个按钮');
  assert.equal(group.type, 'button', '按钮不触发提交');
  assert.equal(group.attributes['data-usage-model-removed-toggle'], '1', '按钮带切换标记');
  assert.equal(group.attributes['aria-expanded'], 'false', '默认 aria-expanded 为 false');
  assert.deepEqual(group.children.map((child) => child.textContent), ['', '已删除', '2'], '按钮显示名称与已删除数量');
  assert.match(group.children[0].innerHTML, /lucide-chevron-down/, '按钮带下拉箭头');
  assert.equal(menu.children[0].children[0].attributes['data-usage-model-pick'], 'a', '未删除模型行照常显示');
  assert.equal(menu.children[0].children[1].attributes['data-usage-model-del'], 'a', '未删除模型仍可删除');

  api.toggleUsageModelRemoved();
  assert.equal(state.modelRemovedOpen, true, '点击后展开');
  assert.deepEqual(classes(), ['wbs-usage-model-row', 'wbs-usage-model-group', 'wbs-usage-model-row', 'wbs-usage-model-row'],
    '展开后已删除模型行排在按钮下方');
  assert.deepEqual(addButtons(), ['b', 'c'], '展开后显示全部已删除模型');
  assert.equal(groupButton().attributes['aria-expanded'], 'true', '展开后 aria-expanded 为 true');
  assert.equal(menu.children[0].children[0].attributes['data-usage-model-pick'], 'a', '展开不改变未删除模型行');

  api.toggleUsageModelRemoved();
  assert.equal(state.modelRemovedOpen, false, '再次点击收起');
  assert.deepEqual(classes(), ['wbs-usage-model-row', 'wbs-usage-model-group'], '收起后已删除模型行隐藏');
  assert.equal(groupButton().attributes['aria-expanded'], 'false', '收起后 aria-expanded 为 false');
  assert.deepEqual(addButtons(), [], '收起后不再渲染已删除模型');

  api.toggleUsageModelRemoved();
  api.closeUsageModelMenu();
  api.openUsageModelMenu(true);
  assert.equal(state.modelRemovedOpen, false, '重新打开菜单恢复默认收起');
  assert.deepEqual(classes(), ['wbs-usage-model-row', 'wbs-usage-model-group'], '重新打开后只显示按钮');
  assert.ok(positionCalls >= 4, '每次重建菜单都重新定位');
  assert.match(injectSource, /var removedToggle = event\.target\.closest\('\[data-usage-model-removed-toggle\]'\);[\s\S]{0,120}toggleUsageModelRemoved\(\);/,
    '点击已删除分组按钮切换展开收起');
  assert.match(injectSource, /\.wbs-usage-model-group\[aria-expanded="true"\] \.wbs-usage-model-group-caret\{transform:rotate\(180deg\)\}/,
    '展开时箭头翻转');
});

test('下拉菜单参考官方拉长宽度，名称标签单行不拆字', () => {
  // 参考官方列表：菜单从 300px 档拉长到 360–440px，名称与活动标签并排一行，行高统一。
  assert.match(injectSource, /var width = Math\.min\(Math\.max\(360, Math\.round\(triggerRect\.width\) \+ 140\), 440, Math\.max\(220, vw - 24\)\);/,
    '菜单最小 360px、上限 440px，且比触发条更宽');
  assert.doesNotMatch(injectSource, /\.wbs-usage-model-pick-(?:name|note)\{[^}]*overflow-wrap:anywhere/,
    'anywhere 会把英文型号逐字拆开');
  assert.match(injectSource, /\.wbs-usage-model-pick-name\{[^}]*overflow:hidden;text-overflow:ellipsis;white-space:nowrap/,
    '名称与标签同行，不折行');
  const menuBlock = /\.wbs-usage-model-menu\.wbs-usage-model-menu \{[\s\S]*?\n\}/.exec(daddyUiCss);
  assert.ok(menuBlock, 'daddy-ui.css 保持模型菜单外框样式');
  assert.match(menuBlock[0], /padding:\s*4px;/, '菜单外框收紧到 4px 内边距');
  // 和小窗外的上下文明细网格同一定位口径：先贴小窗左右外沿，不盖住小窗。
  assert.match(injectSource, /if \(popoverRect\.left - gap - width >= margin\) left = popoverRect\.left - gap - width;/,
    '优先贴小窗左侧外沿');
  assert.match(injectSource, /else if \(popoverRect\.right \+ gap \+ width <= vw - margin\) left = popoverRect\.right \+ gap;/,
    '其次贴小窗右侧外沿');
});

test('模型图标取自宿主目录的 icon 字段，不再等官方下拉展开后去抓 DOM', () => {
  // 真实故障：图标来源是「官方下拉里第一个 svg」。那一行里通常还有选中对勾
  // （lucide-check 24×24），于是 Hy4 / Kimi 这些行的图标变成一枚大对勾，
  // 而官方下拉压根没展开过的模型（MiniMax、GLM…）只能退回首字母牌。
  // 现在改为读宿主 provider 里每个模型自带的 icon（React 元素），自己序列化。
  const scan = injectSource.slice(
    injectSource.indexOf('function usageScanOfficialModelMeta('),
    injectSource.indexOf('function usageModelMeta('),
  );
  assert.doesNotMatch(scan, /querySelector\('svg'\)/, '下拉里抓到的 svg 往往是对勾，不再采信');
  assert.doesNotMatch(scan, /meta\.icon/, 'DOM 扫描只负责倍率与折扣标签');

  const svg = { type: 'svg', props: {
    width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
    children: { type: 'path', props: { d: 'M0 0h16v16H0z', fillRule: 'evenodd', fillOpacity: 0.9 } },
  } };
  const markup = api.usageIconMarkup(svg, 0);
  assert.match(markup, /^<svg width="16" height="16" viewBox="0 0 16 16"/, 'viewBox 原样保留，不能写成 view-box');
  assert.match(markup, /<path d="M0 0h16v16H0z" fill-rule="evenodd" fill-opacity="0.9">/, 'camelCase 属性转成 SVG 连字符写法');

  // 品牌图标组件都是普通函数组件；memo / forwardRef / class 三种包装也都要能拆开。
  function DeepSeekIcon() { return svg; }
  assert.match(api.usageIconMarkup({ type: DeepSeekIcon, props: {} }, 0), /^<svg/,
    '函数组件直接调用后序列化');
  assert.match(api.usageIconMarkup({ type: { type: DeepSeekIcon }, props: {} }, 0), /^<svg/,
    'memo 包一层要往里拆');
  assert.match(api.usageIconMarkup({ type: { render(props, ref) { return svg; } }, props: {} }, 0), /^<svg/,
    'forwardRef 走 render(props, ref)');
  function Cls(props) { this.props = props; }
  Cls.prototype.isReactComponent = true;
  Cls.prototype.render = function () { return svg; };
  assert.match(api.usageIconMarkup({ type: Cls, props: {} }, 0), /^<svg/, 'class 组件 new 出来再取 render()');

  // 只放行 SVG 那一小撮标签与属性：别把宿主任意字符串原样 innerHTML 进页面。
  assert.equal(api.usageIconMarkup({ type: 'script', props: { children: 'alert(1)' } }, 0), '',
    '未知标签一律丢弃');
  assert.doesNotMatch(api.usageIconMarkup({ type: 'path', props: { d: 'M0 0', onclick: 'alert(1)' } }, 0), /onclick/,
    '事件处理属性不进 SVG');
});

test('图标三种来源：官方 CDN 图片、file:// 安装目录图片、内联 SVG；都没有才退首字母', () => {
  const fromUrl = api.usageIconFromOption({ id: 'fast-model', icon: { type: {}, props: { url: 'https://download.codebuddy.cn/model-icon/wb-fast.svg' } } });
  assert.equal(fromUrl && fromUrl.type, 'img', 'ModelIcon 带 url 时直接用图片，不必序列化');
  assert.equal(fromUrl && fromUrl.src, 'https://download.codebuddy.cn/model-icon/wb-fast.svg');

  // Kimi 的图标组件渲染出来是一个 <img src="file://…/assets/kimi-*.svg">，
  // 只认 https 会把这条路径丢掉，于是 Kimi 又变成一个 K。
  const fromFile = api.usageIconFromOption({ id: 'kimi-k3.1-pro', icon: { type: function KimiIcon() {
    return { type: 'img', props: { src: 'file:///E:/WorkBuddy/versions/5.13.0/resources/app.asar/renderer/assets/kimi-DiLyRSiJ.svg', alt: 'Kimi', width: 16 } };
  }, props: {} } });
  assert.equal(fromFile && fromFile.type, 'img');
  assert.ok(fromFile.src.startsWith('file:///') && /kimi-[A-Za-z0-9]+\.svg$/.test(fromFile.src),
    '安装目录里的图标也要能显示');

  assert.equal(api.usageIconFromOption({ id: 'evil', icon: { type: {}, props: { url: 'javascript:alert(1)' } } }), null,
    '非图片协议不当图标用');

  assert.match(api.usageModelIconHtml({ type: 'svg', markup: '<svg viewBox="0 0 16 16"></svg>' }, 'GLM-5.4', 'glm-5.4'),
    /^<i class="wbs-message-usage-model-icon is-svg"><svg /, 'SVG 图标包一层 is-svg');
  assert.equal(api.usageModelIconHtml({ type: 'img', src: 'file:///a.svg' }, 'X', 'x'),
    '<img class="wbs-message-usage-model-icon" src="file:///a.svg" alt="" loading="lazy">',
    '图片图标直接出 img');
  // wb-fast / wb-balanced / wb-primary 是 currentColor 单色 SVG：当 <img> 加载时 SVG 是
  // 独立文档，currentColor 解析成黑色，深色主题下就是一排黑图标。必须改走 mask 才能
  // 跟随所在行的文字色。
  const masked = api.usageModelIconHtml({ type: 'img', src: 'https://download.codebuddy.cn/model-icon/wb-fast.svg' }, '快速', 'wb-fast');
  assert.match(masked, /class="wbs-message-usage-model-icon is-mask"/, '单色档位图标走遮罩');
  assert.match(masked, /--wbs-icon-mask:url\(&quot;https:\/\/download\.codebuddy\.cn\/model-icon\/wb-fast\.svg&quot;\)/,
    '遮罩地址写成自定义属性');
  assert.doesNotMatch(masked, /<img/, '不要再出 img，否则 currentColor 还是黑的');
  // Step 的 favicon 是 #fff 加多色方块的品牌图，遮罩会把它压成单色，必须仍走 img。
  assert.match(api.usageModelIconHtml({ type: 'img', src: 'https://download.codebuddy.cn/codebuddy/ide/model-icons/stepfun-favicon.svg' }, 'Step-5', 'step-5'),
    /^<img /, '彩色品牌图标仍走图片');
  // 遮罩规则本身：颜色必须取 currentColor，不然深色主题还是黑的。
  assert.match(injectSource, /\.wbs-message-usage-model-icon\.is-mask\{[^}]*background-color:currentColor/,
    '遮罩图标用 currentColor 上色');
  assert.match(injectSource, /\.wbs-message-usage-model-icon\.is-mask\{[^}]*mask-image:var\(--wbs-icon-mask\)/,
    '遮罩图标把 SVG 当地遮罩');
  assert.match(api.usageModelIconHtml(null, 'Space-Bunny', 'space-bunny'), />S<\/i>$/,
    '目录里没有图标才退回首字母牌');
});

test('自建模型借用同名标准模型的品牌标，不会一个鲸鱼一个方块', () => {
  // 用户自建的第三方模型（custom-local:kimi-k3.1-pro）宿主只给通用方块图标；
  // 同名的标准模型就在同一个列表里，两行并排时图标不一致很难看。
  const kimi = { type: function KimiIcon() {
    return { type: 'img', props: { src: 'file:///assets/kimi.svg' } };
  }, props: {} };
  const cube = function DefaultCustomIcon() {
    return { type: 'svg', props: { viewBox: '0 0 16 16', children: { type: 'path', props: { d: 'M0 0h4v4H0z' } } } };
  };
  api.ctx.rawModelOptions = [
    { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', icon: kimi },
    { id: 'custom-local:kimi-k3.1-pro', name: 'Kimi · kimi-k3.1-pro', icon: { type: cube, props: {} } },
    { id: 'custom-local:no-such-model', name: '未知模型', icon: { type: cube, props: {} } },
  ];
  const borrowed = api.usageOptionIcon(api.ctx.rawModelOptions[1]);
  assert.equal(borrowed && borrowed.type, 'img', '同名的标准模型有品牌标就借过来');
  assert.equal(borrowed && borrowed.src, 'file:///assets/kimi.svg');
  const lonely = api.usageOptionIcon(api.ctx.rawModelOptions[2]);
  assert.equal(lonely && lonely.type, 'svg', '找不到同名标准模型时保留宿主给的通用图标');
  api.ctx.rawModelOptions = [];
});

test('模型目录的 credits 就是官方倍率，写成 x0.35 也要认', () => {
  assert.equal(api.usageFiniteRate('x0.35'), 0.35);
  assert.equal(api.usageFiniteRate('×1.62'), 1.62, '全角乘号同样认');
  assert.equal(api.usageFiniteRate(' x 0.06 '), 0.06);
  assert.equal(api.usageFiniteRate('xabc'), null, '带字母的仍不是倍率');
  assert.equal(api.usageFiniteRate('x128000'), null, 'token 数不会因为带 x 就被当成倍率');

  api.ctx.rawModelOptions = [{ id: 'minimax-m4-catalog', name: 'MiniMax-M4', credits: 'x0.35', icon: null }];
  const info = api.usageModelRowInfo({ modelId: 'minimax-m4-catalog', modelName: 'MiniMax-M4' });
  assert.equal(info.rate, 0.35, '读不到官方下拉时用目录里的 credits');
  assert.equal(info.rateSource, 'official', '目录字段仍是官方口径，不标「参考」');
  assert.equal(api.usageOptionById('minimax-m4-catalog').name, 'MiniMax-M4', '按 id 能回查目录对象');
  api.ctx.rawModelOptions = [];
});

test('图标颜色不绑宿主变量，深色浅色都跟随所在行文字色', () => {
  // 宿主图标组件把颜色写成 style="color: var(--cb-color-text-primary)"。这份标记
  // 一旦被搬进另一个窗口（编辑器窗口只有浮层面板），变量不存在，color 是无值，
  // svg 的 currentColor 退回初始黑，深色主题下整排模型图标看不见。
  const themed = api.usageStripIconColorVars(
    '<svg width="14" height="14" style="color: var(--cb-color-text-primary)"><path fill="currentColor" d="M0 0h8v8H0z"/></svg>');
  assert.doesNotMatch(themed, /color:\s*var\(/, '带主题变量的颜色声明必须去掉');
  assert.doesNotMatch(themed, /style=""/, '去掉后不留空 style');
  assert.match(themed, /<svg width="14" height="14"/, '宽高等其余属性保持原样');
  assert.match(themed, /fill="currentColor"/, 'currentColor 保留，由面板文字色决定');

  const mixed = api.usageStripIconColorVars('<svg style="color:var(--x);width:16px"></svg>');
  assert.match(mixed, /style="width:16px"/, '同一 style 里的非颜色声明要留下');
  const literal = api.usageStripIconColorVars('<svg style="color:#ffffff"></svg>');
  assert.match(literal, /style="color:#ffffff"/, '硬编码品牌色不动');

  const html = api.usageModelIconHtml({ type: 'svg', markup: '<svg style="color: var(--cb-color-text-primary)"></svg>' }, 'Deepseek', 'deepseek');
  assert.doesNotMatch(html, /--cb-color-text-primary/, '渲染数据里不再残留宿主变量');
});

test('读不到宿主目录的窗口用跨文档缓存补图标', () => {
  const markup = '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M0 0h4v4H0z"/></svg>';
  api.usageRememberIcon('deepseek-v4.1-flash', { type: 'svg', markup });
  api.ctx.iconCache = null;
  const cached = api.usageCachedIcon('deepseek-v4.1-flash');
  assert.equal(cached && cached.type, 'svg', '缓存按模型 id 取回');
  assert.equal(cached && cached.markup, markup, '缓存里的 svg 标记原样取回');
  assert.equal(api.usageCachedIcon('never-seen'), null, '没见过的模型不编造图标');
  const viaModel = api.usageModelIconFor(null, 'deepseek-v4.1-flash');
  assert.equal(viaModel && viaModel.markup, markup, '没有目录对象时模型行仍能拿到缓存图标');
  assert.equal(api.usageModelIconFor(null, 'never-seen'), null, '缓存也没有才退回首字母牌');
  assert.match(api.usageModelIconHtml(api.usageModelIconFor(null, 'deepseek-v4.1-flash'), 'Deepseek', 'deepseek-v4.1-flash'),
    /is-svg/, '缓存图标走同一套 svg 渲染');

  api.usageRememberIcon('bad-shape', { type: 'script', src: 'javascript:alert(1)' });
  assert.equal(api.usageCachedIcon('bad-shape'), null, '缓存只接受 img/svg 两种形状');

  for (let i = 0; i < 130; i++) api.usageRememberIcon('bulk-' + i, { type: 'img', src: 'https://x/model-icon/bulk-' + i + '.png' });
  const ids = Object.keys(api.ctx.iconCache.icons);
  assert.equal(ids.length, 120, '缓存条数封顶，避免 localStorage 无界增长');
  assert.ok(ids.includes('bulk-129'), '保留最近写入的条目');
  assert.ok(!ids.includes('bulk-0'), '最早写入的条目被淘汰');
  api.ctx.iconCache = null;
});

test('daddy 小窗模型名左侧复用选择列表同款图标，深浅主题都跟随文字色', () => {
  // 小窗那一行以前只有纯文本模型名，展开列表每一行都有图标。现在两边共用
  // usageModelIconFor + usageModelIconHtml，不复制第二份序列化与主题变量处理。
  const start = injectSource.indexOf('    function renderUsageModelSelector(popover, official) {');
  const end = injectSource.indexOf('    // 官方选择器/开关改完之后回读一次', start);
  assert.ok(start > 0 && end > start, '模型选择渲染函数必须可切片');
  const sandbox = {
    conversationUsage: api.ctx,
    wbsUsagePlacement() { return ''; },
    closeUsageModelMenu() {},
    noteUsageModelChange() {},
    renderUsageModelMenu() {},
    usageModelIconFor: api.usageModelIconFor,
    usageModelIconHtml: api.usageModelIconHtml,
    usageModelRowInfo(item) {
      return {
        icon: api.usageModelIconHtml(api.usageModelIconFor(item.option || null, item.modelId), item.modelName, item.modelId),
        tag: item.modelId === 'daddy-hy4' ? '限时免费' : '',
      };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__render = renderUsageModelSelector;', sandbox);
  const render = sandbox.__render;

  const glyph = { innerHTML: '' };
  const nameNode = { textContent: '' };
  const tagNode = { textContent: '', hidden: false, attrs: {}, setAttribute(key, value) { this.attrs[key] = value; } };
  const trigger = {
    attrs: {},
    classList: { toggle() {} },
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; },
    querySelector(selector) {
      if (selector === '.wbs-session-usage-model-glyph') return glyph;
      if (selector === '.wbs-session-usage-model-name') return nameNode;
      if (selector === '.wbs-session-usage-model-tag') return tagNode;
      return null;
    },
  };
  const section = { hidden: false, querySelector() { return trigger; } };
  const popover = { querySelector() { return section; } };
  const withOption = (id, name, icon) => ({
    modelId: id,
    modelName: name,
    modelOptions: [{ id, name, option: { id, name, icon } }],
  });

  // 内联 SVG：宿主把颜色写成 var(--cb-color-text-primary)，搬进小窗后必须剥掉，
  // 让 currentColor 跟随小窗行内文字色，深色浅色都能看见。
  const hy4Icon = { type: function Hy4Icon() {
    return { type: 'svg', props: {
      viewBox: '0 0 16 16',
      style: 'color: var(--cb-color-text-primary);width:16px',
      children: { type: 'path', props: { d: 'M0 0h8v8H0z', fill: 'currentColor' } },
    } };
  }, props: {} };
  api.ctx.rawModelOptions = [{ id: 'daddy-hy4', name: 'Hy4 flash', icon: hy4Icon }];
  api.ctx.iconCache = null;
  render(popover, withOption('daddy-hy4', 'Hy4 flash', hy4Icon));
  assert.equal(nameNode.textContent, 'Hy4 flash', '模型名照旧写入');
  assert.match(glyph.innerHTML, /^<i class="wbs-message-usage-model-icon is-svg">/, '小窗模型名左侧渲染列表同款图标');
  assert.match(glyph.innerHTML, /fill="currentColor"/, '图标保留 currentColor 跟随文字色');
  assert.doesNotMatch(glyph.innerHTML, /--cb-color-text-primary/, '不残留宿主主题变量');
  assert.equal(tagNode.textContent, '限时免费', '活动标签与列表同一来源 usageModelRowInfo');
  assert.equal(tagNode.hidden, false, '有活动时标签展开');
  assert.equal(tagNode.attrs['data-wbs-model-tag'], 'daddy-hy4', '标签带上模型 id，与列表一致');
  assert.equal(trigger.attrs['aria-expanded'], 'false', '图标不干扰触发器状态');

  // 单色档位图标仍走 mask + currentColor；彩色品牌图仍走 img；都没有退首字母牌。
  const fastIcon = { type: {}, props: { url: 'https://download.codebuddy.cn/model-icon/wb-fast.svg' } };
  api.ctx.rawModelOptions = [{ id: 'daddy-fast', name: '快速', icon: fastIcon }];
  render(popover, withOption('daddy-fast', '快速', fastIcon));
  assert.match(glyph.innerHTML, /class="wbs-message-usage-model-icon is-mask"/, '单色档位图标走遮罩');
  assert.equal(tagNode.hidden, true, '没有活动标签时收起，不留空胶囊');
  api.ctx.rawModelOptions = [];
  api.ctx.iconCache = null;
  render(popover, withOption('daddy-custom', 'Custom', null));
  assert.match(glyph.innerHTML, /class="wbs-message-usage-model-icon is-letter">C<\/i>/, '没有图标退首字母牌');
  api.ctx.rawModelOptions = [];

  const markup = injectSource.slice(
    injectSource.indexOf("        var modelTrigger = el('div', 'wbs-session-usage-model-trigger');"),
    injectSource.indexOf('        popover.appendChild(modelSection);'),
  );
  assert.match(markup, /modelTrigger\.appendChild\(modelGlyph\);/, '触发器内建图标节点');
  assert.ok(markup.indexOf('appendChild(modelGlyph)') < markup.indexOf("appendChild(el('span', 'wbs-session-usage-model-name'"),
    '图标节点排在模型名前面');
  assert.ok(markup.indexOf("appendChild(el('span', 'wbs-session-usage-model-name'") < markup.indexOf('appendChild(modelTag)'),
    '活动标签节点排在模型名后面');
  assert.match(injectSource.slice(start, end), /usageModelRowInfo\(\{ modelId: currentId, modelName: name \|\| currentId, option: currentOption \}\)/,
    '图标与标签共用列表那一行的唯一来源');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-model-glyph \{[\s\S]*?flex: 0 0 16px/,
    '图标固定 16px，不挤压名称');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-model-glyph \.wbs-message-usage-model-icon\.is-letter \{[\s\S]*?background: color-mix\(/,
    '首字母牌用主题色，不写死浅色底');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-model-name \{[\s\S]*?flex: 0 1 auto/,
    '名称不撑满，标签紧跟其后');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-model-tag \{[\s\S]*?border-radius: 999px[\s\S]*?var\(--wbs-ui-accent\)/,
    '活动标签是列表同款胶囊且跟随浮层主题变量');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-model-tag\[hidden\] \{[\s\S]*?display: none/,
    '无活动时标签真正收起');
});
