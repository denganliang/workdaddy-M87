'use strict';

// 占用网格契约：
//   1. 整窗格数跟随上下文窗口放大（每格约 1500 token，24 列矩阵：300K 档 216 格、1M 档 672 格）；
//      占用从第一行连续铺下来，没占满的格子全部落在最下面；窗口随格数放大，不再固定小块；
//   2. 一格只属于一个分类（按格中点归属），只画单色，不出现拼色渐变或一格多色；格子无圆角，排成矩阵；
//   3. 选中高亮用分类自身颜色（剩余格用中性色），不再统一套全局紫色强调色，也不发光（无光晕/阴影）；
//      离开明细区域或收起网格时先隐藏再清空选中态，避免收起前闪一帧全亮网格；
//   3b. 悬浮百分比读数（heroHead）也能查看未选中的全态总览，移入明细行才逐项高亮；
//   3c. 格数不变时按签名增量更新，只有格子数据真变了才重放高亮，避免几百格每拍全量 toggle；
//   4. 网格与常驻明细共用同一份拆分，明细带 token K 与百分比，数字走滚字；
//   5. 明细指标常驻小窗、排在液罐右侧；占用网格只在悬浮这些指标时才出现，挂在 body 上贴小窗外侧、不压住小窗、自身不滚动；
//   6. 网格窗口内禁止选中复制，鼠标恒为箭头；
//   7. 小窗里旧版整块上下文明细（wbs-session-usage-legend）已移除，新明细挂在 hero 内；
//   8. 网格下方单行只显示选中那一项；没有选中或分类消失时隐藏。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function loadI18n() {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return sandbox;
}
const i18n = loadI18n();
// 与真实 applyI18n 同口径的最小 DOM 翻译器：记录 source，切语言时从 source 重新翻译。
function i18nSandbox(extra) {
  const sources = new WeakMap();
  const box = Object.assign({
    Math, Number, String, Object, Array, WeakMap,
    WBS_LANGUAGE: 'en',
    wbsTranslateString: (value, language) => i18n.wbsTranslateString(value, language),
  }, extra);
  box.applyI18n = function (scope) {
    const visit = (node) => {
      if (!node) return;
      if (node.children && node.children.length) {
        node.children.forEach(visit);
        return;
      }
      if (typeof node.textContent !== 'string') return;
      const current = node.textContent;
      const previous = sources.get(node);
      const source = previous && (current === previous.last || current === previous.translated)
        ? previous.source : current;
      const translated = i18n.wbsTranslateString(source, box.WBS_LANGUAGE);
      sources.set(node, { source, translated, last: translated });
      if (current !== translated) node.textContent = translated;
    };
    visit(scope);
  };
  return box;
}

function gridApi() {
  const start = injectSource.indexOf('function usageDistributePercents(values, percentage)');
  const end = injectSource.indexOf('function usageGridNode()');
  assert.ok(start > 0 && end > start, '拆分与网格函数必须保持在同一段，便于单测切片');
  // 配色函数在更靠前的位置定义，切片时一并带上，格子底色才能拿到真实色槽。
  const colorStart = injectSource.indexOf('var WBS_USAGE_CATEGORY_SLOT = {');
  const colorEnd = injectSource.indexOf('var USAGE_SLIDER_KNOB = 24;');
  assert.ok(colorStart > 0 && colorEnd > colorStart, '分类色槽定义必须保持连续');
  const sandbox = { Math, Number, isFinite, Object, Array, String };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(colorStart, colorEnd) + '\n' + injectSource.slice(start, end) +
    '\nthis.__grid = { usageDistributePercents, usageBreakdownModel, usageContextGridCells, usageGridCellBackground, usageContextGridLimit, usageContextGridCellCount, WBS_USAGE_GRID_COLUMNS, WBS_USAGE_GRID_FREE_KEY };',
    sandbox,
    { filename: 'usage-grid.extracted.js' }
  );
  return sandbox.__grid;
}

const parts = (list) => list.map(([key, label, value]) => ({ key, label, value }));
// 对话消息 0→42.7%，工具 42.7→52.8%，MCP 52.8→54.3%。
const SAMPLE_PARTS = parts([['conversation', '对话消息', 427], ['tools', '工具及子智能体', 101], ['mcp', '连接器及MCP', 15]]);
const SAMPLE_PERCENTS = [42.7, 10.1, 1.5];

test('整窗格数随上下文窗口放大，24 列矩阵，格子无圆角且窗口可更大', () => {
  const api = gridApi();
  assert.equal(api.WBS_USAGE_GRID_COLUMNS, 24, '矩阵固定 24 列');
  const small = api.usageContextGridCellCount(300000);
  const large = api.usageContextGridCellCount(1000000);
  assert.equal(small, 216, '300K 档 9 行 216 格');
  assert.equal(large, 672, '1M 档 28 行 672 格');
  assert.ok(large > small, '上下文窗口越大格子越多');
  assert.equal(api.usageContextGridCellCount(128000), 120, '小窗口至少 5 行 120 格');
  assert.equal(api.usageContextGridCellCount(0), 240, '取不到窗口时给默认 10 行 240 格');
  const cells300k = api.usageContextGridCells(parts([['conversation', '对话消息', 1]]), [50], small);
  assert.equal(cells300k.length, 216, '按当前上下文窗口格数铺满整窗');
  const cells1m = api.usageContextGridCells(parts([['conversation', '对话消息', 1]]), [50], large);
  assert.equal(cells1m.length, 672, '1M 窗口直接铺 672 格');
  assert.match(injectSource, /\.wbs-session-usage-grid-cells\{display:grid;flex:0 0 auto;grid-template-columns:repeat\(24,var\(--wbs-grid-cell\)\);gap:2px;contain:layout paint\}/,
    '24 列 2px 间距，格子像矩阵一样紧排');
  assert.match(injectSource, /\.wbs-session-usage-grid-cell\{[^']*transition:none\}/, '格子不挂过渡动画，避免几百格逐帧重绘');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-grid-cell\{[^']*transition:(?!none)/, '格子基础规则里不再有 transition 过渡');
  const cellRule = (injectSource.match(/\.wbs-session-usage-grid-cell\{[^']*'/) || [''])[0];
  assert.ok(cellRule, '格子基础规则必须存在');
  assert.match(cellRule, /border-radius:0/, '格子不要圆角');
  assert.match(injectSource, /'\.wbs-session-usage-grid\{--wbs-grid-cell:clamp\(7px,calc\(\(100vw - 68px\) \/ 24\),10px\);/, '格子默认 10px 上限并随视口宽度收窄');
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 1000000 }, limitTokens: 300000 }), 300000,
    '格数必须与百分比、剩余 token 共用生效分母，不能跟滑条草稿档位跑');
  assert.equal(api.usageContextGridLimit({ official: {}, limitTokens: 300000 }), 300000,
    '官方快照缺失时仍使用指标分母');
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 600000, limit: 960000 }, limitTokens: 0 }), 960000,
    '指标没有分母时才退回官方上限，再退到窗口档位');
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 600000 }, limitTokens: 0 }), 600000,
    '官方上限也缺失时才用已选窗口档位');
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 300000 }, limitTokens: 1000000 }) > api.usageContextGridLimit({ official: { selectedLength: 300000 }, limitTokens: 600000 }), true,
    '生效窗口更大时格数更多');
  assert.match(injectSource, /var cellCount = usageContextGridCellCount\(usageContextGridLimit\(metrics\)\);/, '按生效上下文分母决定格子数');
  assert.match(injectSource, /var maxByHeight = Math\.floor\(\(vh - margin \* 2 - 96 - \(rows - 1\) \* gridGap\) \/ rows\);/,
    '格子上限按视口高度与行数收口');
  assert.match(injectSource, /var cellSize = Math\.max\(5, Math\.min\(10, maxByHeight, maxByWidth\)\);/,
    '常规 10px，小视口收到 5px');
  assert.match(injectSource, /node\.style\.setProperty\('--wbs-grid-cell', cellSize \+ 'px'\);/,
    '窗口尺寸与格子大小联动');
  assert.match(injectSource, /if \(rebuilt\) positionUsageContextGrid\(\);/,
    '上下文窗口档位变化导致格数变化时同步重排窗口');
});

