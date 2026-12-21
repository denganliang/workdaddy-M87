'use strict';

// 浮层层级与悬浮机器人拖动边界的回归守卫。
//
// 1) daddy 小窗钉住后曾被压到 z-index:9000，低于宿主顶栏
//    #workbuddy-menubar-container 的 10000，于是小窗顶部被窗口按钮盖住。
//    钉住只表示常显，层级仍必须在宿主之上、又低于本面板与模型菜单。
// 2) 机器人拖动边界曾被绑到会话区矩形，机器人被局限在对话窗口里，
//    够不到屏幕边缘。锚点与夹取必须回到整个视口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  assert.notEqual(end, -1, `样式规则 ${selector} 未闭合`);
  return injectSource.slice(start + needle.length, end);
}

function fabPositionApi(overrides) {
  const start = injectSource.indexOf('    var FAB_EDGE_GAP = 22;');
  const end = injectSource.indexOf('    function applyFabPosition(fab, right, bottom) {');
  assert.ok(start > 0 && end > start, '机器人夹取函数必须保持在同一段，便于单测切片');
  const opts = overrides || {};
  const nativeRow = opts.nativeRow == null ? null : opts.nativeRow;
  const sandbox = {
    PROFILE_ID: 'workbuddy-cn',
    window: { innerWidth: 1707, innerHeight: 912 },
    localStorage: { getItem() { return null; }, removeItem() {} },
    Math,
    Number,
    isFinite,
    document: {
      querySelector(selector) {
        if (/workbuddy-menubar-container|workbuddy-topbar/.test(selector)) {
          if (!opts.menubar) return null;
          return { getBoundingClientRect() { return Object.assign({ left: 0, top: 0, width: 1200, height: 30, right: 1200 }, opts.menubar); } };
        }
        if (/window-controls-container/.test(selector)) return opts.domControls ? {} : null;
        if (selector === '.titlebar-menu-row') return nativeRow == null ? null : { getBoundingClientRect() { return { height: nativeRow }; } };
        return null;
      },
    },
    WBS_COMPAT: {
      findConversationArea() {
        // 故意给一个比视口小、且四周都留边的会话区，模拟侧栏/详情面板展开。
        return { rect: { left: 300, right: 1300, top: 120, bottom: 780 }, kind: 'main' };
      },
    },
  };
  // nativeTitlebarInset 与主 IIFE 同作用域，但离这段切片很远，测试里单独取出来前置。
  const insetStart = injectSource.indexOf('    function nativeTitlebarInset() {');
  const insetEnd = injectSource.indexOf('    // 拖拽落点统一做视口夹紧', insetStart);
  assert.ok(insetStart > 0 && insetEnd > insetStart, '原生标题栏避让函数必须可单独切片');
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(insetStart, insetEnd) +
    injectSource.slice(start, end) +
    '\nthis.__fab = { fabAnchorOffsets, clampFabBottom, clampFabRight, nativeTitlebarInset };',
    sandbox,
    { filename: 'fab-position.extracted.js' }
  );
  return sandbox.__fab;
}

test('钉住的小窗必须压在宿主顶栏之上，又低于本面板与模型菜单', () => {
  const rule = cssRule('.wbs-session-usage-popover.is-pinned');
  const match = /z-index:(\d+)/.exec(rule);
  assert.ok(match, '钉住态必须显式声明层级');
  const z = Number(match[1]);
  // 宿主顶栏（#workbuddy-menubar-container）为 10000，低于它就会被窗口按钮盖住。
  assert.ok(z > 10000, `钉住层级 ${z} 必须高于宿主顶栏 10000`);
  // 滑条配置/网格 2147483001、模型菜单 2147483005，主面板根 2147483647：
  // 这些展开时要能盖住小窗，所以小窗层级必须低于它们。
  assert.ok(z < 2147483001, `钉住层级 ${z} 必须低于模型菜单等浮层，避免小窗挡住它们`);
  assert.equal(z, 2147483000, '钉住层级与小窗基础层一致，既高于宿主又不抢面板');
});

test('机器人锚点是整个视口的右下角，不随会话区偏移', () => {
  const fab = fabPositionApi();
  const anchor = fab.fabAnchorOffsets();
  assert.equal(anchor.right, 22);
  assert.equal(anchor.bottom, 22);
});

test('机器人可拖到屏幕四边，不被会话区矩形限制', () => {
  const fab = fabPositionApi();
  const w = 52, h = 32, gap = 22;
  // 右缘：right 下界是视口边距，机器人能贴到屏幕右缘。
  assert.equal(fab.clampFabRight(-999, w), gap, '能贴屏幕右缘');
  // 左缘：right 上界按视口宽度算，机器人能越过会话区左边界贴到屏幕左缘。
  assert.equal(fab.clampFabRight(9999, w), 1707 - w - gap, '能越过会话区贴屏幕左缘');
  // 底缘与顶缘同理，上界不受会话区 top 限制。
  assert.equal(fab.clampFabBottom(-999, h), gap, '能贴屏幕底缘');
  assert.equal(fab.clampFabBottom(9999, h), 912 - h - gap, '能越过会话区贴屏幕顶缘');
  // 会话区矩形（left 300 / top 120）如果还在生效，left 上界会是 1707-300-52-22=1333、
  // top 上界会是 912-120-32-22=738，上面的断言就会失败。
});

