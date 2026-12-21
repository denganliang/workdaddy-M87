'use strict';

// 积分到期分布浮层的列顺序回归。
//
// 锁定的行为：
//   1. 从左到右依次为 天数、积分图标、积分、明细条；每行积分数字左侧带积分图标；
//   2. 头部不再显示「剩余天数 积分」提示小字；
//   3. CSS grid 四列宽度顺序与 DOM 顺序一致（天数 46px / 积分图标 14px / 积分 56px / 明细条伸缩）；
//   4. 底部不再显示任何汇总行（原有「N 个账号」以及未获取余额/不限量提示全部移除）；
//   4. 滚动条复用浮层通用配色（--wb-scrollbar-thumb 宿主一致链），内容溢出即常驻显示，
//      不再靠 .is-scrolling 临时显色。
//
// 这段 HTML 由面板周期刷新重建，只改 DOM 或只加样式会在几秒内被还原，
// 所以直接执行生成函数来断言，而不是断言源码字符串里有没有某个词。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return injectSource.slice(start, end);
}

// 渲染主体：从 popup.innerHTML 赋值到 popup.hidden 之前，逐字取自真实源码。
const RENDER_SOURCE = slice(
  '        popup.innerHTML = \'<div class="wbs-credit-summary-head">',
  '        popup.hidden = false;'
);

function renderSummary(overrides) {
  const sandbox = Object.assign({
    Date, Math, Number, String, Object, Array,
    popup: { innerHTML: '' },
    summary: {
      rows: [
        {
          days: 5,
          credits: 15,
          segments: [{ remaining: 15, expiresAt: Date.now() + 5 * 86400000 }],
        },
        {
          days: 24,
          credits: 794.21,
          segments: [{ remaining: 500, expiresAt: Date.now() + 24 * 86400000 }, { remaining: 294.21, expiresAt: Date.now() + 23 * 86400000 }],
        },
      ],
      accountCount: 2,
      unavailable: 0,
      unlimited: 0,
    },
    creditOpacity: function () { return 0.6; },
    creditSummaryTip: function () { return '额度提示'; },
    esc: function (v) { return String(v); },
    fmtCredits: function (v) { return Number(v).toFixed(2); },
    CREDIT_ICON: '<svg class="credit-icon" data-credit-icon></svg>',
  });
  if (overrides) Object.assign(sandbox.summary, overrides);
  vm.createContext(sandbox);
  vm.runInContext('(function () {' + RENDER_SOURCE + '})()', sandbox);
  return sandbox.popup.innerHTML;
}

test('积分到期浮层每行按 天数 → 积分 → 明细条 从左到右排列', () => {
  const html = renderSummary();
  const rowStarts = [];
  const marker = '<div class="wbs-credit-summary-row">';
  let from = 0;
  let at;
  while ((at = html.indexOf(marker, from)) !== -1) {
    rowStarts.push(at);
    from = at + marker.length;
  }
  assert.equal(rowStarts.length, 2, '两行数据都应渲染出数据行');
  rowStarts.forEach(function (start, index) {
    const next = rowStarts[index + 1] === undefined ? html.length : rowStarts[index + 1];
    const row = html.slice(start, next);
    const daysAt = row.indexOf('<span>');
    const iconAt = row.indexOf('wbs-credit-summary-icon');
    const creditsAt = row.indexOf('<b>');
    const barAt = row.indexOf('wbs-credit-summary-track');
    assert.ok(daysAt !== -1, '第 ' + (index + 1) + ' 行应有天数标签');
    assert.ok(iconAt !== -1, '第 ' + (index + 1) + ' 行积分数字左侧应有积分图标');
    assert.ok(creditsAt !== -1, '第 ' + (index + 1) + ' 行应有积分值');
    assert.ok(barAt !== -1, '第 ' + (index + 1) + ' 行应有明细条');
    assert.ok(daysAt < iconAt && iconAt < creditsAt && creditsAt < barAt,
      '第 ' + (index + 1) + ' 行顺序应为 天数→积分图标→积分→明细条，实际 ' + [daysAt, iconAt, creditsAt, barAt].join('/'));
    assert.match(row.slice(iconAt, creditsAt), /data-credit-icon/, '积分图标复用 CREDIT_ICON 矢量');
    assert.match(row.slice(iconAt, creditsAt), /aria-hidden="true"/, '装饰图标对读屏隐藏');
  });
});

