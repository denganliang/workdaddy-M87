'use strict';

// 用量图表增强契约：
//   1. 按模型堆叠必须先补齐空桶，日期轴不能跳过没有调用的日子；
//   2. 日/周/月三种粒度共用同一份 dailyBreakdown，周以周一为起点；
//   3. 模型超过 6 个时其余并入「其他」，序列上限 7 个；
//   4. 区间外的历史记录不得凭空多出一列；
//   5. 热力图支持最近一年与按周粒度，保留期要覆盖 366 天。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const tokenStatsSource = fs.readFileSync(path.join(root, 'scripts/token-stats.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function heatApi() {
  const start = injectSource.indexOf('function tokenDaysFromStats');
  const end = injectSource.indexOf('function heatCellDetailText');
  assert.ok(start > 0 && end > start, '热力图纯函数必须保持在同一段');
  const sandbox = { module: { exports: {} }, Object, Array, String, Number, Math, JSON, Date, isFinite };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__heat = { tokenDaysFromStats, usageHeatmapData, usageHeatmapWeeksData, usageHeatLevel };', sandbox, { filename: 'usage-heat.extracted.js' });
  return sandbox.__heat;
}

function stackApi() {
  const start = injectSource.indexOf('function usageStackBuckets');
  const end = injectSource.indexOf('function conversationUsageHeadline');
  assert.ok(start > 0 && end > start, '堆叠整形与用量聚合必须保持在同一段');
  const sandbox = { module: { exports: {} }, Object, Array, String, Number, Math, JSON, Date, isFinite };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__stack = { usageStackBuckets };', sandbox, { filename: 'usage-stack.extracted.js' });
  return sandbox.__stack;
}

const days = [
  { title: '2026-12-01', label: '12-01' },
  { title: '2026-12-02', label: '12-02' },
  { title: '2026-12-03', label: '12-03' },
  { title: '2026-12-04', label: '12-04' },
];

test('日粒度补齐空桶并按日期排序', () => {
  const api = stackApi();
  const data = api.usageStackBuckets(days, [
    { day: '2026-12-01', model: 'model-a', value: 10 },
    { day: '2026-12-03', model: 'model-b', value: 5 },
  ], 'day', 6);
  assert.equal(data.buckets.length, 4);
  assert.equal(data.buckets.map((bucket) => bucket.label).join(','), '12-01,12-02,12-03,12-04');
  assert.equal(data.buckets[1].total, 0, '没有调用的日子必须保留为 0');
  assert.equal(data.buckets[0].values['model-a'], 10);
  assert.equal(data.buckets[0].values['model-b'], undefined, '桶内只保留当天出现的模型');
});

test('周以周一为起点，月按自然月合并', () => {
  const api = stackApi();
  const records = [
    { day: '2026-12-01', model: 'model-a', value: 10 },
    { day: '2026-12-04', model: 'model-a', value: 20 },
  ];
  const week = api.usageStackBuckets(days, records, 'week', 6);
  assert.equal(week.buckets.length, 1);
  assert.equal(week.buckets[0].key, '2026-11-30', '2026-12-01 属于 11-30 起的一周');
  assert.equal(week.buckets[0].total, 30);
  assert.equal(week.buckets[0].label, '11-30');
  const month = api.usageStackBuckets(days, records, 'month', 6);
  assert.equal(month.buckets.length, 1);
  assert.equal(month.buckets[0].key, '2026-12');
  assert.equal(month.buckets[0].label, '2026-12');
});

test('超过 6 个模型并入其他，序列最多 7 个', () => {
  const api = stackApi();
  const records = [];
  for (let index = 0; index < 9; index++) {
    records.push({ day: '2026-12-02', model: 'model-' + index, value: index + 1 });
  }
  const data = api.usageStackBuckets(days, records, 'day', 6);
  assert.equal(data.series.length, 7, '6 个模型加「其他」');
  assert.equal(data.series[6].label, '其他');
  assert.equal(data.series[6].value, 1 + 2 + 3, '尾部三个模型并入其他');
  const otherKey = data.series[6].key;
  assert.equal(data.buckets[1].values[otherKey], 6, '其他也参与桶内堆叠');
  assert.equal(data.buckets[1].total, 45, '总量不受归并影响');
});

test('空模型名显示未识别模型，区间外记录被忽略', () => {
  const api = stackApi();
  const data = api.usageStackBuckets(days, [
    { day: '2026-12-01', model: '', value: 7 },
    { day: '2026-11-20', model: 'old-model', value: 99 },
  ], 'day', 6);
  assert.equal(data.series.length, 1);
  assert.equal(data.series[0].label, '未识别模型');
  assert.equal(data.buckets.length, 4, '区间外记录不能新增桶');
  assert.ok(!data.series.some((line) => line.label === 'old-model'));
});