test('工作台顶部菜单栏是 DOM 安全区，避让高度取菜单栏下沿', () => {
  // WorkDaddy 顶部菜单栏（#workbuddy-menubar-container）高 30px、z-index 10000。
  // 只要它存在，小窗与机器人都必须让顶部 30px，即使同时存在 DOM 窗口按钮。
  const both = fabPositionApi({ domControls: true, menubar: { bottom: 30, height: 30 } });
  assert.equal(both.nativeTitlebarInset(), 30, '菜单栏存在时避让带为其 bottom');
  assert.equal(both.clampFabBottom(9999, 32), 912 - 32 - 30, '机器人顶缘停在菜单栏下方');
  // 菜单栏高度异常（0 或贴到 200 以下之外）时不误当作安全区。
  assert.equal(fabPositionApi({ menubar: { bottom: 0, height: 0 } }).nativeTitlebarInset(), 0);
  // 顶部避让靠几何安全区；机器人点开的主面板根必须保持最高层，不能被 9999 的小窗反盖。
  const rootRule = cssRule('.wbs-root[data-wbs-profile^="workbuddy-"]');
  const popRule = cssRule('.wbs-session-usage-popover[data-wbs-profile^="workbuddy-"],.wbs-session-usage-popover.is-pinned[data-wbs-profile^="workbuddy-"]');
  const rootZ = Number((/z-index:(\d+)/.exec(rootRule) || [])[1]);
  const popZ = Number((/z-index:(\d+)/.exec(popRule) || [])[1]);
  assert.equal(rootZ, 2147483647, '机器人面板所在根节点保持最高层级，压在小窗之上');
  assert.equal(popZ, 9999, 'WorkDaddy 小窗层级低于菜单栏 10000');
  assert.ok(rootZ > popZ, '机器人面板永远不会被 daddy 小窗遮挡');
});

test('原生标题栏窗口让出顶部一条带，DOM 窗口按钮窗口不让位', () => {
  // 工作台窗口：窗口按钮是 DOM、靠 z-index 盖住，不需要几何让位。
  assert.equal(fabPositionApi({ domControls: true }).nativeTitlebarInset(), 0, 'DOM 窗口按钮窗口返回 0');
  // 工作台 Agent 新窗口：没有 DOM 窗口按钮、有原生标题栏行，按钮由系统画在网页之上。
  assert.equal(fabPositionApi({ nativeRow: 32 }).nativeTitlebarInset(), 32, '原生标题栏窗口返回标题栏高度');
  assert.equal(fabPositionApi({ nativeRow: 0 }).nativeTitlebarInset(), 32, '标题栏高度为 0 时兜底 32px');
  assert.equal(fabPositionApi({}).nativeTitlebarInset(), 0, '既无 DOM 按钮也无标题栏行时返回 0');
});

test('原生标题栏窗口里机器人与小窗都不能钻进顶部按钮带', () => {
  const fab = fabPositionApi({ nativeRow: 32 });
  const h = 32;
  // 顶缘夹取上界按原生标题栏 32px 收口，而不是视口 22px 边距。
  assert.equal(fab.clampFabBottom(9999, h), 912 - h - 32, '机器人顶部停在原生标题栏之下');
  const domFab = fabPositionApi({ domControls: true });
  assert.equal(domFab.clampFabBottom(9999, h), 912 - h - 22, 'DOM 窗口按钮窗口仍可用满视口边距');
});

test('小窗夹取与落点应用都读原生标题栏避让带', () => {
  const clampSlice = injectSource.slice(
    injectSource.indexOf('    function nativeTitlebarInset() {'),
    injectSource.indexOf('    // 默认停靠落点只有一份来源')
  );
  assert.match(clampSlice, /topMin = Math\.max\(margin, nativeTitlebarInset\(\)\)/, '夹取下界抬到标题栏带');
  const applySlice = injectSource.slice(
    injectSource.indexOf('    function applyUsagePopoverPlacement(place) {'),
    injectSource.indexOf('    function rememberUsageDockPlacement')
  );
  assert.match(applySlice, /Math\.max\(Math\.round\(place\.top\), nativeTitlebarInset\(\)\)/, '固定落点也抬到标题栏带');
  const keepSlice = injectSource.slice(
    injectSource.indexOf('    function keepUsagePopoverInView() {'),
    injectSource.indexOf('    function syncUsagePopoverWidth')
  );
  assert.match(keepSlice, /Math\.max\(8, nativeTitlebarInset\(\)\)/, '内容上移时也不越过标题栏带');
});

test('机器人不再把会话区节点当作锚点观察对象', () => {
  assert.doesNotMatch(
    injectSource.slice(
      injectSource.indexOf('    function readFabAnchorNode() {'),
      injectSource.indexOf('    function fabAnchorOffsets() {')
    ),
    /findConversationArea/,
    '锚点读取不得再依赖会话区'
  );
});