test('积分到期分布不再渲染任何底部汇总行', () => {
  const html = renderSummary();
  assert.ok(!html.includes('个账号'), '不显示「N 个账号」');
  assert.ok(!html.includes('wbs-credit-summary-foot'), '底部汇总行整体不渲染');
  const withNotes = renderSummary({ unavailable: 1, unlimited: 2 });
  assert.ok(!withNotes.includes('wbs-credit-summary-foot'), '有未获取余额/不限量账号时底部这一行同样不渲染');
  assert.ok(!withNotes.includes('未获取余额'), '未获取余额提示不再显示');
  assert.ok(!withNotes.includes('个不限量'), '不限量提示不再显示');
  assert.ok(!injectSource.includes('wbs-credit-summary-foot'), '对应样式与模板一并移除');
});

test('积分到期浮层头部不再显示提示小字', () => {
  const html = renderSummary();
  const head = html.slice(0, html.indexOf('</div>'));
  assert.ok(head.includes('积分到期分布'), '标题保留');
  assert.ok(!head.includes('剩余天数'), '头部不应再出现「剩余天数 积分」提示小字');
  assert.ok(!head.includes('积分</span>'), '头部不应残留积分列说明小字');
});

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  return injectSource.slice(start + needle.length, end);
}

test('积分到期浮层 CSS 四列紧凑排列 天数→积分图标→积分→明细条', () => {
  const rule = cssRule('.wbs-credit-summary-row');
  assert.match(rule, /grid-template-columns:46px 14px 56px minmax\(30px,1fr\)/,
    '列宽应为 天数 46px、积分图标 14px、积分 56px、明细条伸缩，缩短各列之间的空白');
  assert.match(rule, /gap:6px/, '列间距收紧到 6px');
  assert.match(cssRule('.wbs-credit-summary-row>b'), /text-align:left/,
    '积分左对齐，紧跟天数列，不再右对齐留出大片空白');
});

test('积分到期浮层每行之间有描边分隔线，首行不重复', () => {
  const divider = cssRule('.wbs-credit-summary-row+.wbs-credit-summary-row');
  assert.match(divider, /border-top:1px solid var\(--wb-border-subtle\)/,
    '相邻行之间用浅色描边划分区域');
  // 首行规则本身不能带 border-top，否则顶部多出一条线且与标题挤在一起
  assert.doesNotMatch(cssRule('.wbs-credit-summary-row'), /border-top/,
    '首行不应重复描边');
});

const SCROLLBAR_THUMB = /var\(--wb-scrollbar-thumb,var\(--vscode-scrollbarSlider-background,rgba\(128,128,128,\.45\)\)\)/;

test('积分明细滚动条复用浮层通用配色，内容溢出即常驻显示', () => {
  const popover = cssRule('.wbs-credit-summary-popover');
  const chart = cssRule('.wbs-credit-summary-chart');
  // 标准 scrollbar-color：thumb 用宿主一致变量链、常驻可见，track 透明；
  // 浏览器只在内容溢出时绘制滚动条，天然满足「可滚动才显示」。
  assert.match(popover, new RegExp('scrollbar-color:' + SCROLLBAR_THUMB.source + ' transparent'),
    '浮层滚动条用已有变量链常驻显色，不再透明');
  assert.match(chart, new RegExp('scrollbar-color:' + SCROLLBAR_THUMB.source + ' transparent'),
    '明细区滚动条用已有变量链常驻显色，不再透明');
  assert.doesNotMatch(popover, /scrollbar-color:transparent transparent/,
    '浮层不再把滚动条设为全透明');
  assert.doesNotMatch(chart, /scrollbar-color:transparent transparent/,
    '明细区不再把滚动条设为全透明');
});

test('积分明细 webkit 滚动条常驻显色，去掉 is-scrolling 临时显色', () => {
  const start = injectSource.indexOf("':is(.wbs-credit-summary-popover,.wbs-credit-summary-chart)::-webkit-scrollbar{");
  assert.notEqual(start, -1, '找不到积分明细 webkit 滚动条规则');
  const end = injectSource.indexOf("',", start);
  const rule = injectSource.slice(start, end);
  // thumb 常驻用已有变量链，且用 !important 压过通用规则对浮层 thumb 的透明覆盖
  assert.match(rule, new RegExp('::-webkit-scrollbar-thumb\\{background:' + SCROLLBAR_THUMB.source + '!important;border-radius:3px\\}'),
    'webkit thumb 用已有变量链常驻显色、圆角 3px，与浮层通用样式一致');
  assert.match(rule, /!important/, '必须压过通用规则的透明覆盖');
  assert.doesNotMatch(rule, /\.is-scrolling/,
    '不再依赖 .is-scrolling 临时显色，内容溢出即显示');
  assert.doesNotMatch(rule, /--wb-icon-secondary/,
    '不再用旧的图标次级色');
});