test('用量弹窗接入堆叠图与按日/按周热力图', () => {
  assert.match(injectSource, /usageStackHtml\(\) \+/, 'Token 页必须渲染堆叠图');
  assert.match(injectSource, /renderUsageStack\(body\.querySelector\('\.wbs-usage-stack-section'\)/);
  assert.match(injectSource, /wireUsageHeat\(tokenDays\)/, '热力图必须独立接线');
  assert.match(injectSource, /state\.grain = button\.dataset\.stackGrain/);
  assert.match(injectSource, /tokenDaysFromStats\(stats, usageDays\('token'\)\)/, '每日汇总由同一函数铺平');
  assert.match(injectSource, /'调用 ' \+ formatTokenCount\(item\.calls\) \+ ' 输入 '/, '热力图悬浮必须展示请求数与四项构成');
  assert.match(injectSource, /\(date\.getDay\(\) \+ 6\) % 7/, '热力图按周一列对齐');
  assert.match(injectSource, /api\('\/api\/token-stats\?days=365'\)/, '热力图要单独取近一年数据');
  assert.match(injectSource, /data-heat-range="year"/, '热力图默认提供近一年范围');
  assert.match(injectSource, /data-heat-grain="week"/, '热力图支持按周粒度');
  assert.match(tokenStatsSource, /const MAX_CACHE_DAYS = 366;/, '保留期必须覆盖一年');
  assert.match(tokenStatsSource, /MAX_CACHE_DAYS \* DAY_MS\) throw new Error\('日期范围不能超过 366 天'\)/, '范围校验要与保留期一致');
});

test('浮层不再渲染热力图，上下文直接取官方口径', () => {
  // 热力图已从明细浮层移除，相关渲染与档位按钮都不能残留。
  assert.doesNotMatch(injectSource, /data-overlay-heat-range/, '浮层不再有周月年档位');
  assert.doesNotMatch(injectSource, /wbs-session-usage-heat/, '浮层不再有热力图容器');
  assert.doesNotMatch(injectSource, /function renderOverlayHeat|function loadOverlayHeat/, '浮层热力图渲染必须整段移除');
  // 上下文百分比与五类分解直接读宿主 contextUsage provider。
  assert.match(injectSource, /function usageFiberOf\(node\)[\s\S]{0,500}indexOf\('__reactFiber\$'\)/, '要从输入工具栏的 fiber 找 provider');
  assert.match(injectSource, /function usageProviderBridge\(\)[\s\S]{0,400}usageProvidersFromNode\(nodes\[j\]\)/, 'bridge 必须使用有顺序的落点列表遍历 fiber');
  // CodeBuddy Agents 把 modelSelector 挂在输入区内部的子组件上：只向上找永远读不到
  // 模型目录，面板的模型行会整列退化成首字母牌。
  assert.match(injectSource, /function usageProvidersInSubtree\(node\)[\s\S]{0,700}props\.modelSelector/, '祖先链读不到目录时要在落点子树里补一次');
  assert.match(injectSource, /var seedNodes = \[\];[\s\S]{0,900}usageProvidersInSubtree\(seedNodes\[s\]\)/, '落点要逐个向下找，命中为止');
  assert.match(injectSource, /visited\+\+ < 900/, '子树遍历必须有预算上限');
  assert.match(injectSource, /providers\.contextUsage/, '必须读宿主 contextUsage');
  assert.match(injectSource, /usageByCategory/, '明细取宿主的五类分桶');
  for (const label of ['系统提示词', '工具及子智能体', '对话消息', '连接器及MCP', '技能']) {
    assert.ok(injectSource.includes(`'${label}'`), `缺少 ${label} 文案`);
  }
  assert.match(injectSource, /usageDistributePercents\(parts\.map\(function \(part\) \{ return part\.value; \}\), pct\)/, '每类百分比按整窗占比分摊');
  // 上下文档位与思考模式都要和宿主同步，统一用拖动进度条呈现。
  assert.match(injectSource, /data-usage-ctx-slider/, '上下文要做成拖动进度条');
  assert.doesNotMatch(injectSource, /data-usage-ctx-length/, '滑条下方不再带窗口刻度');
  assert.match(injectSource, /official\.onContextWindow\(length\)/, '改档位要走宿主接口');
  assert.match(injectSource, /onThinkingPreferenceChange/, '思考模式要走宿主接口');
  assert.match(injectSource, /wbs-session-usage-slider-input/, '思考和上下文共用滑条');
  assert.match(injectSource, /data-usage-think-slider/, '思考滑条按模型档位排布，刻度文字收进滑块下方');
  assert.match(injectSource, /label: '无'/, '思考滑条最左是无');
  assert.match(injectSource, /levels\.length <= 1/, '单档模型滑条置灰不可改');
  assert.match(injectSource, /usageSignature\(messages\)[\s\S]{0,400}usageOfficialContextCached\(\)/, '官方读数变化也要进渲染签名');
  assert.match(injectSource, /function usageOfficialContextCached\(\)[\s\S]{0,300}usageOfficialContext\(\)/, '官方读数读取要经过 2 秒缓存');
  assert.match(injectSource, /maybeRenderUsage\(conversationUsage\.messages\);[\s\S]{0,300}\}, 1000\);/, '生成中每秒刷新一次官方读数');
});

