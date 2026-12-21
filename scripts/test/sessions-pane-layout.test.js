'use strict';

// 会话页主界面排版契约（2026-12-14 改版）：
//   1. 组头不再显示「4 / 4」这类可见 / 总数计数，折叠三角常驻组头最左；
//   2. 批量条上的全选 / 同步 / 导出 / 删除常驻左对齐，未选中只置灰，不切 display；
//   3. 「其他设置」是按钮右侧展开的下拉菜单，不再是遮罩弹窗；菜单项 id 不变，
//      原有恢复备份 / 切回当前账号 / 导入 / 重复副本 / 清理已删除 / 刷新的绑定照旧；
//   4. 「同步定时任务」落在会话页主界面，执行范围是主题化下拉，不再进同步设置弹窗；
//   5. 下拉弹层与选中行只用主题令牌（--wb-color-text-primary 等），不引入外来蓝。
//   6. 同步设置里所有会写账号数据的操作（三种同步方式 + 目标账号 + 全部账号）
//      都要二次确认；开共享会话池这种会删重复副本的一步还要 700ms 冷却。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function sliceSource(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

test('组头不渲染可见 / 总数计数，折叠三角排在最前', () => {
  const code = sliceSource(
    '    function isTaskSessionRecordUI(s) {',
    '    function updateAutoCopyAllButton() {',
    'renderSessions'
  );
  // 搜索结果分组也用同一个类名，这里只认组头那处 data-sess-part 标记。
  assert.doesNotMatch(code, /data-sess-part="group-count"/, '组头不能再拼计数节点');
  assert.doesNotMatch(code, /groupCountText/, '计数变量不能留着当死代码');
  assert.match(code, /var groupToggleHtml = arr\.length \? sessGroupToggle\(groupKey, groupExpandedNow\) : ''/, '有会话的组常驻折叠三角');
  assert.match(code, /groupToggleHtml \+\s*\n?\s*\(batch/, '折叠三角必须排在组头最前');
});

test('批量操作整块移除，导出与删除下放到行和组头', () => {
  // 批量条 入口、全选、已选 N、同步、导出、删除、取消）整块拆掉：
  // 一条会话的同步走行内胶囊与连接图，导出/删除走行尾与组头。
  assert.doesNotMatch(injectSource, /id="wbs-sess-batchbar"/, '批量条容器必须移除');
  assert.doesNotMatch(injectSource, /id="wbs-sess-batch"/, '批量操作入口必须移除');
  assert.doesNotMatch(injectSource, /id="wbs-sess-check-all"/, '全选按钮跟着批量条一起移除');
  assert.doesNotMatch(injectSource, /id="wbs-sess-batch-count"/, '已选 N 计数跟着移除');
  assert.doesNotMatch(injectSource, /id="wbs-sess-copy"/, '批量同步按钮移除');
  assert.doesNotMatch(injectSource, /id="wbs-sess-export"/, '批量导出按钮移除');
  assert.doesNotMatch(injectSource, /id="wbs-sess-delete"/, '批量删除按钮移除');
  // 行尾顺序：连接胶囊 → 导出 → 删除 → 大小。
  const rowStart = injectSource.indexOf("(batch ? '' : sessLinkControl('session'");
  assert.ok(rowStart > 0, '行尾渲染必须可定位');
  const row = injectSource.slice(rowStart, rowStart + 260);
  assert.match(row, /sessLinkControl\('session'[\s\S]*sessRowExport\(s\) \+ sessRowDelete\(s\)/, '行尾顺序为 连接 → 导出 → 删除');
  // 组头：连接 → 导出 → 删除 → 大小 → 最近活动。
  assert.match(injectSource, /workspaceLink \+ sessGroupExport\(groupKey, 'workspace'\) \+ sessGroupDelete\(groupKey, 'workspace'\)/, '工作区组头要有导出与删除');
  assert.match(injectSource, /sessGroupExport\(taskKey, 'task'\) \+ sessGroupDelete\(taskKey, 'task'\) \+ sessGroupSize\(tasks\)/, '任务组头同样给导出与删除');
  assert.match(injectSource, /sessGroupSize\(arr\)/, '工作区组头要有大小合计');
  // 概要与分组的删除都走同一个预览 + token 路径，不新增后端接口。
  assert.match(injectSource, /function openDeleteModal\(/, '删除必须仍走两级确认');
});

test('概要行最左是全局折叠三角，只报会话数与总大小', () => {
  // 折叠按钮从工具栏挪到概要行最左，图标与组头同一个三角。
  const search = injectSource.slice(injectSource.indexOf('class="wbs-sess-search-row"'), injectSource.indexOf('class="wbs-sess-search-results"'));
  assert.doesNotMatch(search, /id="wbs-sess-fold"/, '工具栏里不能再有折叠按钮');
  const statusStart = injectSource.indexOf('<div class="wbs-sess-status" id="wbs-sess-status">');
  const statusEnd = injectSource.indexOf('id="wbs-sess-copy-progress"', statusStart);
  const status = injectSource.slice(statusStart, statusEnd);
  assert.ok(statusStart > 0, '概要行要常驻');
  assert.match(status, /id="wbs-sess-fold"[^>]*aria-expanded="true"/, '折叠按钮落在概要行');
  assert.match(status, /class="wbs-sess-grouptoggle wbs-sess-fold"/, '与组头共用同一个按钮类');
  assert.match(status, /viewBox="0 0 16 16"[\s\S]{0,320}M3\.6 6 8 10\.4 12\.4 6/, '图标与组头同一条三角路径');
  // 顺序：折叠按钮在最左，统计文字在其后。
  assert.ok(status.indexOf('wbs-sess-fold') < status.indexOf('wbs-sess-count'), '折叠按钮必须排在统计前面');
  // 概要保持常驻：不再是 hidden，也不被批量模式顶掉（批量条已移除）。
  assert.doesNotMatch(status, /<div class="wbs-sess-status" hidden>/, '概要行不能默认隐藏');

  const summary = injectSource.slice(injectSource.indexOf('    function updateSessionSummary(countEl) {'), injectSource.indexOf('    function isSharedPoolEnabledUI() {'));
  assert.match(summary, /共 <strong>' \+ sessionCopyCountText/, '要报会话数');
  assert.match(summary, /总大小 <strong>' \+ sessionCopySizeText/, '要报总大小');
  assert.doesNotMatch(summary, /已连接/, '不再报已连接数量');
  assert.match(summary, /共享池已开启/, '共享池开启时给状态标签');
  assert.match(summary, /只保留单份存储/, '共享池开启时说明单份存储');
  // 分隔不用圆点等特殊字符。
  assert.doesNotMatch(injectSource, /content:"·"/, '概要行不能再用圆点分隔符');
});

test('其他设置是下拉菜单，不再有遮罩弹窗', () => {
  assert.doesNotMatch(injectSource, /wbs-sess-other-modal/, '其他设置弹窗必须拆掉');
  assert.doesNotMatch(injectSource, /wbs-sess-other-dialog/, '弹窗样式不能留在样式表里');
  assert.doesNotMatch(injectSource, /aria-labelledby="wbs-sess-other-title"/, '弹窗标题节点不能残留');

  const menuStart = injectSource.indexOf('id="wbs-sess-other-menu"');
  assert.ok(menuStart > 0, '要有下拉菜单容器');
  const triggerId = injectSource.indexOf('id="wbs-sess-other"');
  const trigger = injectSource.slice(injectSource.lastIndexOf('<button', triggerId), triggerId + 160);
  assert.match(trigger, /aria-haspopup="menu"/, '入口按钮要声明弹出菜单');
  assert.match(trigger, /aria-expanded="false"/, '入口按钮要带展开状态');

  const menuEnd = injectSource.indexOf('id="wbs-sess-import-file"', menuStart);
  const menu = injectSource.slice(menuStart, menuEnd);
  assert.match(menu, /role="menu"/);
  // 菜单项 id 与原弹窗一致：恢复备份 / 切回当前账号 / 导入 / 重复副本 / 清理已删除 / 刷新
  ['wbs-sess-restore-backup', 'wbs-sess-reclaim-owner', 'wbs-sess-import', 'wbs-sess-duplicates', 'wbs-sess-purge', 'wbs-sess-refresh'].forEach(function (id) {
    assert.match(menu, new RegExp('role="menuitem"[^>]*id="' + id + '"|id="' + id + '"[^>]*role="menuitem"'), '菜单项缺失：' + id);
  });
  // 原来按 id 查元素的绑定都还在同一棵子树里，不需要改消费点。
  assert.match(injectSource, /sessionsPane\.querySelector\('#wbs-sess-restore-backup'\)/);
  assert.match(injectSource, /sessionsPane\.querySelector\('#wbs-sess-import'\)/);
});

test('同步方式三档是切换按钮，目标账号与连接图入口同一行', () => {
  const barStart = injectSource.indexOf('id="wbs-sess-syncbar"');
  const barEnd = injectSource.indexOf('id="wbs-sess-copy-progress"', barStart);
  const bar = injectSource.slice(barStart, barEnd);
  assert.match(bar, /id="wbs-sess-auto-automations"/, '同步定时任务开关要在主界面');
  assert.match(bar, /id="wbs-sess-official-scope-select"/, '执行范围要用下拉');
  assert.match(bar, /id="wbs-sess-official-list"/, '会话任务列表入口跟着这一行走');
  // 执行范围下拉的选项值必须与后端两个取值一致
  assert.match(bar, /<option value="per-account">/);
  assert.match(bar, /<option value="once">/);
  // 批量模式下与筛选行同级让位，不能和批量条抢一行
  assert.match(injectSource, /if \(syncbar\) syncbar\.hidden = !!on;/, '批量模式要收起这一行');

  // 同步设置不再有弹窗：三个互斥档位做成切换按钮，选中态走 aria-pressed。
  assert.doesNotMatch(injectSource, /wbs-sess-settings-modal/, '同步设置弹窗必须拆掉');
  assert.doesNotMatch(injectSource, /wbs-sess-mode-select/, '档位不能再是下拉框');
  const linkStart = injectSource.indexOf('id="wbs-sess-linkbar"');
  const linkEnd = injectSource.indexOf('id="wbs-sess-syncbar"', linkStart);
  const linkbar = injectSource.slice(linkStart, linkEnd);
  assert.match(linkbar, /id="wbs-sess-mode-seg" role="group" aria-label="同步方式"/, '三档用切换按钮组');
  assert.match(linkbar, /data-mode="off"/);
  assert.match(linkbar, /data-mode="session"/);
  assert.match(linkbar, /data-mode="pool"/);
  assert.match(linkbar, /aria-pressed="false"/, '切换按钮要声明按下态');
  assert.match(linkbar, /id="wbs-sess-targets-btn"/, '同步会话档要有目标账号入口');
  assert.match(linkbar, /id="wbs-sess-graph-btn"/, '连接图入口在这一行');
  // 连接统计挪到列表上方的汇总行，工具栏这一行只留控件。
  assert.doesNotMatch(linkbar, /wbs-sess-link-summary/, '工具栏不再重复连接统计');
  // 目标账号只在同步会话档出现：默认隐藏，由 renderSyncSettings 按档位开合。
  assert.match(linkbar, /id="wbs-sess-targetswrap" hidden/, '目标账号默认收起');
  assert.match(injectSource, /targetsWrap\.hidden = loading \|\| mode !== 'session';/, '只有同步会话档才显示目标账号');
  // 选中态与禁用态由 renderSyncSettings 一处决定。
  assert.match(injectSource, /seg\.querySelectorAll\('\.wbs-sess-seg-btn'\)/);
  assert.match(injectSource, /btn\.setAttribute\('aria-pressed', active \? 'true' : 'false'\)/);
});

test('任务列表入口不塞在执行范围里，窄档换行不拆开标签与下拉', () => {
  // 真实故障：入口按钮原本在 #wbs-sess-official-scope 内，窄档下执行范围那格整体换行，
  // 「执行范围」标签和下拉被拆到两行、按钮再单独一行，三行全是半空的。
  const barStart = injectSource.indexOf('id="wbs-sess-syncbar"');
  const barEnd = injectSource.indexOf('id="wbs-sess-copy-progress"', barStart);
  const bar = injectSource.slice(barStart, barEnd);
  const scopeStart = bar.indexOf('id="wbs-sess-official-scope"');
  const btnAt = bar.indexOf('<button class="wbs-sess-bbtn wbs-sess-official-list"', scopeStart);
  assert.ok(scopeStart > 0 && btnAt > scopeStart, '执行范围段与入口按钮必须可切');
  // 执行范围那格必须在按钮标签之前就闭合：否则入口按钮仍被包在里面，窄档会一起换行。
  const between = bar.slice(scopeStart, btnAt);
  assert.equal((between.match(/<\/div>/g) || []).length, 1, '入口按钮不能在执行范围那格里');
  assert.ok(!between.includes('<button'), '执行范围那格只留标签与下拉');
  // 执行范围那格不折行，下拉可收缩（selectedcontent 已有单行省略）。
  assert.match(injectSource, /\.wbs-sess-official-scope\{[^']*flex-wrap:nowrap[^']*min-width:0/, '执行范围那格不换行');
  assert.match(injectSource, /\.wbs-sess-official-scope \.wbs-sess-scope-select\{[^']*min-width:0[^']*max-width:190px/, '窄档优先让下拉自己收');
  // 入口按钮搬出后要自己按能力收起：.wbs-sess-bbtn 的 inline-flex 会盖掉 [hidden]。
  assert.match(injectSource, /\.wbs-sess-official-list\[hidden\]\{display:none!important\}/, '缺能力时必须真的消失');
  const rowStart = injectSource.indexOf('function updateOfficialScopeRow(');
  const rowEnd = injectSource.indexOf('function updateOfficialTaskNewBadge(', rowStart);
  assert.ok(rowStart > 0 && rowEnd > rowStart);
  assert.match(injectSource.slice(rowStart, rowEnd), /listBtn\.hidden = !sessionsState\.officialAutomations;/, '入口按钮跟着能力开合');
});

test('同步栏的标签按内容自适应，目标账号按钮带开合箭头', () => {
  // 真实故障：筛选行的 .wbs-sess-flabel 写死 width:28px（三列对齐用），同步行只有
  // 一列，28px 装不下「同步方式」「执行范围」，标签被压成竖排两行字。
  assert.match(injectSource, /\.wbs-sess-flabel\{font-size:12px;[^']*width:28px\}/, '筛选行仍要固定 28px 才和下拉对齐');
  assert.match(
    injectSource,
    /\.wbs-sess-linkbar \.wbs-sess-flabel,\.wbs-sess-syncbar>\.wbs-sess-flabel\{width:auto;[^']*white-space:nowrap\}/,
    '同步两行的标签必须按内容自适应且不折行'
  );
  // 目标账号按钮里必须留得下箭头：renderSyncSettings 只换 .wbs-sess-targets-label 的文字，
  // 直接写 button.textContent 会把箭头图标一起清掉，那一格又变回一段纯文字。
  assert.match(injectSource, /<span class="wbs-sess-targets-label" id="wbs-sess-targets-label">/, '标签要单独包一层');
  assert.match(injectSource, /class="wbs-sess-caret"[^>]*aria-hidden="true"/, '按钮里要有下拉箭头');
  assert.match(injectSource, /\.wbs-sess-targets-btn\[aria-expanded="true"\] \.wbs-sess-caret\{transform:rotate\(180deg\)\}/, '展开时箭头翻转');
  const start = injectSource.indexOf('function renderSyncSettings(');
  const end = injectSource.indexOf('function linkedCounts(', start);
  assert.ok(start > 0 && end > start);
  const body = injectSource.slice(start, end);
  assert.match(body, /targetsBtn\.querySelector\('\.wbs-sess-targets-label'\)/, '改文案要落到 label span 上');
  assert.ok(!/targetsBtn\.textContent =/.test(body), '不得再整块覆盖按钮内容');
  // 深色主题下箭头也要跟着主题第三级图标色，不能写死黑白。
  assert.match(body, /aria-busy'/, '忙态仍要发出去');
  const caretRule = injectSource.match(/\.wbs-sess-caret\{[^']*\}/);
  assert.ok(caretRule, '箭头样式必须可定位');
  assert.match(caretRule[0], /color:var\(--wb-icon-tertiary/, '箭头跟随主题图标色');
});

test('下拉弹层与选中行只用主题令牌，不引外来蓝', () => {
  assert.match(injectSource, /@supports \(appearance:base-select\)/, '原生下拉弹层要按能力接管');
  const baseStart = injectSource.indexOf('@supports (appearance:base-select)');
  const baseEnd = injectSource.indexOf("'.wbs-sess-seg-btn{", baseStart);
  const base = injectSource.slice(baseStart, baseEnd);
  assert.doesNotMatch(base, /--wb-accent-blue/, '弹层不能借宿主蓝');
  assert.match(base, /::picker\(select\)/, '弹层本体要上色');
  assert.match(base, /option:checked\{background:color-mix\(in srgb,var\(--wb-color-text-primary/, '选中项用主题文字色淡底');

  assert.doesNotMatch(injectSource, /\.wbs-sess-select:focus\{outline:none;border-color:var\(--wb-accent-blue/, '焦点色不能写死外来的蓝');
  assert.match(injectSource, /\.wbs-sess-row:has\(input:checked\)\{background:color-mix\(in srgb,var\(--wb-color-text-primary/, '选中行跟随主题文字色');
  assert.doesNotMatch(injectSource, /\.wbs-sess-row:has\(input:checked\)\{background:color-mix\(in srgb,var\(--wb-accent-blue/, '选中行不能再用外来蓝');
  assert.match(injectSource, /\.wbs-sess-row input\{margin:2px 0 0;accent-color:var\(--wb-button-primary-bg/, '勾选框用主题主色');
});

// ===== 菜单状态机：直接执行真实源码，验证开合 / Esc / 点外 / 选中项 =====
function fakeElement(id) {
  const listeners = { click: [], keydown: [], pointerdown: [] };
  return {
    id,
    hidden: true,
    attrs: { 'aria-expanded': 'false' },
    focused: false,
    setAttribute: function (name, value) { this.attrs[name] = String(value); },
    getAttribute: function (name) { return this.attrs[name]; },
    addEventListener: function (type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire: function (type, event) { (listeners[type] || []).forEach(function (fn) { fn(event); }); },
    focus: function () { this.focused = true; },
    querySelectorAll: function () { return this._items || []; },
    _items: [],
    contains: function () { return true; },
  };
}

function menuSandbox() {
  const code = sliceSource('    var sessMoreMenuOpen = false;', '    function wireSessionsPane() {', '其他设置菜单');
  const trigger = fakeElement('wbs-sess-other');
  const menu = fakeElement('wbs-sess-other-menu');
  const items = ['wbs-sess-restore-backup', 'wbs-sess-reclaim-owner', 'wbs-sess-import', 'wbs-sess-duplicates', 'wbs-sess-purge', 'wbs-sess-refresh']
    .map(function (id) {
      const item = fakeElement(id);
      item.hidden = false;
      item.disabled = false;
      return item;
    });
  menu._items = items;
  const documentListeners = [];
  const sandbox = {
    sessionsPane: {
      querySelector: function (sel) {
        if (sel === '#wbs-sess-other-menu') return menu;
        if (sel === '#wbs-sess-other') return trigger;
        return null;
      },
    },
    document: { activeElement: null },
    listen: function (target, type, fn, capture) { documentListeners.push({ target, type, fn, capture }); },
    Array,
    Object,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'inject-sessMoreMenu.js' });
  sandbox.wireSessMoreMenu();
  const outsideClick = documentListeners.find(function (entry) { return entry.type === 'pointerdown'; });
  return { trigger, menu, items, outsideClick, sandbox };
}

test('菜单打开后把焦点放到第一项，点外与 Esc 都能收起', () => {
  const { trigger, menu, items, outsideClick, sandbox } = menuSandbox();
  trigger.fire('click', { preventDefault: function () {}, stopPropagation: function () {} });
  assert.equal(menu.hidden, false, '点入口要展开菜单');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(items[0].focused, true, '展开后焦点落在第一项，键盘能接着走');

  assert.ok(outsideClick && outsideClick.capture === true, '点外收起要挂在捕获阶段');
  outsideClick.fn({ target: { closest: function () { return null; } } });
  assert.equal(menu.hidden, true, '点面板其它地方要收起');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  // Esc：收起并把焦点交回入口按钮
  trigger.focus = function () { trigger.focused = true; };
  trigger.fire('click', { preventDefault: function () {}, stopPropagation: function () {} });
  let prevented = false;
  menu.fire('keydown', { key: 'Escape', preventDefault: function () { prevented = true; }, stopPropagation: function () {} });
  assert.equal(prevented, true, 'Esc 要拦下默认行为');
  assert.equal(menu.hidden, true);
  assert.equal(trigger.focused, true, '收起后焦点回到入口');

  // 方向键在菜单项之间移动
  trigger.fire('click', { preventDefault: function () {}, stopPropagation: function () {} });
  sandbox.document.activeElement = items[0];
  menu.fire('keydown', { key: 'ArrowDown', preventDefault: function () {}, stopPropagation: function () {} });
  assert.equal(items[1].focused, true, 'ArrowDown 移到下一项');
  menu.fire('keydown', { key: 'End', preventDefault: function () {}, stopPropagation: function () {} });
  assert.equal(items[items.length - 1].focused, true, 'End 落到最后一项');
});

test('点菜单项先收起再执行，确认弹窗不会被菜单压住', () => {
  const { trigger, menu, items } = menuSandbox();
  trigger.fire('click', { preventDefault: function () {}, stopPropagation: function () {} });
  assert.equal(menu.hidden, false);
  const target = { closest: function (sel) { return sel === '[role="menuitem"]' ? items[2] : null; } };
  menu.fire('click', { target });
  assert.equal(menu.hidden, true, '选中任一项要立刻收起');
  assert.equal(menu.hidden, true);
});

// ===== 同步设置：所有会写账号数据的操作都要二次确认 =====
// 真实缺口：共享会话池那一档直接 toggleSharedPool(true)，绕过确认就开始备份、去重、
// 删重复副本；取消也回不到原档位。三档与目标账号统一收敛到一个确认入口。
function riskSource() {
  return sliceSource('    function confirmSessRisk(opts) {', '    function postSyncMode(mode, opts) {', 'confirmSessRisk');
}

test('三种同步方式的切换都要二次确认，开池不再直接发请求', () => {
  const code = sliceSource('    function setSyncMode(next) {', '    // 关池后再改档：', 'setSyncMode');
  assert.doesNotMatch(code, /toggleSharedPool\(true\)/, '池档不能绕过确认直接开池');
  assert.match(code, /confirmSharedPoolEnable\(\{ onCancel: function \(\) \{ renderSyncSettings\(\); \} \}\)/, '池档先确认，取消按真实档位画回');
  assert.equal((code.match(/confirmSessRisk\(\{/g) || []).length, 2, '关闭档与同步会话档各一次确认');
  assert.equal((code.match(/onCancel: function \(\) \{ renderSyncSettings\(\); \}/g) || []).length, 3, '三种方式取消后都要回到真实档');
  assert.match(code, /okText: '切换'/, '同步会话档的确定键写清结果，不写「确定」');
});

test('危险确认先置灰 700ms，焦点压在取消上', () => {
  const code = riskSource();
  assert.match(code, /okBtn\.classList\.toggle\('wbs-modal-danger', danger\)/, '危险档用红色确定键');
  assert.match(code, /okBtn\.disabled = danger;/, '危险档确定键先置灰');
  assert.match(code, /if \(okBtn\.disabled\) return;/, '置灰期间点下去不能提交');
  assert.match(code, /if \(serial !== sessionsState\.syncRiskSerial \|\| !okBtn\.isConnected\) return;/, '只认自己那一轮计时');
  assert.match(code, /\}, 700\);/, '700ms 之后才放开');
  assert.match(code, /cancelBtn\.focus\(\);/, '默认焦点在取消，回车不会替人确认');
});

test('取消确认退回真实档位，点确认先撤回退钩子', () => {
  const show = sliceSource('    function showSessModal(show) {', '    // 模型额度：守护进程给的整张表按行渲染', 'showSessModal');
  assert.match(show, /if \(wasOpen && sessionsState\.syncRiskCancel\)/, '只有真开着才回退，重复关闭不触发');
  assert.match(show, /sessionsState\.syncRiskCancel = null;\s*\n\s*riskCancel\(\);/, '关闭弹窗要执行回退钩子');
  const okPath = riskSource().slice(riskSource().indexOf('okBtn.onclick = function () {'));
  assert.ok(okPath.indexOf('sessionsState.syncRiskCancel = null;') > -1, '点确定要先撤钩子');
  assert.ok(
    okPath.indexOf('sessionsState.syncRiskCancel = null;') < okPath.indexOf('showSessModal(false);'),
    '撤钩子要早于关闭，否则关掉那一下就把档位画回旧值'
  );
});

test('目标账号与单条连接都要先确认，确认框列出落点账号', () => {
  const apply = sliceSource('    function applySessPop() {', '    function disconnectSessPop() {', 'applySessPop');
  assert.match(apply, /confirmSessRisk\(\{/, '应用前先确认');
  assert.match(apply, /submit: function \(\) \{ closeSessPop\(false\); saveSyncTargets\(uids\); \}/, '目标账号确认后才写');
  assert.doesNotMatch(apply, /\n      saveSyncTargets\(/, '不能有绕过确认的直接写入');
  assert.match(apply, /syncTargetScopeText\(uids\)/, '确认框把落点写成账号名单');
  assert.match(apply, /if \(!checked\.length\) \{ toast\('至少选择一个账号/, '非目标账号分支按 checked 守卫，uids 只在目标账号分支声明');
  assert.doesNotMatch(apply, /if \(!uids\.length\) \{ toast\('至少选择/, '连接分支不能用 undefined 的 uids.length，否则点应用直接抛错');
  assert.match(apply, /var itemUids = checked\.length >= syncSettingsAccounts\(\)\.length \? null : checked;/, '全选账号等价全部账号，写 null 哨兵');
  assert.match(apply, /syncTargetScopeText\(itemUids\)/, '确认框按哨兵渲染全部账号或名单');
  assert.match(apply, /submitSessConnection\(ctx, true, itemUids\)/, '连接也要确认后才提交');

  const rows = sliceSource('        vis.forEach(function (s) {', '        if (!arr.length) {', 'sessionRows');
  assert.match(rows, /var marked = !!s\.autoCopySession;/, '行连接态以服务端 autoCopySession 为准（已含禁用名单与工作区规则）');
  assert.doesNotMatch(rows, /var marked = !!s\.autoCopySession \|\| inherited/, '工作区规则不能把显式断开的会话画回已连接');
  const disconnect = sliceSource('    function disconnectSessPop() {', '    function submitSessConnection(', 'disconnectSessPop');
  assert.match(disconnect, /confirmSessRisk\(\{/, '断开先确认');
  assert.match(disconnect, /submitSessConnection\(ctx, false, null\)/, '确认后才断开');

  const scope = sliceSource('    function syncTargetScopeText(uids) {', '    function postSyncMode(mode, opts) {', 'syncTargetScopeText');
  assert.match(scope, /if \(!uids\) return sessTr\('全部账号'\);/, '不限账号时写明全部账号');
  assert.match(scope, /syncTargetAccounts\(uids\)/, '名单按账号名渲染，不写个数');
});

// ===== 二次确认的真实行为：直接跑 confirmSessRisk 源码 =====
function fakeNode(id) {
  const node = {
    id,
    textContent: '',
    innerHTML: '',
    disabled: false,
    hidden: false,
    isConnected: true,
    focused: false,
    style: {},
    attrs: {},
    classes: {},
    onclick: null,
  };
  node.classList = {
    add: function (name) { node.classes[name] = true; },
    remove: function (name) { delete node.classes[name]; },
    toggle: function (name, on) { node.classes[name] = !!on; },
    contains: function (name) { return !!node.classes[name]; },
  };
  node.setAttribute = function (name, value) { node.attrs[name] = String(value); };
  node.removeAttribute = function (name) { delete node.attrs[name]; };
  node.focus = function () { node.focused = true; };
  return node;
}

function riskSandbox() {
  const nodes = {
    title: fakeNode('title'),
    body: fakeNode('body'),
    ok: fakeNode('ok'),
    cancel: fakeNode('cancel'),
    mask: fakeNode('mask'),
    settings: fakeNode('settings'),
  };
  nodes.settings.hidden = true;
  const map = {
    '#wbs-sess-modal-title': nodes.title,
    '#wbs-sess-modal-body': nodes.body,
    '#wbs-sess-modal-ok': nodes.ok,
    '#wbs-sess-modal-cancel': nodes.cancel,
    '#wbs-sess-modal': nodes.mask,
    '#wbs-sess-settings-modal': nodes.settings,
  };
  const timers = [];
  const shown = [];
  const sandbox = {
    sessionsState: {},
    sessionsPane: { querySelector: function (sel) { return map[sel] || null; } },
    sessTr: function (value) { return value; },
    esc: function (value) { return String(value); },
    showSessModal: function (on) { shown.push(on); },
    closeSessPop: function () {},
    setBuildTimeout: function (fn, ms) { timers.push({ fn: fn, ms: ms }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(riskSource(), sandbox, { filename: 'inject-confirmSessRisk.js' });
  return { nodes, timers, shown, sandbox };
}

test('危险档计时未到点不动，计时到了才能提交', () => {
  const { nodes, timers, sandbox } = riskSandbox();
  let submitted = 0;
  sandbox.confirmSessRisk({
    title: '开启共享会话池',
    lines: ['会备份并合并重复副本'],
    okText: '备份并开启',
    danger: true,
    submit: function () { submitted += 1; },
  });
  assert.equal(nodes.ok.disabled, true, '危险档确定键先不可点');
  assert.equal(nodes.ok.classes['wbs-modal-danger'], true, '危险档要红色');
  assert.equal(nodes.cancel.focused, true, '焦点在取消');
  nodes.ok.onclick();
  assert.equal(submitted, 0, '置灰期间点确定不能提交');
  const timer = timers.find(function (entry) { return entry.ms === 700; });
  assert.ok(timer, '要挂 700ms 冷却');
  timer.fn();
  assert.equal(nodes.ok.disabled, false, '冷却结束才放开');
  nodes.ok.onclick();
  assert.equal(submitted, 1, '确认一次只提交一次');
  assert.equal(sandbox.sessionsState.syncRiskCancel, null, '点确定先撤掉回退钩子');
});

test('普通档不用等，取消的钩子由关闭弹窗执行', () => {
  const { nodes, timers, sandbox } = riskSandbox();
  let cancelled = 0;
  let submitted = 0;
  sandbox.confirmSessRisk({
    title: '关闭同步',
    lines: ['新会话不再同步'],
    okText: '关闭同步',
    onCancel: function () { cancelled += 1; },
    submit: function () { submitted += 1; },
  });
  assert.equal(nodes.ok.disabled, false, '非危险档不用等');
  assert.equal(timers.length, 0, '非危险档不挂冷却');
  assert.equal(typeof sandbox.sessionsState.syncRiskCancel, 'function', '要挂回退钩子');
  // 模拟 showSessModal(false) 里的取消路径
  sandbox.sessionsState.syncRiskCancel();
  assert.equal(cancelled, 1, '取消要执行回退');
  nodes.ok.disabled = false;
  sandbox.sessionsState.syncRiskCancel = function () { cancelled += 100; };
  nodes.ok.onclick();
  assert.equal(submitted, 1);
  assert.equal(cancelled, 1, '点确定之后回退钩子不能再跑');
});