test('网格分母与上下文百分比、剩余 token 共用同一生效上限', () => {
  const api = gridApi();
  // 滑条草稿 1M、宿主生效上限 300K：格子数、百分比与剩余 token 都必须按 300K 算。
  const metrics = { official: { selectedLength: 1000000 }, limitTokens: 300000, usedTokens: 120000 };
  assert.equal(api.usageContextGridLimit(metrics), metrics.limitTokens);
  assert.equal(api.usageContextGridCells(parts([['conversation', '对话消息', 120000]]), [40], api.usageContextGridCellCount(api.usageContextGridLimit(metrics))).length,
    api.usageContextGridCellCount(300000), '格数不能按滑条草稿的 1M 档放大');
  assert.match(injectSource, /var contextPct = limit > 0 && used > 0 \? Math\.min\(100, Math\.round\(\(used \/ limit\) \* 1000\) \/ 10\) : null;/,
    '百分比分母来自同一 limit');
  assert.match(injectSource, /var freeTokens = usageNumber\(metrics\.limitTokens\) > 0\s*\n\s*\? Math\.max\(0, usageNumber\(metrics\.limitTokens\) - usageNumber\(metrics\.usedTokens\)\)/,
    '剩余 token 也按 metrics.limitTokens 计算');
});

test('占用从第一行连续铺下来，剩下的格子全部落在最下面', () => {
  const api = gridApi();
  const cells = api.usageContextGridCells(SAMPLE_PARTS, SAMPLE_PERCENTS, 240);
  const firstFree = cells.findIndex((cell) => cell.free);
  assert.equal(firstFree, 130, '前 130 格被占用，之后全是剩余');
  for (let i = 0; i < firstFree; i++) {
    assert.equal(cells[i].free, false, `第 ${i} 格必须被占用，中间不能空`);
    assert.equal(cells[i].segments.length, 1, `第 ${i} 格只有一个归属分类`);
  }
  for (let i = firstFree; i < cells.length; i++) {
    assert.equal(cells[i].free, true, `第 ${i} 格属于剩余空间，全部落在最下面`);
    assert.equal(cells[i].key, api.WBS_USAGE_GRID_FREE_KEY, '剩余格子带统一的选中键');
    assert.equal(cells[i].segments.length, 0, '剩余格子不占任何色相');
  }
  assert.equal(cells[0].key, 'conversation', '第一格从占比最高的分类开始');
  assert.equal(cells[101].key, 'conversation');
  assert.equal(cells[102].key, 'tools');
  assert.equal(cells[126].key, 'tools');
  assert.equal(cells[127].key, 'mcp');
  assert.equal(cells[129].key, 'mcp');
  // 跨分类边界的格子只按中点归给一个分类，只算没铺满，不能拆成两段色。
  assert.equal(cells[102].full, false);
  assert.equal(cells[126].full, false);
  assert.equal(cells[127].full, true);
});

test('一格只属于一个分类，单色填充不拼渐变', () => {
  const api = gridApi();
  const cells = api.usageContextGridCells(SAMPLE_PARTS, SAMPLE_PERCENTS, 240);
  for (const cell of cells) {
    assert.ok(cell.segments.length <= 1, '每格最多只有一个归属分段');
    const background = api.usageGridCellBackground(cell);
    if (cell.free) {
      assert.equal(background, '', '剩余格子不占色相');
      continue;
    }
    assert.match(background, /^var\(--wbs-cat-[1-5]\)$/, '占用格子只画一种分类色');
    assert.doesNotMatch(background, /gradient|transparent/, '不允许渐变拼色或半透明拼合');
    assert.equal(cell.segments[0].key, cell.key, '分段归属与格子键一致');
  }
  assert.equal(api.usageGridCellBackground(cells[0]), 'var(--wbs-cat-3)', '对话消息');
  assert.equal(api.usageGridCellBackground(cells[110]), 'var(--wbs-cat-2)', '工具及子智能体');
  assert.equal(api.usageGridCellBackground(cells[128]), 'var(--wbs-cat-4)', '连接器及MCP');
});

test('网格与悬浮明细共用同一份拆分，五项之和等于总占比', () => {
  const api = gridApi();
  const metrics = {
    contextPct: 54,
    breakdownParts: parts([
      ['systemPrompt', '系统提示词', 2900],
      ['tools', '工具及子智能体', 16400],
      ['conversation', '对话消息', 128600],
      ['mcp', '连接器及MCP', 13800],
      ['skills', '技能', 1400],
    ]),
  };
  const model = api.usageBreakdownModel(metrics);
  assert.equal(model.parts[0].key, 'conversation', '按占比从高到低排序');
  const sum = model.percents.reduce((total, value) => total + value, 0);
  assert.equal(Math.round(sum * 10) / 10, 54, '五项相加正好等于总占比');
  const cells = api.usageContextGridCells(model.parts, model.percents, 200);
  const owned = cells.filter((cell) => !cell.free);
  assert.equal(owned.length, 108, `54% 占 108 格（200 格制每格 0.5%），实际 ${owned.length}`);
  assert.ok(cells.slice(0, 108).every((cell) => !cell.free), '前 108 格全部被占用');
  assert.ok(cells.slice(108).every((cell) => cell.free), '之后全部是剩余');
});

test('没有分项时整窗都是剩余空间，未知占比也不画色', () => {
  const api = gridApi();
  const empty = api.usageContextGridCells([], [], 200);
  assert.ok(empty.every((cell) => cell.free), '没有分类时全是空格');
  const model = api.usageBreakdownModel({ contextPct: null, breakdownParts: [] });
  assert.equal(model.pct, 0, '既无占比也无分项时按 0 处理');
  assert.equal(model.percents.length, 0, '没有分项就没有占比');
});