test('热力图数据铺平、按周合并与分级', () => {
  const api = heatApi();
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const todayKey = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const filled = api.tokenDaysFromStats({
    daily: [{ day: todayKey, calls: 2, input: 10, output: 5, cacheRead: 7, cacheWrite: 3, total: 18 }],
  }, 3);
  assert.equal(filled.length, 3);
  assert.equal(filled[2].title, todayKey, '最后一天必须是今天');
  assert.ok(filled[0].title < filled[1].title && filled[1].title < filled[2].title, '日期必须连续升序');
  assert.equal(filled[2].value, 18, 'total 优先，缺失时用输入加输出加缓存写入');
  assert.equal(filled[2].calls, 2);
  assert.equal(filled[2].cacheRead, 7);
  assert.equal(filled[0].value, 0, '没有记录的日子补 0');

  const weeks = api.usageHeatmapWeeksData([
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
    { title: '2026-12-07', value: 5, calls: 1, input: 3, output: 1, cacheRead: 1, cacheWrite: 0 },
  ]);
  assert.equal(weeks.total, 2, '周一到周日算一周，下一周另起一格');
  assert.equal(weeks.weeks[0].key, '2026-11-30');
  assert.equal(weeks.weeks[0].value, 30);
  assert.equal(weeks.weeks[0].activeDays, 2);
  assert.equal(weeks.weeks[1].key, '2026-12-07');
  assert.equal(weeks.activeWeeks, 2);
  assert.equal(weeks.peak.key, '2026-11-30', '最高单周取总量最大的一周');

  assert.equal(api.usageHeatLevel(0, 100), 0);
  assert.equal(api.usageHeatLevel(1, 100), 1);
  assert.equal(api.usageHeatLevel(30, 100), 2);
  assert.equal(api.usageHeatLevel(60, 100), 3);
  assert.equal(api.usageHeatLevel(100, 100), 4);
});

function heatRenderApi() {
  const start = injectSource.indexOf('function tokenDaysFromStats');
  const end = injectSource.indexOf('function renderUsageStack(');
  assert.ok(start > 0 && end > start, '热力图渲染必须保持在同一段');
  const sandbox = {
    module: { exports: {} }, Object, Array, String, Number, Math, JSON, Date, isFinite,
    esc: (value) => String(value == null ? '' : value),
    escAttr: (value) => String(value == null ? '' : value),
    formatTokenCount: (value) => String(value == null ? 0 : value),
    window: { innerWidth: 1440, innerHeight: 900 },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__heat = { renderUsageHeatmap, renderUsageWeeklyHeatmap };', sandbox, { filename: 'usage-heat-render.extracted.js' });
  return sandbox.__heat;
}

function fakeContainer() {
  const node = {
    html: '',
    querySelector() { return null; },
    addEventListener() {},
    closest() { return null; },
  };
  Object.defineProperty(node, 'innerHTML', { get() { return this.html; }, set(value) { this.html = String(value); } });
  return node;
}

test('日视图与周视图渲染出可悬停的格子', () => {
  const api = heatRenderApi();
  const days = [
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-01', value: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
  ];
  const daily = fakeContainer();
  api.renderUsageHeatmap(daily, days, (value) => String(value));
  assert.match(daily.innerHTML, /活跃天数<\/span><strong>2 \/ 3/);
  assert.match(daily.innerHTML, /data-heat-level="4"/, '最高单日必须是最深一级');
  assert.match(daily.innerHTML, /data-heat-detail="调用 1 输入 6 输出 2 缓存读取 2 缓存写入 0"/, '悬浮详情要带四项构成');
  assert.match(daily.innerHTML, /data-heat-label="2026-12-06"/);

  const weekDays = [
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
    { title: '2026-12-07', value: 5, calls: 1, input: 3, output: 1, cacheRead: 1, cacheWrite: 0 },
  ];
  const weekly = fakeContainer();
  api.renderUsageWeeklyHeatmap(weekly, weekDays, (value) => String(value));
  assert.match(weekly.innerHTML, /wbs-heatmap-weekcell/, '周视图一格一周');
  assert.match(weekly.innerHTML, /活跃周数<\/span><strong>2 \/ 2/);
  assert.match(weekly.innerHTML, /最高单周<\/span><strong>11-30 起 30/);
});

test('堆叠整形已纳入模块导出，供契约测试复用', () => {
  assert.match(injectSource, /usageStackBuckets: usageStackBuckets/);
});
