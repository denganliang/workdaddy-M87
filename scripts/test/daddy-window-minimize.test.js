'use strict';

// daddy 小窗新任务态与上下折叠：
//   1. 新建任务没有任何对话与用量时，上下文模块只留标题与液罐，读数与下方统计默认隐藏；
//      发出第一条消息（live）或已有历史用量后立刻显示；
//   2. 右上角不再有全局折叠按钮；上下文占用模块右上角自带折叠按钮：默认展开，
//      点击后只收起该模块为一行（标题 + 百分比），再次点击恢复；不动宽度与位置，
//      收起小窗回到默认展开态；
//   3. 任何宽度（含 140px 最窄档）标题与操作按钮（设置 / 图钉 / 复制）都同排显示。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daddyUiCss = fs.readFileSync(path.join(root, 'scripts/daddy-ui.css'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, `切片必须可定位：${startMarker} → ${endMarker}`);
  return injectSource.slice(start, end);
}

function makeHero() {
  const classes = new Set();
  const pct = { textContent: '' };
  const roll = { textContent: '', _wbsStatText: '' };
  const hero = {
    hidden: false,
    classes,
    get className() { return Array.from(classes).join(' '); },
    set className(value) {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach((name) => classes.add(name));
    },
    classList: {
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    querySelector(selector) {
      if (selector === '.wbs-session-usage-hero-pct') return pct;
      if (selector === '.wbs-session-usage-hero-pct-roll') return roll;
      return null;
    },
  };
  return { hero, pct, roll };
}

function heroSandbox() {
  const box = {
    conversationUsage: {},
    Math, Number, String, Array, Object, isFinite,
    wbsUsagePlacement: () => 'pop',
    usageNumber: (value) => Number(value) || 0,
    formatUsageTokens: (value) => Math.round(Number(value) / 1000) + 'K',
    formatUsagePercent: (value) => Number(value).toFixed(1) + '%',
    usageRollContextText: (node, text) => { node._wbsStatText = text; node.textContent = text; },
  };
  vm.createContext(box);
  vm.runInContext(
    slice('function usageTaskStarted(', 'function usageSection(') +
    '\nthis.renderHero = renderUsageContextHero; this.taskStarted = usageTaskStarted;',
    box,
    { filename: 'usage-hero-idle.extracted.js' }
  );
  return box;
}

test('新任务默认不显示上下文统计数字，开始任务后再显示', () => {
  const box = heroSandbox();
  const emptyMetrics = { contextPct: null, usedTokens: 0, limitTokens: 300000, contextLevel: 'is-ok' };
  const { hero, roll } = makeHero();
  box.conversationUsage.popover = {
    querySelector: (selector) => (selector === '[data-usage-section="context"]' ? hero : null),
  };

  box.renderHero(null, emptyMetrics);
  assert.equal(hero.classes.has('is-task-idle'), true, '新任务默认收起统计');
  assert.equal(roll.textContent, '—', '读数占位仍保留在视觉隐藏节点里');
  assert.match(injectSource, /\.wbs-session-usage-hero\.is-task-idle \.wbs-session-usage-hero-head,\.wbs-session-usage-hero\.is-task-idle \.wbs-session-usage-hero-breakdown\{display:none\}/,
    '新任务隐藏大数字读数与下方统计');
  assert.match(injectSource, /\.wbs-session-usage-hero\.is-task-idle \.wbs-session-usage-hero-side\{justify-content:flex-start\}/,
    '只留标题时标题文字靠上对齐');

  box.renderHero({ records: [], turns: [], models: [], calls: 0, tokens: 0, live: null }, emptyMetrics);
  assert.equal(hero.classes.has('is-task-idle'), true, '空状态仍视为新任务');

  box.renderHero({ live: { phase: 'waiting' } }, emptyMetrics);
  assert.equal(hero.classes.has('is-task-idle'), false, '发出第一条消息进入等待即显示统计');

  box.renderHero(null, emptyMetrics);
  box.renderHero({ records: [{ lastTokens: 1000 }], calls: 1, tokens: 1000 }, { contextPct: 1, usedTokens: 1000, limitTokens: 300000, contextLevel: 'is-ok' });
  assert.equal(hero.classes.has('is-task-idle'), false, '有历史用量时显示统计');

  box.renderHero(null, emptyMetrics);
  box.renderHero(null, { contextPct: 1, usedTokens: 1000, limitTokens: 300000, contextLevel: 'is-ok' });
  assert.equal(hero.classes.has('is-task-idle'), false, '只有已用 token 时也显示统计');
});

test('新任务悬浮上下文模块不弹出空占用网格', () => {
  const source = slice('function showUsageContextGrid()', 'function usageWindowLabel(');
  let opened = 0;
  const box = {
    Math, Number, String, Array, Object, isFinite,
    conversationUsage: { configuring: false, popover: { hidden: false }, metrics: { usedTokens: 0 } },
    get opened() { return opened; },
    usageGridNode() { opened += 1; return { hidden: true }; },
    renderUsageContextGrid() {},
    positionUsageContextGrid() {},
  };
  box.conversationUsage.popover.querySelector = () => ({
    classList: { contains: (name) => name === 'is-task-idle' },
  });
  vm.createContext(box);
  vm.runInContext(source + '\nthis.showGrid = showUsageContextGrid;', box);
  box.showGrid();
  assert.equal(box.opened, 0, '新任务不弹网格');
  box.conversationUsage.popover.querySelector = () => ({
    classList: { contains: () => false },
  });
  box.showGrid();
  assert.equal(box.opened, 1, '开始任务后悬浮照常弹网格');
});

test('取消右上角全局折叠按钮，上下文占用模块自带折叠入口', () => {
  assert.doesNotMatch(injectSource, /wbs-session-usage-minimize/, '标题栏不再有全局折叠按钮');
  assert.doesNotMatch(daddyUiCss, /wbs-session-usage-minimize/, '公共按钮样式里也去掉全局折叠按钮');
  assert.match(injectSource, /var configButton = el\('button', 'wbs-session-usage-config'\)/, '标题栏保留设置按钮');
  assert.match(injectSource, /var pinButton = el\('button', 'wbs-session-usage-pin'\)/, '标题栏保留图钉按钮');
  assert.match(injectSource, /var copyButton = el\('button', 'wbs-session-usage-copy'\)/, '标题栏保留复制按钮');
  assert.match(injectSource, /var heroCollapseButton = el\('button', 'wbs-session-usage-hero-collapse'\)/, '折叠按钮放进上下文占用模块');
  assert.match(injectSource, /heroCollapseButton\.title = '折叠上下文占用'[\s\S]{0,260}heroCollapseButton\.innerHTML = usageIcon\('chevron-up'\)/,
    '默认展开态显示折叠图标与文案');
  assert.match(injectSource, /hero\.appendChild\(heroCollapseButton\);/, '折叠按钮挂在上下文占用 hero 内');
  assert.match(injectSource, /titleActions\.appendChild\(configButton\);/, '设置按钮仍在标题操作区首位');
  assert.match(injectSource, /listen\(heroCollapseButton, 'click'[\s\S]{0,180}toggleUsageContextCollapsed\(\)/, '点击切换该模块折叠与展开');
  assert.match(injectSource, /is-context-collapsed'/, '折叠态用 is-context-collapsed 标记');
  assert.match(injectSource, /conversationUsage\.contextCollapsed = false;\s*applyUsageContextCollapsedState\(\);/, '收起小窗后重置折叠，下次打开回到展开态');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-bar,\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-breakdown\{display:none\}/,
    '折叠后藏起液罐与下方明细');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-side\{flex-direction:row;align-items:center/,
    '折叠后只留标题 + 百分比一行');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-pct-roll\{font-size:14px/,
    '折叠行内读数收小到单行高度');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero \.wbs-session-usage-hero-label\{align-self:center;line-height:1\.2\}/,
    '折叠行内标题与百分比一起垂直居中，不再标题贴顶、数字居中而错位');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-popover\.is-collapsed > :not\(/,
    '不再整窗隐藏标题栏以外的所有模块');
  assert.match(injectSource, /@container wbs-usage \(max-width:152px\)[\s\S]{0,1200}\.wbs-session-usage-copy\{display:inline-flex\}/,
    '最窄一档复制按钮仍显示');
  assert.match(injectSource, /@container wbs-usage \(max-width:152px\)[\s\S]{0,1200}\.wbs-session-usage-detail-title\{font-size:10px/,
    '最窄一档标题仍显示并收字号');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-detail-title\{display:none\}/, '任何档位都不隐藏 daddy小窗 标题');
  assert.doesNotMatch(injectSource, /conversationUsage\.minimized/, '折叠不再改宽度或记录最小化宽度');
  assert.match(daddyUiCss, /:is\(\.wbs-session-usage-config, \.wbs-session-usage-pin, \.wbs-session-usage-copy\)/,
    '标题栏三个按钮共用同一套图标盒样式');
});

test('上下文折叠真实切换类名与按钮状态，不改宽度和位置', () => {
  var gridHidden = 0;
  var tankKicked = 0;
  var kept = 0;
  const box = {
    Math, Number, String, Array, Object, isFinite, parseFloat,
    conversationUsage: {},
    usageIcon: (name) => 'icon:' + name,
    hideUsageContextGrid: () => { gridHidden += 1; },
    keepUsagePopoverInView: () => { kept += 1; },
    usageKickTank: () => { tankKicked += 1; },
    get gridHidden() { return gridHidden; },
    get tankKicked() { return tankKicked; },
    get kept() { return kept; },
  };
  const classes = new Set();
  const button = {
    title: '', innerHTML: '', attrs: {},
    setAttribute(key, value) { this.attrs[key] = String(value); },
  };
  const popover = {
    style: { width: '168px', left: '1256px', top: '117px', maxHeight: '735px' },
    classList: {
      add(name) { classes.add(name); },
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    querySelector: (selector) => (selector === '.wbs-session-usage-hero-collapse' ? button : null),
  };
  box.conversationUsage = { popover, contextCollapsed: false };
  vm.createContext(box);
  vm.runInContext(
    slice('function applyUsageContextCollapsedState()', 'function pinUsageDetail()') +
    '\nthis.api = { applyUsageContextCollapsedState, setUsageContextCollapsed, toggleUsageContextCollapsed };',
    box,
    { filename: 'usage-collapse.extracted.js' }
  );
  const api = box.api;

  api.applyUsageContextCollapsedState();
  assert.equal(button.title, '折叠上下文占用');
  assert.equal(button.attrs['aria-label'], '折叠上下文占用');
  assert.equal(button.attrs['aria-expanded'], 'true');
  assert.equal(button.innerHTML, 'icon:chevron-up', '展开态显示收起图标');
  assert.equal(classes.has('is-context-collapsed'), false);

  assert.equal(api.toggleUsageContextCollapsed(), true);
  assert.equal(classes.has('is-context-collapsed'), true, '点击后折叠上下文占用');
  assert.equal(button.title, '展开上下文占用', '折叠后按钮改为展开');
  assert.equal(button.attrs['aria-label'], '展开上下文占用');
  assert.equal(button.attrs['aria-expanded'], 'false');
  assert.equal(button.innerHTML, 'icon:chevron-down', '折叠态显示展开图标');
  assert.equal(box.gridHidden, 1, '折叠时收起占用网格');
  assert.equal(popover.style.width, '168px', '折叠不改宽度');
  assert.equal(popover.style.left, '1256px', '折叠不改位置');
  assert.equal(popover.style.top, '117px', '折叠不改顶部位置');
  assert.equal(popover.style.maxHeight, '735px', '折叠不改高度上限');

  assert.equal(api.toggleUsageContextCollapsed(), false);
  assert.equal(classes.has('is-context-collapsed'), false, '再次点击恢复展开');
  assert.equal(button.title, '折叠上下文占用');
  assert.equal(button.attrs['aria-expanded'], 'true');
  assert.equal(button.innerHTML, 'icon:chevron-up');
  assert.equal(box.tankKicked, 1, '展开后重新拉起液面循环');
  assert.equal(box.gridHidden, 1, '展开不额外收起网格');
  assert.equal(popover.style.width, '168px');
  assert.equal(popover.style.left, '1256px');
  assert.equal(popover.style.top, '117px');
});

test('上下文折叠按钮带完整 i18n 文案', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  assert.equal(sandbox.wbsTranslateString('折叠', 'en'), 'Collapse');
  assert.equal(sandbox.wbsTranslateString('展开', 'en'), 'Expand');
  assert.equal(sandbox.wbsTranslateString('折叠上下文占用', 'en'), 'Collapse context usage');
  assert.equal(sandbox.wbsTranslateString('展开上下文占用', 'en'), 'Expand context usage');
});