test('选中高亮用分类自身颜色，剩余用中性色，不再统一紫色', () => {
  const api = gridApi();
  assert.equal(api.WBS_USAGE_GRID_FREE_KEY, '__free', '剩余有独立的选中键');
  const cells = api.usageContextGridCells(SAMPLE_PARTS, SAMPLE_PERCENTS, 240);
  assert.equal(cells[239].key, '__free', '剩余格子用同一个键');
  assert.match(injectSource, /freeRow\.setAttribute\('data-key', WBS_USAGE_GRID_FREE_KEY\);/, '剩余行带同一个键');
  assert.match(injectSource, /row\.style\.setProperty\('--wbs-row-color', usageSeriesColor\(part\.key, index\)\);/, '明细行带自己的分类色变量');
  assert.match(injectSource, /freeRow\.style\.setProperty\('--wbs-row-color', 'var\(--wbs-usage-text-secondary\)'\);/, '剩余行用中性色变量');
  assert.match(injectSource, /if \(color\) cell\.style\.setProperty\('--wbs-cell-color', color\);/, '格子带自己的分类色变量');
  assert.match(injectSource, /cells\[i\]\.classList\.toggle\('is-dim', !!key && !same\);/, '选中某一类时其余格子变暗');
  assert.match(injectSource, /cells\[i\]\.classList\.toggle\('is-hot', same\);/, '选中的格子点亮高亮');
  assert.match(injectSource, /rows\[j\]\.classList\.toggle\('is-hot', !!key && rows\[j\]\.getAttribute\('data-key'\) === key\);/,
    '选中的那一行高亮');
  assert.match(injectSource, /\.wbs-session-usage-grid-cell\.is-dim\{opacity:\.16\}/, '未选中格退得更暗，突出当前分类');
  assert.match(injectSource, /cell\.style\.background = color;/, '选中前格子已写入分类自身实色底');
  const hotCell = (injectSource.match(/'\.wbs-session-usage-grid-cell\.is-hot\{[^']*'/) || [''])[0];
  assert.ok(hotCell, '选中格规则必须存在');
  assert.match(hotCell, /opacity:1/, '选中格保持实色不透明');
  assert.doesNotMatch(hotCell, /box-shadow:(?!none)/, '选中格不发光、不加光晕阴影');
  assert.doesNotMatch(hotCell, /--wbs-usage-accent/, '不再统一套全局紫色强调色');
  const hotFree = (injectSource.match(/'\.wbs-session-usage-grid-cell\.is-free\.is-hot\{[^']*'/) || [''])[0];
  assert.ok(hotFree, '剩余格选中规则必须存在');
  assert.match(hotFree, /var\(--wbs-usage-text/, '剩余格选中用中性色高亮');
  assert.match(hotFree, /box-shadow:none/, '剩余格选中同样不发光');
  assert.doesNotMatch(hotFree, /--wbs-usage-accent/, '剩余格选中也不再染紫');
  const hotRow = (injectSource.match(/'\.wbs-session-usage-grid-row\.is-hot\{[^']*'/) || [''])[0];
  assert.ok(hotRow, '明细行选中规则必须存在');
  assert.match(hotRow, /var\(--wbs-row-color/, '明细行选中底色与描边跟随该行分类色');
  assert.doesNotMatch(hotRow, /--wbs-usage-accent/, '明细行选中不再统一紫色');
  assert.match(injectSource, /\.wbs-session-usage-grid-row\.is-hot :is\(\.wbs-session-usage-grid-row-value,\.wbs-session-usage-grid-row-pct\)\{transform:scale\(1\.12\)/,
    '选中行的数字轻微放大，明确指出选中了谁');
  assert.match(injectSource, /\.wbs-session-usage-grid-row-pct\{[^']*transform-origin:right center;transition:transform/,
    '放大以右缘为锚点，数字列不左右跳动');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-hero-bar:hover\{/, '液面计没有可点/选中态，避免误以为能点开内容');
});

test('上下文明细窗口禁止选中复制，鼠标恒为箭头', () => {
  const gridRule = (injectSource.match(/'\.wbs-session-usage-grid\{[^']*'/g) || [])[0] || '';
  assert.ok(gridRule, '网格窗口要有自己的基础规则');
  assert.match(gridRule, /cursor:default/, '窗口自身是箭头光标');
  assert.match(gridRule, /user-select:none;-webkit-user-select:none/, '窗口自身不可选中');
  assert.match(injectSource, /'\.wbs-session-usage-grid,\.wbs-session-usage-grid \*\{cursor:default!important;user-select:none;-webkit-user-select:none\}'/,
    '窗口内所有元素一律箭头光标且不可选中');
  assert.match(injectSource, /'\.wbs-session-usage-grid ::selection\{background:transparent;color:inherit\}'/,
    '即使被选区扫到也不显示高亮底色');
  const gridCss = injectSource.slice(
    injectSource.indexOf("'.wbs-session-usage-grid{--wbs-grid-cell"),
    injectSource.indexOf("'.wbs-session-usage-grid .wbs-stat-roll{")
  );
  assert.doesNotMatch(gridCss, /cursor:(pointer|text|auto|move)/, '窗口内不得出现手型或文本光标');
  assert.doesNotMatch(gridCss, /user-select:(text|auto|all)/, '窗口内不得放开选中');
});

test('daddy小窗整窗禁止选中复制，复制按钮仍是显式操作', () => {
  assert.match(injectSource,
    /'\.wbs-session-usage-popover,\.wbs-session-usage-popover \*\{user-select:none;-webkit-user-select:none\}'/,
    '小窗自身与全部子元素都不可选中');
  assert.match(injectSource,
    /'\.wbs-session-usage-popover ::selection,\.wbs-session-usage-popover \*::selection\{background:transparent;color:inherit\}'/,
    '即使被选区扫到也不显示高亮底色');
  // 复制按钮走点击回调，不受整窗禁选影响。
  assert.match(injectSource, /listen\(copyButton, 'click', function \(event\) \{/, '复制按钮仍监听点击');
});

test('悬浮上下文明细带 token K 与百分比，数字走滚字', () => {
  assert.match(injectSource, /usageRollContextText\(slot\.value, formatUsageTokens\(part\.value\)\)/, 'token K 数原地滚字');
  assert.match(injectSource, /usageRollContextText\(slot\.pct, formatUsagePercent\(model\.percents\[index\] \|\| 0\)\)/, '百分比原地滚字');
  assert.match(injectSource, /usageRollContextText\(cache\.free\.value, freeTokens === null \? '—' : formatUsageTokens\(freeTokens\)\)/, '剩余也给出 token K');
  assert.match(injectSource, /\.wbs-session-usage-grid-row\{display:grid;grid-template-columns:8px minmax\(0,1fr\) 44px 34px/, '明细行是色块 + 名称 + token + 百分比');
  assert.match(injectSource, /\.wbs-session-usage-grid \.wbs-stat-roll\{/, '窗口里补了滚字样式');
  assert.match(injectSource, /\.wbs-session-usage-grid \.wbs-stat-cell\.is-up>\.wbs-stat-roll-to\{animation:wbs-ctx-stat-roll-in/, '滚字动效在窗口里生效');
});

test('悬浮上下文占用模块即出网格窗口，移出模块或网格立即收起，窗口不压住小窗也不滚动', () => {
  const showFn = injectSource.slice(
    injectSource.indexOf('function showUsageContextGrid()'),
    injectSource.indexOf('function usageWindowLabel(length)')
  );
  assert.ok(showFn.includes('node.hidden = false;'), '窗口常驻 body，悬浮上下文占用模块时才显示');
  assert.ok(showFn.includes('renderUsageContextGrid(metrics);'), '显示时按当前指标重画');
  assert.ok(showFn.includes('positionUsageContextGrid();'), '显示时重新定位');
  assert.match(injectSource, /listen\(hero, 'mouseenter', function \(\) \{\s*showUsageContextGrid\(\);\s*\}\);/, '悬浮整个上下文占用模块矩形打开网格（模块折叠成一行时同样可悬浮展示明细）');
  assert.doesNotMatch(showFn, /conversationUsage\.contextCollapsed/, '上下文占用折叠后仍允许弹出占用明细网格');
  assert.match(injectSource, /var barRect = bar \? bar\.getBoundingClientRect\(\) : null;[\s\S]{0,420}var anchor = barRect && barRect\.width > 2 && barRect\.height > 2\s*\? barRect\s*: \(heroRect && heroRect\.width > 2 && heroRect\.height > 2 \? heroRect : rect\);/, '折叠后液罐隐藏量不到尺寸时改用折叠后的上下文占用行作锚点，网格跟着这一行出现');
  assert.match(injectSource, /function usageContextHoverZoneContains\(x, y\) \{[\s\S]{0,420}usageHoverRectsContain\(rects, x, y, 32\);/, '悬浮区只认上下文占用模块与外侧网格（含短间隙）');
  assert.match(injectSource, /listen\(document, 'mousemove', function \(event\) \{\s*var node = conversationUsage\.gridWindow;\s*if \(!node \|\| node\.hidden\) return;\s*if \(usageContextHoverZoneContains\(event\.clientX, event\.clientY\)\) \{[\s\S]{0,160}var key = usageGridHoverKey\(event\.target\);\s*if \(key !== null\) usageGridHot\(key\);\s*return;\s*\}\s*hideUsageContextGrid\(\);\s*\}, true\);/,
    '联合区内没有命中格子或明细行时回全览，移出悬浮区立即收起，不挂延时');
  assert.match(injectSource, /listen\(heroHead, 'mouseenter', function \(\) \{\s*heroHead\.classList\.add\('is-active'\);\s*usageGridHot\(''\);\s*\}\);/,
    '悬浮上下文占用百分比读数时放大读数并显示未选中的全态总览（折叠态同样生效）');
  assert.match(injectSource, /listen\(heroHead, 'mouseleave', function \(\) \{\s*heroHead\.classList\.remove\('is-active'\);\s*\}\);/,
    '离开百分比读数时缩回读数');
  assert.doesNotMatch(injectSource, /scheduleHideUsageContextGrid|WBS_USAGE_GRID_HIDE_MS/, '不再用延时收起');
  assert.match(injectSource, /listen\(node, 'mouseleave', scheduleHideUsageDetail\);/, '离开网格窗口只补小窗收起检查');
  assert.match(injectSource, /document\.body\.appendChild\(node\);/, '窗口挂在 body 上，不被小窗裁剪');
  assert.match(injectSource, /if \(!popover \|\| popover\.hidden\) \{[\s\S]{0,60}hideUsageContextGrid\(\);/, '小窗收起时网格一并收起');
  // 定位：先贴小窗左右外侧，放不下才上下，最后夹回视口。
  assert.match(injectSource, /if \(rect\.left - gap - width >= margin\) left = rect\.left - gap - width;/, '优先贴小窗左侧');
  assert.match(injectSource, /else if \(rect\.right \+ gap \+ width <= vw - margin\) left = rect\.right \+ gap;/, '其次贴小窗右侧');
  assert.match(injectSource, /node\.style\.top = Math\.round\(Math\.max\(margin, Math\.min\(top, vh - height - margin\)\)\) \+ 'px';/, '纵向夹回视口');
  // 自身不滚动：网格窗口只有 overflow:hidden，没有滚动条。
  const rule = (injectSource.match(/'\.wbs-session-usage-grid\{[^']*'/g) || [])[0] || '';
  assert.ok(rule, '网格窗口要有自己的基础规则');
  assert.match(rule, /overflow:hidden/, '窗口裁掉溢出而不是滚动');
  assert.doesNotMatch(rule, /overflow-y:auto|overflow:auto/, '窗口内不允许出现滚动条');
  assert.match(injectSource, /\.wbs-session-usage-grid-cells\{display:grid;flex:0 0 auto;grid-template-columns:repeat\(24,var\(--wbs-grid-cell\)\);gap:2px;contain:layout paint\}/, '24 列矩阵网格');
  assert.match(injectSource, /var cellSize = Math\.max\(5, Math\.min\(10, maxByHeight, maxByWidth\)\);/, '格子按视口与行数自适应，常规 10px');
  assert.match(injectSource, /node\.style\.setProperty\('--wbs-grid-cell', cellSize \+ 'px'\);/,
    '格子尺寸写进 CSS 变量，窗口宽度随格子放大');
  assert.match(injectSource, /var cellsWidth = WBS_USAGE_GRID_COLUMNS \* cellSize \+ \(WBS_USAGE_GRID_COLUMNS - 1\) \* gridGap;/,
    '卡片宽度按列数、格宽与间距直接算出，不读会被拉伸的 offsetWidth');
  assert.doesNotMatch(injectSource, /cellsBox\.offsetWidth/, '不再读取块级网格的 offsetWidth，避免卡片宽度只增不减');
});

test('上下文折叠后上下文明细贴着折叠行出现，不再对齐小窗顶部', () => {
  // 真实故障：上下文折叠成一行后液罐隐藏，定位退回整窗 rect，网格跑到了小窗顶部，
  // 与底部「上下文占用」折叠行隔开一大截，指针从折叠行移向网格时还会中途丢失悬浮区。
  const src = injectSource.slice(
    injectSource.indexOf('function positionUsageContextGrid()'),
    injectSource.indexOf('function hideUsageContextGrid()')
  );
  assert.ok(src.length > 0, 'positionUsageContextGrid 必须存在');
  const node = {
    hidden: false,
    style: { setProperty(name, value) { this[name] = value; } },
    offsetHeight: 200,
    querySelector(selector) {
      if (selector !== '.wbs-session-usage-grid-cells') return null;
      return { children: new Array(240) };
    },
  };
  const rects = {
    popover: { left: 1633, top: 80, right: 1912, bottom: 554, width: 279, height: 474 },
    bar: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    hero: { left: 1646, top: 266, right: 1899, bottom: 298, width: 253, height: 32 },
  };
  const popover = {
    getBoundingClientRect: () => rects.popover,
    querySelector(selector) {
      if (selector === '.wbs-session-usage-hero-bar') return { getBoundingClientRect: () => rects.bar };
      if (selector === '.wbs-session-usage-hero') return { getBoundingClientRect: () => rects.hero };
      return null;
    },
  };
  const box = {
    Math, Number, isFinite, Object, Array, String,
    WBS_USAGE_GRID_COLUMNS: 24,
    conversationUsage: { gridWindow: node, popover },
    window: {
      innerWidth: 1920,
      innerHeight: 1032,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
    },
  };
  vm.createContext(box);
  vm.runInContext(src + '\nthis.position = positionUsageContextGrid;', box);
  box.position();
  assert.equal(node.style.left, '1315px', '折叠后仍贴在小窗左侧外沿');
  assert.equal(node.style.top, '266px', '折叠后纵向对齐上下文占用折叠行的顶边，而不是小窗顶部');

  layoutHeroTop(rects, 430);
  box.position();
  assert.equal(node.style.top, '430px', '折叠行位置变化时网格跟着走');

  rects.bar = { left: 1654, top: 274, right: 1704, bottom: 417, width: 50, height: 143 };
  box.position();
  assert.equal(node.style.top, '274px', '展开态仍以液罐顶边为纵向锚点');
});

function layoutHeroTop(rects, top) {
  rects.hero = Object.assign({}, rects.hero, { top, bottom: top + 32 });
}

test('悬浮即出内容的元素不再挂原生悬浮提示', () => {
  // 悬浮本身已经弹出内容（网格窗口、小窗、积分汇总、模型限制、快捷短语气泡）时，
  // 再挂原生 title 会让两个气泡叠在一起抢视线；点击才出现内容的入口照旧保留提示。
  assert.doesNotMatch(injectSource, /heroBar\.title/, '液面计不再挂原生提示');
  assert.doesNotMatch(injectSource, /launcher\.title/, '悬浮展开小窗的入口按钮不再挂原生提示');
  assert.doesNotMatch(injectSource, /data-act="credit-summary"[^>]*title=/, '积分汇总按钮不再挂原生提示');
  assert.doesNotMatch(injectSource, /data-act="model-rate-limit-summary"[^>]*title=/, '模型限制按钮不再挂原生提示');
  assert.doesNotMatch(injectSource, /class="wbs-qp-text" title=/, '快捷短语条目不再挂原生提示');
  // 模型选择列表整块都在悬浮才出现的小窗里，行内已给出名称、折扣倒计时与倍率，再挂提示就是第二个气泡。
  assert.doesNotMatch(injectSource, /nameNode\.title = name/, '模型选择行名不再挂原生提示');
  assert.doesNotMatch(injectSource, /note\.title = info\.note/, '折扣倒计时不再挂原生提示');
  assert.doesNotMatch(injectSource, /rateChip\.setAttribute\('title'/, '倍率胶囊不再挂原生提示');
  assert.doesNotMatch(injectSource, /light\.title = usageModelQuotaLightLabel/, '额度灯不再挂原生提示');
  assert.doesNotMatch(injectSource, /trigger\.title =/, '模型触发条不再挂原生提示');
  assert.doesNotMatch(injectSource, /class="wbs-model-rate-limit-model" title=/, '模型限制浮层里的模型名不再挂原生提示');
  // 消息指标卡悬浮时整块弹出会话指标与模型明细，卡内标题与倍率再挂原生提示会叠出第二个气泡。
  assert.doesNotMatch(injectSource, /title\.setAttribute\('title', '本轮实时指标/, '消息指标卡标题不再挂原生提示');
  assert.doesNotMatch(injectSource, /rateCell\.setAttribute\('title'/, '消息指标卡倍率不再挂原生提示');
  assert.match(injectSource, /action\.title = removed \? '恢复模型' : '删除模型'/, '点击类的恢复/删除模型保留提示');
  assert.match(injectSource, /data-act="account-sort" title="积分过期排序"/, '点击才出现的入口保留提示');
  assert.match(injectSource, /class="wbs-acct-eye" type="button" title="隐藏敏感信息"/, '点击切换的按钮保留提示');
});

test('上下文明细搬进小窗液罐右侧，旧整块明细已移除，网格窗口仍叫上下文明细', () => {
  assert.doesNotMatch(injectSource, /wbs-session-usage-legend/, '旧明细节点与样式一并移除');
  assert.doesNotMatch(injectSource, /renderUsageContextBreakdown|applyUsageLegendCollapse|legendCollapsed/, '旧渲染与折叠状态一并移除');
  assert.match(injectSource, /heroSide\.appendChild\(el\('div', 'wbs-session-usage-hero-label', '上下文占用'\)\);/, '小窗标题是上下文占用');
  assert.match(injectSource, /var heroBreakdown = el\('div', 'wbs-session-usage-hero-breakdown'\);[\s\S]{0,80}heroSide\.appendChild\(heroBreakdown\);/, '明细指标放液罐右边');
  assert.match(injectSource, /function renderUsageHeroBreakdown\(metrics\)/, '明细常驻渲染与网格分开');
  assert.match(injectSource, /el\('span', 'wbs-session-usage-grid-title', '上下文明细'\)/, '网格窗口标题仍是上下文明细');
  assert.match(injectSource, /renderUsageHeroBreakdown\(metrics\);\s*\n\s*renderUsageContextGrid\(metrics\);/, '每拍先更明细再画网格');
  assert.match(injectSource, /listen\(hero, 'mouseover', function \(event\) \{[\s\S]{0,200}var key = usageGridHoverKey\(event\.target\);\s*if \(key !== null\) usageGridHot\(key\);/,
    '悬浮明细行时同步高亮网格格子，移到液罐读数或空隙立即回全览');
});

test('网格下方只显示选中那一行的色块、名称、token 与百分比', () => {
  assert.match(injectSource, /var foot = el\('div', 'wbs-session-usage-grid-foot'\);/, '网格窗口下方有单行明细');
  assert.match(injectSource, /foot\.appendChild\(el\('i', 'wbs-session-usage-grid-chip'\)\);/, '单行带色块');
  assert.match(injectSource, /foot\.appendChild\(el\('span', 'wbs-session-usage-grid-label', '—'\)\);/, '单行带分类名');
  assert.match(injectSource, /foot\.appendChild\(el\('span', 'wbs-session-usage-grid-row-value', '—'\)\);/, '单行带 token');
  assert.match(injectSource, /foot\.appendChild\(el\('span', 'wbs-session-usage-grid-row-pct', '—'\)\);/, '单行带百分比');
  assert.match(injectSource, /\.wbs-session-usage-grid-foot\{display:grid;grid-template-columns:8px minmax\(0,1fr\) 44px 34px/,
    '单行与明细行同列对齐');
  assert.match(injectSource, /\.wbs-session-usage-grid-foot\[hidden\]\{display:none\}/, '隐藏时不占位');
  assert.match(injectSource, /updateUsageGridFoot\(key, conversationUsage\.gridInfo\);/, '高亮切换时联动更新单行');
  assert.match(injectSource, /conversationUsage\.gridInfo = \{\s*model: model,\s*freeTokens:/, '渲染网格时记下当前模型拆分供单行使用');

  const start = injectSource.indexOf('function updateUsageGridFoot(');
  const end = injectSource.indexOf('function usageGridHot(');
  assert.ok(start > 0 && end > start, '单行更新函数必须独立可测');
  const box = {
    Math, Number, String,
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    applyI18n: () => {},
    WBS_USAGE_GRID_FREE_KEY: '__free',
    conversationUsage: {},
    formatUsageTokens: (value) => Math.round(Number(value) / 1000) + 'K',
    formatUsagePercent: (value) => Number(value).toFixed(1) + '%',
    usageSeriesColor: (key, index) => 'slot:' + key + ':' + index,
  };
  vm.createContext(box);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.updateFoot = updateUsageGridFoot;', box);

  const makeEl = () => {
    const classes = new Set();
    return {
      textContent: '', style: {}, hidden: false, classes,
      classList: {
        toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
        remove: (name) => { classes.delete(name); },
      },
    };
  };
  const foot = makeEl();
  const children = {
    '.wbs-session-usage-grid-chip': makeEl(),
    '.wbs-session-usage-grid-label': makeEl(),
    '.wbs-session-usage-grid-row-value': makeEl(),
    '.wbs-session-usage-grid-row-pct': makeEl(),
  };
  foot.querySelector = (selector) => children[selector] || null;
  box.conversationUsage.gridWindow = { querySelector: (selector) => (selector === '.wbs-session-usage-grid-foot' ? foot : null) };
  const info = {
    model: {
      pct: 54,
      parts: parts([
        ['conversation', '对话消息', 128600],
        ['tools', '工具及子智能体', 16400],
      ]),
      percents: [42.7, 10.1],
    },
    freeTokens: 46000,
  };

  box.updateFoot('tools', info);
  assert.equal(foot.hidden, false);
  assert.equal(children['.wbs-session-usage-grid-chip'].style.background, 'slot:tools:1', '色块取该分类的色槽');
  assert.equal(children['.wbs-session-usage-grid-label'].textContent, '工具及子智能体');
  assert.equal(children['.wbs-session-usage-grid-row-value'].textContent, '16K');
  assert.equal(children['.wbs-session-usage-grid-row-pct'].textContent, '10.1%');
  assert.equal(foot.classes.has('is-free'), false);

  box.updateFoot('__free', info);
  assert.equal(children['.wbs-session-usage-grid-label'].textContent, '剩余');
  assert.equal(children['.wbs-session-usage-grid-row-value'].textContent, '46K');
  assert.equal(children['.wbs-session-usage-grid-row-pct'].textContent, '46.0%', '剩余百分比是 100 减总占比');
  assert.equal(foot.classes.has('is-free'), true, '剩余行走虚线色块');
  assert.equal(children['.wbs-session-usage-grid-chip'].style.background, '');

  box.updateFoot('', info);
  assert.equal(foot.hidden, true, '没有选中项时隐藏单行，不默认显示第一项');
  box.updateFoot('missing', info);
  assert.equal(foot.hidden, true, '找不到分类时隐藏单行');
  box.updateFoot('tools', info);
  assert.equal(foot.hidden, false, '重新选中后单行恢复');
  box.updateFoot('tools', { model: { parts: [] } });
  assert.equal(foot.hidden, true, '没有拆分时单行隐藏');
});

test('上下文明细标签英文切回中文可还原（保留中文 source，不把译文写进 i18n 记录）', () => {
  // 1. 网格底部单行
  const footStart = injectSource.indexOf('function updateUsageGridFoot(');
  const footEnd = injectSource.indexOf('function usageGridHot(');
  assert.ok(footStart > 0 && footEnd > footStart, '单行更新函数必须独立可测');
  const footBox = i18nSandbox({
    WBS_USAGE_GRID_FREE_KEY: '__free',
    conversationUsage: {},
    formatUsageTokens: (value) => Math.round(Number(value) / 1000) + 'K',
    formatUsagePercent: (value) => Number(value).toFixed(1) + '%',
    usageSeriesColor: (key, index) => 'slot:' + key + ':' + index,
  });
  vm.createContext(footBox);
  vm.runInContext(injectSource.slice(footStart, footEnd) + '\nthis.updateFoot = updateUsageGridFoot;', footBox);
  const makeNode = () => {
    const classes = new Set();
    return {
      textContent: '', style: {}, hidden: false,
      classList: {
        toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); },
        remove: (name) => { classes.delete(name); },
      },
    };
  };
  const foot = makeNode();
  const footChildren = {
    '.wbs-session-usage-grid-chip': makeNode(),
    '.wbs-session-usage-grid-label': makeNode(),
    '.wbs-session-usage-grid-row-value': makeNode(),
    '.wbs-session-usage-grid-row-pct': makeNode(),
  };
  foot.querySelector = (selector) => footChildren[selector] || null;
  footBox.conversationUsage.gridWindow = { querySelector: (selector) => (selector === '.wbs-session-usage-grid-foot' ? foot : null) };
  const info = {
    model: {
      pct: 54,
      parts: [
        { key: 'conversation', label: '对话消息', value: 128600 },
        { key: 'tools', label: '工具及子智能体', value: 16400 },
      ],
      percents: [42.7, 10.1],
    },
    freeTokens: 46000,
  };
  footBox.WBS_LANGUAGE = 'en';
  footBox.updateFoot('tools', info);
  const footLabel = footChildren['.wbs-session-usage-grid-label'];
  assert.equal(footLabel.textContent, 'Tools and subagents', '英文模式首次渲染即英文');
  footBox.WBS_LANGUAGE = 'zh';
  footBox.applyI18n(footLabel);
  assert.equal(footLabel.textContent, '工具及子智能体', '切回中文能还原原始中文标签');
  footBox.WBS_LANGUAGE = 'en';
  footBox.applyI18n(footLabel);
  assert.equal(footLabel.textContent, 'Tools and subagents', '再次切英文仍正确');
  footBox.WBS_LANGUAGE = 'en';
  footBox.updateFoot('__free', info);
  assert.equal(footLabel.textContent, 'Remaining', '剩余行英文');
  footBox.WBS_LANGUAGE = 'zh';
  footBox.applyI18n(footLabel);
  assert.equal(footLabel.textContent, '剩余', '剩余行切回中文');

  // 2. 小窗常驻明细行
  const heroStart = injectSource.indexOf('function renderUsageHeroBreakdown(metrics) {');
  const heroEnd = injectSource.indexOf('function renderUsageContextGrid(metrics) {');
  assert.ok(heroStart > 0 && heroEnd > heroStart, '明细渲染函数必须独立可测');
  const makeEl = (tag, cls, text) => {
    const node = {
      tagName: tag, className: cls || '', children: [], attrs: {}, hidden: false,
      style: { setProperty() {}, background: '' },
      classList: { toggle() {}, remove() {} },
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      get textContent() { return this._text || ''; },
      set textContent(v) { this._text = String(v); if (!v) this.children.length = 0; },
    };
    if (text !== undefined) node._text = String(text);
    return node;
  };
  const legend = makeEl('div', 'wbs-session-usage-hero-breakdown');
  const heroBox = i18nSandbox({
    WBS_USAGE_GRID_FREE_KEY: '__free',
    conversationUsage: { popover: { querySelector: (selector) => (selector === '.wbs-session-usage-hero-breakdown' ? legend : null) } },
    el: makeEl,
    usageBreakdownModel: () => ({
      pct: 54,
      parts: [
        { key: 'conversation', label: '对话消息', value: 128600 },
        { key: 'tools', label: '工具及子智能体', value: 16400 },
      ],
      percents: [42.7, 10.1],
    }),
    usageNumber: (value) => Number(value) || 0,
    usageSeriesColor: (key, index) => 'slot:' + key + ':' + index,
    usageRollContextText: (node, text) => { node.textContent = text; },
    formatUsageTokens: (value) => Math.round(Number(value) / 1000) + 'K',
    formatUsagePercent: (value) => Number(value).toFixed(1) + '%',
    usageGridHot() {},
  });
  heroBox.WBS_LANGUAGE = 'en';
  vm.createContext(heroBox);
  vm.runInContext(injectSource.slice(heroStart, heroEnd) + '\nthis.renderHero = renderUsageHeroBreakdown;', heroBox);
  heroBox.renderHero({ usedTokens: 145000, limitTokens: 191000 });
  const labels = () => {
    const found = [];
    const walk = (node) => {
      if (node.className === 'wbs-session-usage-grid-label') found.push(node);
      (node.children || []).forEach(walk);
    };
    walk(legend);
    return found;
  };
  assert.deepEqual(labels().map((n) => n.textContent), ['Messages', 'Tools and subagents', 'Remaining'], '明细标签首次英文');
  heroBox.WBS_LANGUAGE = 'zh';
  heroBox.applyI18n(legend);
  assert.deepEqual(labels().map((n) => n.textContent), ['对话消息', '工具及子智能体', '剩余'], '明细标签切回中文');
  // 源码层面确认标签不再直接把译文塞进 DOM/i18n 记录。
  assert.ok(injectSource.includes('label.textContent = slot.label; applyI18n(label);'), '底部单行保留中文原文并登记 i18n');
  assert.ok(!injectSource.includes("el('span', 'wbs-session-usage-grid-label', part.label)") ||
    injectSource.indexOf("applyI18n(legend)") > injectSource.indexOf("el('span', 'wbs-session-usage-grid-label', part.label)"),
  '明细行在构建后统一登记 i18n');
});

test('收起网格或移出模块时所有选中态一并消失', () => {
  const hideBody = injectSource.slice(
    injectSource.indexOf('function hideUsageContextGrid()'),
    injectSource.indexOf('function showUsageContextGrid()')
  );
  assert.ok(hideBody, '收起函数必须存在');
  assert.ok(hideBody.indexOf('node.hidden = true') >= 0, '隐藏网格窗口');
  assert.ok(hideBody.indexOf("usageGridHot('');") > hideBody.indexOf('node.hidden = true'),
    '先隐藏窗口再清选中态，避免收起前闪一帧全亮网格');
  assert.match(injectSource, /function hideUsageContextGrid\(\)[\s\S]{0,420}node\.hidden = true;[\s\S]{0,320}head\.classList\.remove\('is-active'\);[\s\S]{0,60}usageGridHot\(''\);/,
    '隐藏网格后同步缩回读数并清空所有选中态与底部单行');
  assert.match(injectSource, /listen\(document, 'mousemove', function \(event\) \{[\s\S]{0,520}hideUsageContextGrid\(\);/, '移出模块与网格联合区立即收起，由隐藏统一清选中');
  assert.doesNotMatch(injectSource, /scheduleHideUsageContextGrid/, '收起不挂延时');
  assert.match(injectSource, /if \(!key \|\| !model \|\| !model\.parts \|\| !model\.parts\.length\) \{\s*foot\.hidden = true;/,
    '无选中时底部单行隐藏');
});

test('悬浮高亮在数据刷新后原样保留', () => {
  // 格数不变时按签名增量更新；只有格子真变了才重放高亮，避免几百格每拍全量 toggle。
  const renderFn = injectSource.slice(
    injectSource.indexOf('function renderUsageContextGrid(metrics)'),
    injectSource.indexOf('function positionUsageContextGrid()')
  );
  assert.ok(renderFn, '渲染函数必须存在');
  assert.ok(renderFn.indexOf('while (cellsBox.children.length') < 0, '不再逐格增删 DOM');
  assert.match(renderFn, /var prevCount = conversationUsage\.gridCellsShown \|\| 0;/, '记录上次渲染的格数');
  assert.match(renderFn, /var rebuilt = prevCount !== info\.length \|\| !conversationUsage\.gridCells \|\| conversationUsage\.gridCells\.length !== info\.length;/, '只在格数变化或缓存缺失时重建');
  assert.match(renderFn, /var fragment = document\.createDocumentFragment\(\);/, '重建时用 fragment 一次挂载');
  assert.match(renderFn, /cellsBox\.textContent = '';\s*cellsBox\.appendChild\(fragment\);/, '一次性替换全部格子');
  assert.match(renderFn, /if \(codes\[i\] === code\) continue;/, '签名未变的格子跳过 DOM 写入');
  assert.match(renderFn, /var code = item\.key \+ '\|' \+ cls \+ '\|' \+ color;/, '签名覆盖键、类名与颜色');
  assert.match(renderFn, /if \(color\) cell\.style\.setProperty\('--wbs-cell-color', color\);/, '格子写入自己的分类色变量供高亮使用');
  assert.match(renderFn, /if \(changed\) usageGridHot\(hotKey, true\);/, '只有格子变化时才重放高亮');
  assert.match(renderFn, /else updateUsageGridFoot\(hotKey, conversationUsage\.gridInfo\);/, '数据无变化只刷新底部单行');
  assert.match(renderFn, /if \(rebuilt\) positionUsageContextGrid\(\);/, '格数变化时重排窗口尺寸');
  assert.match(renderFn, /if \(!stillThere\) hotKey = '';/, '分类消失时才清空高亮');
  assert.match(injectSource, /function usageGridHot\(key, force\) \{[\s\S]{0,160}if \(!force && conversationUsage\.gridHotKey === key\) return;/, 'force 用来绕开同键短路，重放才生效');
  assert.match(injectSource, /var cells = conversationUsage\.gridCells;\s*if \(!cells \|\| cells\.length !== conversationUsage\.gridCellsShown\) \{\s*cells = node\.querySelectorAll\(/, '高亮优先用缓存的格子数组，不每拍 querySelectorAll');
  // 指针划到标题、底部单行或非选择区时立即回全览；格子之间的 2px 缝隙保持，避免一路闪。
  assert.match(injectSource, /var key = usageGridHoverKey\(event\.target\);\s*if \(key !== null\) usageGridHot\(key\);/,
    '高亮只由当前命中的格子或明细行决定，未命中即回全览');
});


test('上下文占用百分比读数选中时轻微放大，且不动布局、可降级', () => {
  const headRule = (injectSource.match(/'\.wbs-session-usage-hero-head\{[^']*'/) || [''])[0];
  assert.ok(headRule, '读数基础规则必须存在');
  assert.match(headRule, /transform-origin:left center/, '以左缘为锚点放大，不左右跳动');
  assert.match(headRule, /transition:transform \.16s cubic-bezier\(\.2,\.8,\.2,1\)/, '与明细数字一致的短过渡');
  assert.match(injectSource, /'\.wbs-session-usage-hero-head\.is-active\{transform:scale\(1\.12\)\}'/,
    '悬浮读数查看全态总览时数字轻微放大');
  assert.match(injectSource, /@media \(prefers-reduced-motion:reduce\)\{\.wbs-session-usage-hero-head\{transition:none\}\}/,
    '减少动效时关闭读数缩放过渡');
  assert.match(injectSource, /:is\(html\[data-wbs-usage-motion="off"\],html\[data-wbs-lite="1"\]\) \.wbs-session-usage-hero-head\{transition:none\}/,
    '关闭动效或精简模式时关闭过渡');
  // 收起网格（含小窗关闭/强制隐藏）必须缩回，避免残留放大态。
  assert.match(injectSource, /popover && popover\.querySelector[\s\S]{0,120}\.wbs-session-usage-hero-head[\s\S]{0,220}head\.classList\.remove\('is-active'\);/,
    '收起网格时兜底移除读数放大态');
});

test('进入设置后占用网格与模型选择一样不再出现', () => {
  // 真实故障：模型选择进入设置即 closeUsageModelMenu 且悬浮触发器按 configuring 拦截，
  // 占用网格却没有同步门禁，设置模式里悬浮上下文模块仍弹出网格盖住样式面板。
  // 与模型选择同一套规则：进入设置即收起，设置期间悬浮也不再弹出。
  assert.match(injectSource, /if \(on\) \{\s*closeUsageModelMenu\(\);\s*hideUsageContextGrid\(\);[\s\S]{0,160}hideUsageQuotaTip\(\);\s*\}/,
    '进入设置时网格、模型菜单与额度浮层一并收起');
  const showFn = injectSource.slice(
    injectSource.indexOf('function showUsageContextGrid()'),
    injectSource.indexOf('function usageWindowLabel(length)')
  );
  const node = { hidden: true };
  const box = {
    conversationUsage: { configuring: true, popover: { hidden: false }, metrics: {} },
    usageGridNode: () => node,
    renderUsageContextGrid: () => {},
    positionUsageContextGrid: () => {},
  };
  vm.createContext(box);
  vm.runInContext(showFn, box);
  box.showUsageContextGrid();
  assert.equal(node.hidden, true, '设置模式下悬浮上下文模块也不能弹出网格');
  box.conversationUsage.configuring = false;
  box.showUsageContextGrid();
  assert.equal(node.hidden, false, '普通模式仍照常悬浮显示网格，不被误伤');
});

test('拖动或调宽 daddy 小窗时上下文明细窗口立即收起，单击双击不误收', () => {
  // 网格窗口按旧落点挂在 body 上，不跟小窗移动；拖动一开始就必须收起，
  // 否则小窗走了、网格留在原地。用真实处理器 + DOM 替身验证时序：
  // pointerdown 不收（单击/双击复位仍可悬浮看网格），第一次真正移动才收。
  function dragHarness(from, to, fnName) {
    const src = injectSource.slice(injectSource.indexOf(from), injectSource.indexOf(to));
    const handlers = { doc: {}, handle: {} };
    const grid = { hidden: false };
    const popover = {
      hidden: false,
      style: {},
      classList: { add() {}, remove() {} },
      getBoundingClientRect() { return { left: 100, top: 100, width: 240, height: 300 }; },
    };
    const handle = {
      addEventListener(type, fn) { handlers.handle[type] = fn; },
      removeEventListener(type) { delete handlers.handle[type]; },
      setPointerCapture() {},
      releasePointerCapture() {},
    };
    const box = Object.assign({
      conversationUsage: { interacting: false },
      popover,
      handle,
      document: {
        addEventListener(type, fn) { handlers.doc[type] = fn; },
        removeEventListener(type) { delete handlers.doc[type]; },
      },
      window: { getComputedStyle: () => ({ left: '100px', top: '100px', width: '240px', height: '300px' }), innerWidth: 1440, innerHeight: 900 },
      listen(target, type, fn) { (target === handle ? handlers.handle : handlers.doc)[type] = fn; },
      hideUsageContextGrid() { grid.hidden = true; },
      pinUsageDetail() {},
      scheduleHideUsageDetail() {},
      positionUsageSliderConfig() {},
      clampUsagePopover(left, top) { return { left, top }; },
      usageSyncWidthClasses() {},
      saveUsagePopoverPos() {},
      positionUsagePopover() {},
      clearUsagePopoverPos() {},
      USAGE_POPOVER_MIN_WIDTH: 140,
      USAGE_POPOVER_MAX_WIDTH: 420,
      isFinite,
      parseFloat,
      Math,
      Date,
    });
    vm.createContext(box);
    vm.runInContext(src + '\nthis.start = ' + fnName + ';', box);
    box.start(popover, handle);
    return { handlers, grid };
  }

  const drag = dragHarness('function wireUsagePopoverDrag(', 'function wireUsagePopoverResize(', 'wireUsagePopoverDrag');
  drag.handlers.handle.pointerdown({ button: 0, clientX: 200, clientY: 110, pointerId: 1, cancelable: true, preventDefault() {}, target: {} });
  assert.equal(drag.grid.hidden, false, '按下标题栏不动，网格仍在，单击/双击复位不受影响');
  // 小于 3px 视为抖动，不算拖动。
  drag.handlers.doc.pointermove({ clientX: 201, clientY: 110, cancelable: true, preventDefault() {} });
  assert.equal(drag.grid.hidden, false, '几像素抖动不算拖动，不收网格');
  drag.handlers.doc.pointermove({ clientX: 260, clientY: 110, cancelable: true, preventDefault() {} });
  assert.equal(drag.grid.hidden, true, '真正开始拖动，网格立即收起');

  const resize = dragHarness('function wireUsagePopoverResize(', '// 布局顺序：模块顺序与瓦片顺序各自落盘', 'wireUsagePopoverResize');
  resize.handlers.handle.pointerdown({ button: 0, clientX: 100, clientY: 200, pointerId: 1, cancelable: true, preventDefault() {}, target: {} });
  assert.equal(resize.grid.hidden, false, '按下调宽手柄不动，网格仍在');
  resize.handlers.doc.pointermove({ clientX: 60, clientY: 200, cancelable: true, preventDefault() {} });
  assert.equal(resize.grid.hidden, true, '开始调宽同样收起网格');

  assert.match(injectSource, /if \(conversationUsage\.interactionKind === 'resize'\) \{\s*if \(conversationUsage\.resizeCleanup\) return;/,
    '拖动与调宽两套手势仍保持互斥，收网格不影响原手势状态');
});

test('未命中格子或明细行立即回全览，格子缝隙保持当前高亮', () => {
  const start = injectSource.indexOf('function usageGridHoverKey(target) {');
  const end = injectSource.indexOf('function usageGridHot(key, force) {');
  assert.ok(start > 0 && end > start, '命中判定必须是独立可测函数');
  const box = {};
  vm.createContext(box);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.hoverKey = usageGridHoverKey;', box);

  const targetWithKey = (key) => ({
    closest: (selector) => (/grid-cell|grid-row/.test(selector) ? { getAttribute: () => key } : null),
  });
  const gapTarget = {
    closest: (selector) => (selector.indexOf('grid-cells') >= 0 ? {} : null),
  };
  const neutralTarget = { closest: () => null };

  assert.equal(box.hoverKey(targetWithKey('conversation')), 'conversation', '命中格子取该分类键');
  assert.equal(box.hoverKey(targetWithKey('__free')), '__free', '剩余格子也有自己的键');
  assert.equal(box.hoverKey(targetWithKey('')), '', '格子没有键时按未选中处理');
  assert.equal(box.hoverKey(gapTarget), null, '格子间 2px 缝隙保持当前高亮，横划不闪');
  assert.equal(box.hoverKey(neutralTarget), '', '标题、底部单行与走廊都不算选中，回全览');
  assert.equal(box.hoverKey(null), '', '没有事件目标也回全览');
});

test('网格标题与底部单行不再是选中态，指针移上去立即清高亮', () => {
  const start = injectSource.indexOf('function usageGridNode() {');
  const end = injectSource.indexOf('// 明细指标常驻小窗、排在液罐右侧');
  assert.ok(start > 0 && end > start, '网格节点构造必须独立可测');
  const slice = injectSource.slice(start, end);
  assert.ok(slice.includes('function usageGridHoverKey(target) {'), '切片必须包含真实命中函数');
  assert.ok(slice.includes('function usageGridHot(key, force) {'), '切片必须包含真实高亮函数');

  const handlers = {};
  let footQueries = 0;
  const makeClassList = () => {
    const set = new Set();
    return {
      toggle(name, on) { if (on) set.add(name); else set.delete(name); },
      remove(name) { set.delete(name); },
      contains(name) { return set.has(name); },
    };
  };
  const makeFakeEl = (tag, cls, text) => {
    const node = {
      tagName: tag,
      className: cls || '',
      hidden: false,
      style: { setProperty() {} },
      children: [],
      attrs: {},
      classList: makeClassList(),
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      querySelector(selector) {
        if (this.className === 'wbs-session-usage-grid' && selector === '.wbs-session-usage-grid-foot') footQueries += 1;
        return findEl(this, selector);
      },
      addEventListener() {},
      removeEventListener() {},
      get textContent() { return this._text || ''; },
      set textContent(v) { this._text = String(v); },
    };
    if (text !== undefined) node._text = String(text);
    return node;
  };
  function matches(el, selector) {
    const m = /^\.([a-z0-9-]+)$/.exec(selector);
    return !!m && (' ' + (el.className || '') + ' ').indexOf(' ' + m[1] + ' ') >= 0;
  }
  function findEl(root, selector) {
    for (const child of root.children || []) {
      if (matches(child, selector)) return child;
      const nested = findEl(child, selector);
      if (nested) return nested;
    }
    return null;
  }

  const cellsBox = makeFakeEl('div', 'wbs-session-usage-grid-cells');
  const cellNode = (key) => {
    const cell = makeFakeEl('i', 'wbs-session-usage-grid-cell');
    cell.setAttribute('data-key', key);
    cell.toggles = [];
    const originalToggle = cell.classList.toggle;
    cell.classList.toggle = function (name, on) { cell.toggles.push([name, !!on]); return originalToggle.call(this, name, on); };
    return cell;
  };
  const cells = [cellNode('conversation'), cellNode('tools')];
  const rowNode = (key) => {
    const row = makeFakeEl('div', 'wbs-session-usage-grid-row');
    row.setAttribute('data-key', key);
    row.toggles = [];
    const originalToggle = row.classList.toggle;
    row.classList.toggle = function (name, on) { row.toggles.push([name, !!on]); return originalToggle.call(this, name, on); };
    return row;
  };
  const rows = [rowNode('conversation'), rowNode('tools')];
  const conversationUsage = {
    gridWindow: null,
    gridCells: cells,
    gridCellsShown: cells.length,
    gridInfo: {
      model: {
        pct: 54,
        parts: [
          { key: 'conversation', label: '对话消息', value: 128600 },
          { key: 'tools', label: '工具及子智能体', value: 16400 },
        ],
        percents: [42.7, 10.1],
      },
      freeTokens: 46000,
    },
  };
  const box = {
    Math, Number, String,
    WBS_LANGUAGE: 'zh',
    WBS_USAGE_GRID_FREE_KEY: '__free',
    conversationUsage,
    cellsBox,
    document: {
      querySelector: () => null,
      querySelectorAll: (selector) => (selector === '.wbs-session-usage-grid-row' ? rows : []),
    },
    el: makeFakeEl,
    mountPersistentOverlay() {},
    listen: (target, type, fn) => { handlers[type] = fn; },
    scheduleHideUsageDetail() {},
    applyI18n() {},
    formatUsageTokens: (value) => Math.round(Number(value) / 1000) + 'K',
    formatUsagePercent: (value) => Number(value).toFixed(1) + '%',
    usageSeriesColor: (key, index) => 'slot:' + key + ':' + index,
  };
  vm.createContext(box);
  vm.runInContext(slice + '\nthis.build = usageGridNode; this.hoverKey = usageGridHoverKey; this.hot = usageGridHot;', box);
  const node = box.build();
  assert.equal(node.hidden, true, '网格默认隐藏');

  // 符合真实选择器的 closest 目标：格子/明细行本身、缝隙走廊、标题与空隙。
  const cellTarget = (key) => ({
    closest(selector) {
      if (selector.indexOf('.wbs-session-usage-grid-cell') >= 0 || selector.indexOf('.wbs-session-usage-grid-row') >= 0) {
        return { getAttribute: (name) => (name === 'data-key' ? key : null) };
      }
      if (selector.indexOf('.wbs-session-usage-grid-cells') >= 0) return cellsBox;
      return null;
    },
  });
  const rowTarget = (key) => ({
    closest(selector) {
      if (selector.indexOf('.wbs-session-usage-grid-cell') >= 0 || selector.indexOf('.wbs-session-usage-grid-row') >= 0) {
        return { getAttribute: (name) => (name === 'data-key' ? key : null) };
      }
      return null;
    },
  });
  const gapTarget = { closest: (selector) => (selector.indexOf('.wbs-session-usage-grid-cells') >= 0 ? cellsBox : null) };
  const titleTarget = { closest: () => null };

  // 真实命中函数的返回值：格子/明细行/空格键/带键格子/标题/空隙/空目标。
  assert.equal(box.hoverKey(cellTarget('tools')), 'tools', '命中格子取分类键');
  assert.equal(box.hoverKey(rowTarget('conversation')), 'conversation', '命中明细行取分类键');
  assert.equal(box.hoverKey(cellTarget('__free')), '__free', '剩余格子有自己的键');
  assert.equal(box.hoverKey(cellTarget('')), '', '格子没有键时按未选中处理');
  assert.equal(box.hoverKey(gapTarget), null, '格子间隙保持当前高亮');
  assert.equal(box.hoverKey(titleTarget), '', '标题/单行/走廊回全览');
  assert.equal(box.hoverKey(null), '', '没有目标回全览');

  assert.equal(typeof handlers.mouseover, 'function', '网格有悬浮命中处理器');
  // 1. 命中格子：真实 usageGridHot 走完整高亮链路。
  handlers.mouseover({ target: cellTarget('tools') });
  assert.equal(conversationUsage.gridHotKey, 'tools', '真实高亮函数记录当前键');
  assert.equal(footQueries, 1, '底部单行联动更新一次');
  assert.equal(cells[1].classList.contains('is-hot'), true, '命中的格子点亮');
  assert.equal(cells[0].classList.contains('is-dim'), true, '其余格子变暗');
  assert.equal(rows[1].classList.contains('is-hot'), true, '对应明细行高亮');
  assert.equal(footQueries === 1 && cells[1].toggles.length > 0, true);
  const toolToggles = cells[1].toggles.length;
  const convToggles = cells[0].toggles.length;
  // 2. 重复命中同一个键：同键短路，不再重放 DOM 与单行。
  handlers.mouseover({ target: cellTarget('tools') });
  assert.equal(cells[1].toggles.length, toolToggles, '同键重复悬浮不重复 toggle');
  assert.equal(cells[0].toggles.length, convToggles, '同键重复悬浮不改其它格子');
  assert.equal(footQueries, 1, '同键重复悬浮不再更新底部单行');
  // 3. 缝隙：命中函数返回 null，处理器不调用高亮，保持原选中。
  handlers.mouseover({ target: gapTarget });
  assert.equal(conversationUsage.gridHotKey, 'tools', '缝隙保持当前高亮');
  assert.equal(footQueries, 1, '缝隙不触发重放');
  // 4. 标题/底部单行：命中函数返回空串，回全览。
  handlers.mouseover({ target: titleTarget });
  assert.equal(conversationUsage.gridHotKey, '', '标题回全览');
  assert.equal(footQueries, 2, '回全览刷新底部单行');
  assert.equal(cells[0].classList.contains('is-dim'), false, '所有格子恢复');
  assert.equal(cells[1].classList.contains('is-hot'), false, '取消高亮');
  assert.equal(rows[1].classList.contains('is-hot'), false, '明细行取消高亮');
  // 5. force 重放绕过同键短路（数据刷新后重放高亮用）。
  box.hot('', true);
  assert.equal(footQueries, 3, 'force 重放即使同键也更新');
});
