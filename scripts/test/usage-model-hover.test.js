'use strict';

// daddy 小窗模型选择：不再画成按钮，模型行悬浮即展开、指针离开联合区立即收起；
// 键盘聚焦仍可打开。菜单定位不得越过顶部菜单栏安全区。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daddyUiCss = fs.readFileSync(path.join(scriptsDir, 'daddy-ui.css'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(from, to, label) {
  const start = injectSource.indexOf(from);
  assert.ok(start > 0, `${label} 起点不存在`);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(end > start, `${label} 终点不存在`);
  return injectSource.slice(start, end);
}

function injectRule(needle) {
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到规则 ${needle}`);
  const end = injectSource.indexOf('}', start);
  return injectSource.slice(start + needle.length, end);
}

function hoverZone(rects) {
  const modelSection = { getBoundingClientRect() { return rects.section; } };
  const modelMenu = {
    hidden: !!rects.hidden,
    getBoundingClientRect() { return rects.menu; },
  };
  const popover = rects.popover ? { getBoundingClientRect() { return rects.popover; } } : null;
  const sandbox = { conversationUsage: { popover }, modelSection, modelMenu };
  const helpersStart = injectSource.indexOf('    function usageRectGapContains(');
  const helpersEnd = injectSource.indexOf('    // 上下文占用悬浮区');
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart, '矩形间隙命中辅助函数必须可切片');
  const src = injectSource.slice(helpersStart, helpersEnd) + '\n' + slice(
    '        function usageModelHoverZoneContains(x, y) {',
    "        listen(modelSection, 'mouseenter'",
    'hover zone'
  );
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__hit = usageModelHoverZoneContains;', sandbox);
  return sandbox.__hit;
}

test('模型触发器是无按钮外观的可聚焦 div，不再有箭头与 disabled 属性', () => {
  const markup = slice(
    '        var modelTrigger = el(\'div\', \'wbs-session-usage-model-trigger\');',
    '        popover.appendChild(modelSection);',
    'model trigger markup'
  );
  assert.match(markup, /setAttribute\('role', 'combobox'\)/);
  assert.match(markup, /setAttribute\('tabindex', '0'\)/);
  assert.match(markup, /setAttribute\('aria-haspopup', 'listbox'\)/);
  assert.match(markup, /setAttribute\('aria-expanded', 'false'\)/);
  assert.doesNotMatch(injectSource, /wbs-session-usage-model-chevron/, '箭头样式与节点都已移除');
  const render = slice('    function renderUsageModelSelector(popover, official) {', '    // 官方选择器/开关改完之后回读一次', 'renderUsageModelSelector');
  assert.match(render, /trigger\.classList\.toggle\('is-disabled', modelDisabled\)/);
  assert.match(render, /if \(modelDisabled\) trigger\.setAttribute\('aria-disabled', 'true'\);/);
  assert.match(render, /else trigger\.removeAttribute\('aria-disabled'\);/);
  assert.doesNotMatch(render, /trigger\.disabled\s*=/, '不再当按钮禁用');
  assert.doesNotMatch(injectSource, /listen\(modelTrigger, 'click'/, '点击不再切换下拉');
  assert.doesNotMatch(injectSource, /modelTrigger\.addEventListener\('click'/, '没有按钮点击展开');
});

test('模型行悬浮展开、聚焦可开，指针移出联合区立即收起', () => {
  const wiring = slice("        listen(modelSection, 'mouseenter'", "        listen(modelMenu, 'click'", 'model menu listeners');
  assert.match(wiring, /openUsageModelMenu\(true\)/, '鼠标进入模型行按悬浮方式打开');
  assert.match(wiring, /modelMenuHoverOpen = true;/, '键盘已打开时鼠标进入转由悬浮区接管');
  assert.match(wiring, /listen\(modelTrigger, 'focus',[\s\S]{0,420}?openUsageModelMenu\(false\)/, '键盘聚焦可打开');
  assert.match(wiring, /listen\(document, 'mousemove',[\s\S]{0,180}?!conversationUsage\.modelMenuHoverOpen\) return;/, '仅悬浮打开的菜单随移出收起');
  assert.match(wiring, /if \(usageModelHoverZoneContains\(event\.clientX, event\.clientY\)\) return;\s*closeUsageModelMenu\(\);/, '移出模型行与菜单联合区立即收起，不挂延时');
  assert.match(wiring, /listen\(document, 'mouseleave',[\s\S]{0,160}?closeUsageModelMenu\(\);/, '鼠标离开文档也立即收起');
  assert.doesNotMatch(injectSource, /scheduleCloseUsageModelMenu|clearUsageModelMenuClose|modelMenuCloseTimer|WBS_USAGE_FLOAT_HIDE_MS/, '模型列表不再保留延时收起');
  const open = slice('    function openUsageModelMenu(byHover) {', '    // ── 模型悬浮说明', 'openUsageModelMenu');
  assert.match(open, /menu\.hidden = false;/);
  assert.match(open, /conversationUsage\.modelMenuHoverOpen = !!byHover;/);
  const close = slice('    function closeUsageModelMenu() {', '    function openUsageModelMenu(byHover) {', 'closeUsageModelMenu');
  assert.match(close, /menu\.hidden = true;/);
  assert.match(close, /conversationUsage\.modelMenuHoverOpen = false;/);
  assert.match(slice('      modelMenuHoverOpen: false,', '    }', 'modelMenu state'), /modelMenuHoverOpen: false/);
});

test('模型悬浮区是模块实时矩形外扩的遮罩：贴近边缘、遮罩与菜单间 ≤32px 走廊都算，小窗其他区域不算', () => {
  // 模块 100..220 × 100..120，遮罩外扩 14px → 86..234 × 86..134。
  const section = { left: 100, right: 220, top: 100, bottom: 120 };
  const below = hoverZone({ section, menu: { left: 90, right: 380, top: 166, bottom: 300 } });
  assert.equal(below(150, 110), true, '模型模块内');
  assert.equal(below(150, 130), true, '模块底边外 10px 仍在遮罩内，移向菜单时不会闪断');
  assert.equal(below(92, 110), true, '模块左侧外 8px 仍在遮罩内');
  assert.equal(below(150, 150), true, '遮罩底边到菜单顶边 32px 走廊算命中');
  assert.equal(below(150, 200), true, '菜单内');
  assert.equal(below(150, 70), false, '遮罩外且非走廊不算');
  assert.equal(below(500, 200), false, '联合区外');
  const within = hoverZone({ section, menu: { left: 90, right: 380, top: 196, bottom: 300 } });
  assert.equal(within(150, 160), false, '遮罩与菜单间隙超过 32px 不算');
  const wideGap = hoverZone({ section, menu: { left: 90, right: 380, top: 176, bottom: 300 } });
  assert.equal(wideGap(150, 150), false, '间隙 42px 已超上限');
  const above = hoverZone({ section, menu: { left: 90, right: 380, top: 10, bottom: 54 } });
  assert.equal(above(150, 70), true, '菜单在上方时遮罩顶边到菜单底边 32px 走廊');
  assert.equal(hoverZone({ section, menu: { left: 90, right: 380, top: 10, bottom: 34 } })(150, 70), false, '上方间隙超 32px 不算');
  assert.equal(hoverZone({ section, menu: { left: 90, right: 380, top: 166, bottom: 300 }, hidden: true })(150, 110), false, '菜单隐藏时不命中');
});

test('模块可拖动排序：遮罩按实时矩形计算，换序后旧位置失效、新位置生效', () => {
  // 同一份逻辑不记死坐标：模块换成第二行，遮罩跟着下移。
  const moved = { left: 100, right: 220, top: 200, bottom: 220 };
  const hit = hoverZone({ section: moved, menu: { left: 30, right: 84, top: 190, bottom: 320 } });
  assert.equal(hit(150, 110), false, '旧模块位置不再命中');
  assert.equal(hit(150, 212), true, '新位置模块内命中');
  assert.equal(hit(150, 188), true, '新位置模块上方遮罩仍命中');
  assert.equal(hit(150, 232), true, '新位置模块下方遮罩仍命中');
  assert.equal(hit(60, 250), true, '菜单内命中');
});

test('模型列表贴在小窗外侧时，只认模块遮罩、菜单与两者间的短走廊，小窗其他模块立即收起', () => {
  // 模块 272..488 × 120..144，遮罩 258..502 × 106..158。
  const section = { left: 272, right: 488, top: 120, bottom: 144 };
  const popover = { left: 260, right: 500, top: 80, bottom: 420 };
  const menu = { left: 60, right: 250, top: 110, bottom: 380 };
  const hit = hoverZone({ section, popover, menu });
  assert.equal(hit(360, 130), true, '模型模块内');
  assert.equal(hit(262, 130), true, '模块左缘外 10px 仍在遮罩内');
  assert.equal(hit(254, 130), true, '遮罩与菜单间 8px 走廊');
  assert.equal(hit(200, 200), true, '外侧菜单内');
  assert.equal(hit(300, 250), false, '小窗内其他模块（遮罩外）不算悬浮区，离开即收起');
  assert.equal(hit(40, 200), false, '离开遮罩、走廊与菜单后立即收起');
});

test('模型触发器样式透明无边框，悬停/展开都不恢复按钮外观', () => {
  const rule = injectRule('.wbs-session-usage-model-trigger{display:flex');
  assert.match(rule, /background:transparent/);
  assert.match(rule, /border:0/);
  assert.match(rule, /padding:0/);
  assert.match(rule, /height:auto/);
  assert.match(rule, /cursor:default/);
  const hover = injectRule('.wbs-session-usage-model-trigger:hover,.wbs-session-usage-model-trigger[aria-expanded="true"]{');
  assert.match(hover, /border-color:transparent/);
  assert.match(hover, /background:transparent/);
  assert.match(hover, /box-shadow:none/);
  const cssBlock = /\.wbs-session-usage-popover \.wbs-session-usage-model-trigger \{[\s\S]*?\n\}/.exec(daddyUiCss);
  assert.ok(cssBlock, 'daddy-ui.css 同步触发器样式');
  assert.match(cssBlock[0], /height: auto/);
  assert.match(cssBlock[0], /padding: 0/);
  assert.match(cssBlock[0], /border: 0/);
  assert.match(cssBlock[0], /background: transparent/);
  assert.match(cssBlock[0], /cursor: default/);
  const hoverBlock = /\.wbs-session-usage-popover \.wbs-session-usage-model-trigger:hover,[\s\S]*?\n\}/.exec(daddyUiCss);
  assert.ok(hoverBlock && /background: transparent/.test(hoverBlock[0]) && /border-color: transparent/.test(hoverBlock[0]));
});

test('模型下拉紧贴小窗外侧：零间隙、纵向对齐模型模块，夹在顶部安全区内', () => {
  const position = slice('    function positionUsageModelMenu() {', '    function renderUsageModelSelector(popover, official) {', 'positionUsageModelMenu');
  assert.match(position, /var topMin = Math\.max\(8, nativeTitlebarInset\(\)\);/);
  assert.match(position, /var popoverRect = popover\.getBoundingClientRect\(\);/);
  assert.match(position, /var gap = 0;/, '菜单与小窗之间零间隙，横移一步就进菜单');
  assert.match(position, /var modelSection = popover\.querySelector\('\.wbs-session-usage-model'\);[\s\S]{0,160}?modelSection\.getBoundingClientRect\(\)/,
    '取模型模块整块卡片的实时矩形');
  assert.match(position, /if \(popoverRect\.left - gap - width >= margin\) left = popoverRect\.left - gap - width;/, '优先贴小窗左侧');
  assert.match(position, /else if \(popoverRect\.right \+ gap \+ width <= vw - margin\) left = popoverRect\.right \+ gap;/, '其次贴小窗右侧');
  assert.match(position, /else if \(popoverRect\.top - gap - height >= topMin\) \{ left = popoverRect\.left; top = popoverRect\.top - gap - height; \}/, '两侧放不下再翻到上方');
  assert.match(position, /else if \(popoverRect\.bottom \+ gap \+ height <= vh - margin\) \{ left = popoverRect\.left; top = popoverRect\.bottom \+ gap; \}/, '最后翻到下方');
  assert.match(position, /Math\.round\(modelRect\.top\)/, '顶部对齐模型模块整块卡片，而不是触发条');
  assert.match(position, /menu\.style\.top = Math\.round\(Math\.max\(topMin, Math\.min\(top, vh - height - margin\)\)\) \+ 'px';/, '纵向夹回顶部菜单栏安全区');
});

test('上下文窗口与思考强度紧邻：不再叠加响应式 gap/padding-top 留白', () => {
  assert.doesNotMatch(injectSource, /\.is-narrow \.wbs-session-usage-think\{padding-top:/, '窄窗不再给思考强度额外加顶部留白');
  assert.doesNotMatch(injectSource, /\.is-wide \.wbs-session-usage-controls\{gap:/, '宽窗不再把控制区间距放大到 14px');
  assert.doesNotMatch(injectSource, /\.is-wide \.wbs-session-usage-think\{padding-top:/, '宽窗不再给思考强度额外加顶部留白');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-controls \{\s*gap: 10px;/, '控制区恢复 10px 紧凑间距');
  assert.match(injectSource, /\.wbs-session-usage-controls \.wbs-session-usage-think\{margin:0;padding:0;border:0\}/, '控制区内思考强度去掉独立上边距与边框');
});
