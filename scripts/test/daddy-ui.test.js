'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const scriptsDir = path.join(root, 'scripts');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');
const daemonSource = read('scripts/daemon.js');
const daddyUiCss = read('scripts/daddy-ui.css');
const notice = read('NOTICE');

function injectSlice(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, '找不到源码切片: ' + from + ' -> ' + to);
  return injectSource.slice(start, end);
}

function createInjectBuilder() {
  const start = daemonSource.indexOf('const INJECT_SOURCE_FILES = [');
  const end = daemonSource.indexOf('function injectWidgetManual()', start);
  assert.ok(start > 0 && end > start, '注入组装器必须保持独立边界');
  const cssPath = path.join(scriptsDir, 'daddy-ui.css');
  const reads = [];
  let cssStatOffset = 0;
  const instrumentedFs = {
    ...fs,
    readFileSync(file, encoding) {
      reads.push(path.resolve(String(file)));
      return fs.readFileSync(file, encoding);
    },
    statSync(file) {
      const stat = fs.statSync(file);
      if (path.resolve(String(file)) === cssPath) {
        return { mtimeMs: stat.mtimeMs + cssStatOffset, size: stat.size };
      }
      return stat;
    },
  };
  const sandbox = {
    fs: instrumentedFs,
    path,
    __dirname: scriptsDir,
    ACTUAL_PORT: 19456,
    API_TOKEN: 'test-token',
    DAEMON_VERSION: '0.0.0-test',
    PROFILE: {
      id: 'workbuddy-cn',
      kind: 'workbuddy',
      appName: 'WorkDaddy',
      capabilities: {},
    },
    diagnosticsEnabled: () => false,
    process: { platform: 'win32' },
    HOST: '127.0.0.1',
    rendererBridgeSource: () => '',
    injectionTargetConfig: () => ({ profile: 'workbuddy-cn' }),
    // 安装根解析属于 Windows 运行时发现（见 injection-target.test.js），这里固定返回，
    // 只关心 CSS 的内嵌与缓存签名。
    injectionTrustProfile: () => ({
      id: 'workbuddy-cn',
      kind: 'workbuddy',
      appName: 'WorkDaddy',
      capabilities: {},
    }),
    injectionInstallationRoot: () => '/Applications/WorkBuddy.app',
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + [
    'this.__build = buildInjectScript;',
    'this.__files = INJECT_SOURCE_FILES;',
  ].join('\n'), sandbox, { filename: 'daemon-inject.extracted.js' });
  return {
    build: sandbox.__build,
    files: sandbox.__files,
    reads,
    cssPath,
    setCssStatOffset(value) { cssStatOffset = value; },
  };
}

test('daddy UI CSS 自包含，不加载 CDN、字体或远程资源', () => {
  const cssWithoutComments = daddyUiCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(cssWithoutComments, /@import\b/i, '禁止外部样式表');
  assert.doesNotMatch(cssWithoutComments, /url\s*\(/i, '禁止远程或本地 url 资源');
  assert.doesNotMatch(cssWithoutComments, /https?:\/\//i, '运行时不能依赖网络');
  assert.match(daddyUiCss, /--wbs-ui-bg:/, '表面色使用语义令牌');
  assert.match(daddyUiCss, /--wbs-ui-accent:/, '强调色使用语义令牌');
  assert.match(daddyUiCss, /prefers-reduced-motion: reduce/, '尊重减少动态效果偏好');
  assert.match(daddyUiCss, /html\[data-theme="dark"\]/, '覆盖 WorkBuddy 深色主题');
  assert.match(daddyUiCss, /html\.cb-dark/, '覆盖 CodeDaddy 深色主题');
});

test('六套主题只有一份配色来源，正式胶囊与预览共享几何和动效', () => {
  // 配色表在 inject.js 的 USAGE_SLIDER_THEMES 里，applyUsageSliderStyle 把它内联
  // 写到浮层根节点。CSS 里再写一份逐主题规则就会出现「预览翡翠绿、真胶囊紫色」。
  for (const key of ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax']) {
    assert.match(injectSource, new RegExp(`key:\\s*'${key}'`), `${key} 主题已登记`);
  }
  assert.match(injectSource, /'--wbs-slider-fill':\s*[^,]*theme\.fill/, '填充渐变来自主题表（浅色用同表的 fillLight 变体）');
  assert.match(injectSource, /'--wbs-slider-energy-bg':\s*[^,]*theme\.energy/, '能量层渐变来自主题表');
  assert.match(injectSource, /'--wbs-usage-theme-rail':\s*theme\.rail/, '顶部光束来自主题表');
  assert.doesNotMatch(daddyUiCss, /\[data-usage-slider-style="[a-z]+"\]\s*\{[\s\S]{0,200}--wbs-usage-accent/, 'CSS 不再写第二份主题强调色');
  assert.doesNotMatch(injectSource, /\[data-usage-slider-style="[a-z]+"\] \.wbs-session-usage-(ctx|effort)\{--wbs-slider-fill/, 'CSS 不再写第二份胶囊填充');
  assert.match(daddyUiCss, /height:\s*24px;/, '轨道高度统一为 24px');
  assert.match(daddyUiCss, /width:\s*24px;\s*height:\s*24px;/, '手柄直径等于 24px 轨道高度');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-drift/, '填充不再常驻漂移，静态渐变省掉整条轨道每帧重绘');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-sheen/, '胶囊中间不再叠一道亮线');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-flow/, '横向亮带关键帧已删除');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-sweep[\s\S]{0,60}display:\s*none/, '旧扫光层被强制隐藏');
  // 主题只换颜色：几何、星尘、极光与粒子六套共用，不再按主题删层或改手柄形状。
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-stars\s*\{[\s\S]{0,200}display:\s*block/, '星尘层六套主题共用');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-stars\s*\{[\s\S]{0,260}overflow:\s*hidden/, '星点不会飘出胶囊圆角');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-star-twinkle/, '不再给每颗星单独挂无限闪烁');
  assert.doesNotMatch(daddyUiCss, /\.wbs-session-usage-slider-fill[\s\S]{0,420}animation:\s*wbs-ui-capsule-drift/, '填充不跑常驻动画');
  assert.doesNotMatch(daddyUiCss, /wbs-session-usage-slider-(?:stars|sparks|ticks)[\s\S]{0,120}display:\s*none !important/, '不再整层隐藏粒子');
  assert.match(daddyUiCss, /\.wbs-message-usage\.wbs-message-usage\s*\{[\s\S]*?font-size:\s*11px;/, '消息指标卡字号随分辨率收放');
  assert.match(daddyUiCss, /\.wbs-message-usage-stat-value\s*\{[\s\S]*?font-size:\s*13px;/, '消息指标数值保持可读');
  assert.match(daddyUiCss, /\.wbs-message-usage\.wbs-message-usage\s*\{[\s\S]*?max-width:\s*min\(100%, clamp\(380px, 34vw, 470px\)\);/, '消息卡宽度收窄并随视口自适应');
  assert.match(daddyUiCss, /\.wbs-message-usage\.wbs-message-usage\s*\{[\s\S]*?padding:\s*9px clamp\(/, '消息卡留白随视口自适应');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-line\s*\{[\s\S]{0,300}display:\s*grid;[\s\S]{0,300}grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\);/, '本轮/会话指标共用四列 1fr 网格，列列对齐且撑满卡片');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-pop\s*\{[\s\S]{0,220}right:\s*0;/, '悬浮层左右贴齐卡片，会话列与本轮列对齐');
  // 数值刷新只上下滚字，不放大：行高与列宽都不动，五列数字始终对齐。
  assert.match(daddyUiCss, /@keyframes wbs-stat-roll-in\s*\{[\s\S]{0,120}translateY\(100%\)/, '新数从下面滚进');
  assert.match(daddyUiCss, /@keyframes wbs-stat-roll-out\s*\{[\s\S]{0,140}translateY\(-100%\)/, '旧数往上滚出');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-stat-roll-(in|out)-(up|down)/, '不再按增减分两套方向：统一朝一个方向翻');
  assert.doesNotMatch(daddyUiCss, /\.wbs-stat-cell\.is-down/, '反向滚动的样式与类一并删除');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-stat-pop/, '放大脉冲已移除');
  assert.doesNotMatch(daddyUiCss, /\.wbs-stat-pulse/, '放大脉冲的类名与熔断规则一并删除');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-stat-roll\s*\{[\s\S]{0,240}clip-path:\s*inset\(0\)/, '滚字用 clip-path 裁切，基线不动');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-stat-roll\s*\{[\s\S]{0,240}display:\s*inline-block/, '滚字容器留在行内流里，宽度由新数决定');
  assert.match(daddyUiCss, /\.wbs-stat-roll-from\s*\{[\s\S]{0,160}position:\s*absolute/, '旧数是叠上去的一层，不参与布局');
  assert.match(daddyUiCss, /\.wbs-message-usage-stat-value\s*\{[\s\S]*?font-variant-numeric:\s*tabular-nums/, '数值等宽，滚字时列不抖');
  // 会话累计色必须从卡片强调色派生，不能读宿主正文变量：CodeDaddy 跟随 IDE
  // 主题时 --wb-color-text-primary 缺失或近黑，会让会话数值变成深色卡上的近黑字。
  const sessionValueRule = daddyUiCss.match(/\.wbs-message-usage \.wbs-message-usage-session \.wbs-message-usage-stat-value\s*\{[^}]*\}/);
  assert.ok(sessionValueRule, '会话数值有独立取色规则');
  assert.match(sessionValueRule[0], /color-mix\(in srgb,\s*var\(--wbs-message-ink,\s*var\(--wbs-message-accent\)\)/, '会话色从卡片强调色派生');
  assert.doesNotMatch(sessionValueRule[0], /--wb-color-text-primary/, '会话色不依赖宿主正文变量');
  // inject.js 里还有一份兜底 CSS：daemon 未把 daddy-ui.css 注入时页面实际用它。
  // 这份也必须同步，否则真机上会话数值仍是旧色。
  const fallbackRule = injectSource.match(/\.wbs-message-usage-session \.wbs-message-usage-stat-value\{[^}]*\}/);
  assert.ok(fallbackRule, 'inject.js 兜底样式里有会话数值规则');
  assert.match(fallbackRule[0], /color-mix\(in srgb,var\(--wbs-message-ink,var\(--wbs-message-accent\)\) 72%,transparent\)/,
    '兜底样式同样从强调色派生，不回退到 inherit');
});

test('daemon 把 daddy-ui.css 内嵌一次并纳入缓存签名', () => {
  const builder = createInjectBuilder();
  assert.ok(builder.files.includes('daddy-ui.css'), 'CSS 必须进入注入缓存签名');
  const first = builder.build();
  assert.doesNotMatch(first, /__WBS_DADDY_UI_CSS__/, '占位符必须全部替换');
  assert.equal(first.split('daddy UI surface layer').length - 1, 1, 'CSS 只能进入注入脚本一次');
  assert.match(first, /\.wbs-session-usage-popover\.wbs-session-usage-popover\s*\{/, '正式浮层样式已进入注入脚本');
  assert.doesNotThrow(() => new vm.Script(first), '拼接后的注入脚本必须通过语法解析');
  assert.equal(builder.reads.filter((file) => file === builder.cssPath).length, 1, '首次构建读取一次 CSS');

  builder.setCssStatOffset(1);
  const second = builder.build();
  assert.equal(builder.reads.filter((file) => file === builder.cssPath).length, 2, 'CSS 签名变化后必须重建缓存');
  assert.equal(second, first, '相同内容的重复构建保持输出稳定');
});

test('daddy-ui.css 进入四产品共享运行时清单', () => {
  const profiles = require('../profiles.js');
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('daddy-ui.css'), '构建清单必须携带独立 UI 层');
  assert.deepEqual(Object.keys(profiles.BUILD_PRODUCTS).sort(), [
    'codebuddy-cn',
    'codebuddy-intl',
    'workbuddy-ai',
    'workbuddy-cn',
  ], '四产品构建矩阵保持完整');
  for (const profileId of Object.keys(profiles.BUILD_PRODUCTS)) {
    assert.ok(profiles.BUILD_RUNTIME_FILES.includes('daddy-ui.css'), `${profileId} 共用同一份 CSS`);
  }
});

test('NOTICE 保留 shadcn、Element Plus 与 Lucide 的完整许可', () => {
  for (const text of [
    'shadcn/ui, MIT License',
    'Copyright (c) 2023 shadcn',
    'Element Plus 2.14.9, MIT License',
    'Copyright (c) 2020-PRESENT Element Plus',
    'Lucide 0.544.0, ISC License',
    'Cole Bemis 2013-2023',
    'Permission to use, copy, modify, and/or distribute this software for any',
  ]) {
    assert.ok(notice.includes(text), `NOTICE 缺少 ${text}`);
  }
  assert.match(notice, /Lucide\s+Contributors 2025/, 'NOTICE 保留 Lucide 贡献者版权行');
  assert.ok(injectSource.includes('var USAGE_ICONS = {'), 'Lucide 图标路径内联在注入脚本中');
  assert.ok(injectSource.includes('var USAGE_ROBOT_SVG = usageIcon(\'bot\');'), '机器人入口使用内联 SVG');
});

test('主题强调色挂到根节点，浮层外的 UI 也跟着主题走', () => {
  assert.match(injectSource, /rootEl\.style\.setProperty\('--wbs-theme-accent', vars\['--wbs-usage-accent'\]\);/,
    '主题强调色写到根节点，暂存/快捷短语不退回默认蓝');
  assert.match(injectSource, /rootEl\.setAttribute\('data-wbs-theme-accent', theme\.key\)/, '根节点同时记下当前主题');
  assert.match(injectSource, /listen\(window, 'wbs-usage-prefs', onUsagePrefsChanged\);[\s\S]{0,260}applyUsageSliderStyle\(\);[\s\S]{0,120}setBuildInterval\(syncConversationUsage, 800\);/,
    '启动即应用一次，关掉小窗也有主题色');
  assert.match(injectSource, /function setWbsUsagePref\(key, value\)[\s\S]{0,400}wbs-usage-prefs/, '换主题会广播，浮层外节点同步变色');

  // 真实执行 applyUsageSliderStyle：根节点必须拿到当前主题的强调色与主题名。
  const written = [];
  const rootAttrs = {};
  const makeNode = (owner) => ({
    style: { setProperty(name, value) { written.push({ owner: owner, name: name, value: value }); } },
    setAttribute(name, value) { if (owner === 'popover') written.push({ owner: 'popover-attr', name: name, value: String(value) }); },
  });
  const popover = makeNode('popover');
  const conversationUsage = {
    popover: popover,
    launcher: makeNode('launcher'),
    launcherUnit: makeNode('launcherUnit'),
    modelMenu: makeNode('modelMenu'),
    sliderConfig: makeNode('sliderConfig'),
  };
  const sandbox = {
    conversationUsage: conversationUsage,
    document: {
      documentElement: {
        className: '',
        getAttribute: () => '',
        style: { setProperty(name, value) { written.push({ owner: 'root', name: name, value: value }); } },
        setAttribute(name, value) { rootAttrs[name] = String(value); },
      },
      body: null,
      querySelectorAll: () => [],
    },
    window: { getComputedStyle: () => ({ backgroundColor: '' }) },
    wbsUsagePref: () => 'claude',
    wbsLiteModeActive: () => true,
    Date: Date, Object: Object, Array: Array, String: String, Number: Number, Math: Math, JSON: JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext([
    injectSlice('    var USAGE_SLIDER_THEMES = [', '    // 预览复用正式滑条的 DOM'),
    injectSlice('    function usageAccentSoft(hex, alpha) {', '    function collapseUsageDetailIfIdle() {'),
    'this.__applyUsageSliderStyle = applyUsageSliderStyle;',
  ].join('\n'), sandbox, { filename: 'inject-usage-theme.js' });
  sandbox.__applyUsageSliderStyle();
  const rootAccent = written.find((item) => item.owner === 'root' && item.name === '--wbs-theme-accent');
  assert.ok(rootAccent, '根节点写入 --wbs-theme-accent');
  assert.equal(rootAccent.value, '#d97757', '根节点拿到 Claude 主题强调色');
  assert.equal(rootAttrs['data-wbs-theme-accent'], 'claude', '根节点记录当前主题 key');
  const popoverStyle = written.find((item) => item.owner === 'popover' && item.name === '--wbs-usage-accent');
  assert.equal(popoverStyle && popoverStyle.value, '#d97757', '浮层同步主题强调色');
  const popoverStyleAttr = written.find((item) => item.owner === 'popover-attr' && item.name === 'data-usage-slider-style');
  assert.equal(popoverStyleAttr && popoverStyleAttr.value, 'claude');
});

test('显示内容与打开方式在深浅色下都适配，不出现白色亮片', () => {
  assert.match(injectSource, /\.wbs-usage-transfer-item\{[^']*background:var\(--wb-bg-popover,#fff\)/, '浅色是白卡片');
  assert.match(injectSource, /\.wbs-usage-transfer-col\{[^']*background:var\(--wb-bg-secondary/, '浅色框底用次级面');
  assert.match(injectSource, /\[data-usage-transfer="off"\] \.wbs-usage-transfer-item\{background:transparent;color:var\(--wb-icon-tertiary/,
    '隐藏框里的条目退成描边 + 灰字');
  assert.match(daddyUiCss, /\.wbs-usage-transfer-col \{[\s\S]{0,160}rgba\(255, 255, 255, \.035\)/, '深色框底换成白薄底，不是一块白底');
  assert.match(daddyUiCss, /\.wbs-usage-transfer-item \{[\s\S]{0,160}rgba\(255, 255, 255, \.07\)/, '深色条目压成半透明');
  assert.match(daddyUiCss, /\.wbs-usage-mode-seg \{[\s\S]{0,120}rgba\(255, 255, 255, \.05\)/, '深色分段轨道不能是白底');
});

test('暂存提示词与快捷短语跟机器人同一种语言', () => {
  assert.match(injectSource, /\.wbs-stash-inline\{[^']*background:transparent;cursor:pointer[^']*color:color-mix\(in srgb,var\(--wbs-theme-accent/,
    '暂存按钮不再是一块主色实心圆，改成透明底 + 主题强调色');
  assert.doesNotMatch(injectSource, /\.wbs-stash-inline\{[^']*background:var\(--wb-button-primary-bg\)/, '不再压主色底盘');
  assert.match(injectSource, /\.wbs-stash-inline:hover\{background:color-mix\(in srgb,var\(--wbs-theme-accent,#4d6bfe\) 11%,transparent\)/,
    'hover 才浮出淡强调色底与内描边');
  assert.match(injectSource, /\.wbs-explore-card\{[^']*border-radius:12px;background:color-mix\(in srgb,var\(--wbs-theme-accent/,
    '快捷短语弹窗与小窗同一套表面语言');
  assert.match(injectSource, /\.wbs-explore-item:hover\{background:color-mix\(in srgb,var\(--wbs-theme-accent/,
    '选项 hover 用主题色而不是灰色块');
  assert.match(injectSource, /\.wbs-explore-insert\{[^']*color:var\(--wbs-theme-accent/, '插入按钮用主题色');
  assert.match(injectSource, /html\.cb-dark \.wbs-explore-card[\s\S]{0,240}rgba\(32,33,38,\.96\)/,
    '深色下整块压暗，只留主题色点缀');
  assert.match(injectSource, /\.wbs-qp-insert-tooltip\{[^']*border-color:color-mix\(in srgb,var\(--wbs-theme-accent/, '插入提示气泡也跟着主题');
});

test('快捷短语弹层压过宿主浮层，插入提示仍排在卡片之后', () => {
  // 真实故障：CodeDaddy 的模型下拉是 z-index:1100，快捷短语弹层原为 22，整块被盖住；
  // WorkBuddy 宿主样式同样使用 1000–10200 档位。弹层与插入提示都挂在 body 上，
  // 必须抬到最上层，并靠 DOM 顺序保证提示气泡画在卡片之后。
  assert.match(injectSource, /\.wbs-explore-pop\{[^']*z-index:2147483647/,
    '快捷短语弹层抬到最上层，不被宿主浮层遮挡');
  const initSlice = injectSlice(
    '    var explorePopover = exploreBtn.querySelector(\'.wbs-explore-pop\');',
    '    var exploreMenu = mountExplorePopover(exploreBtn, explorePopover, qpInsertTooltip.hide);'
  );
  const overlayAt = initSlice.indexOf('mountPersistentOverlay(explorePopover)');
  const tooltipAt = initSlice.indexOf('mountQuickPhraseInsertTooltip(explorePopover)');
  assert.ok(overlayAt > 0 && tooltipAt > overlayAt, '弹层先挂 body，插入提示的气泡才能排在其后');

  // 真实执行 mountExplorePopover：弹层已在 body 时不能再次追加，否则会跑到提示气泡之后。
  const mountSource = injectSlice(
    '    function mountExplorePopover(button, popup, onClose) {',
    '    function mountQuickPhraseInsertTooltip(popup) {'
  );
  function makeMountNode(name) {
    const handlers = {};
    return {
      name: name,
      style: {},
      attrs: {},
      handlers: handlers,
      removed: false,
      parentNode: null,
      classList: {
        _set: {},
        add(n) { this._set[n] = true; },
        remove(n) { delete this._set[n]; },
        contains(n) { return !!this._set[n]; },
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] || null; },
      addEventListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
      removeEventListener(type, fn) { handlers[type] = (handlers[type] || []).filter((f) => f !== fn); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 }; },
      contains(target) { return target === this; },
      focus() {},
      remove() { this.removed = true; },
    };
  }
  function mountCase(parentIsBody) {
    const body = makeMountNode('body');
    const doc = makeMountNode('document');
    doc.body = body;
    const overlayCalls = [];
    const sandbox = {
      CAPS: { enhance: true },
      document: doc,
      window: { innerWidth: 1000, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
      mountPersistentOverlay(node) { overlayCalls.push(node); node.parentNode = body; },
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
      Math: Math, Object: Object, Array: Array, String: String, Number: Number,
    };
    vm.createContext(sandbox);
    vm.runInContext(mountSource + '\nthis.__mount = mountExplorePopover;', sandbox, { filename: 'inject-mount-explore.js' });
    const button = makeMountNode('button');
    const popup = makeMountNode('popup');
    popup.parentNode = parentIsBody ? body : null;
    const menu = sandbox.__mount(button, popup, () => {});
    return { menu: menu, popup: popup, button: button, overlayCalls: overlayCalls };
  }
  const attached = mountCase(true);
  assert.equal(attached.overlayCalls.length, 0, '弹层已在 body 时不能重复挂载，避免被挪到提示气泡之后');
  const detached = mountCase(false);
  assert.equal(detached.overlayCalls.length, 1, '弹层不在 body 时补挂到 body');
  assert.equal(detached.overlayCalls[0], detached.popup);
  detached.menu.destroy();
  assert.equal(detached.popup.removed, true, 'destroy 清理浮层节点');
});

test('暂存提示词与快捷短语按钮完全跟随主题，不再是一块白胶囊', () => {
  // 真实故障：applyThemeButtonColors() 把发送按钮的 --wb-button-primary-bg 内联到
  // 两枚插件按钮上；WorkBuddy 深色主题里这个变量是白色，于是「暂存提示词 / 快捷短语」
  // 变成两块白胶囊压在深色输入栏上，而且内联样式赢过 .wbs-stash-inline 的透明底。
  const fn = injectSource.slice(
    injectSource.indexOf('function applyThemeButtonColors()'),
    injectSource.indexOf('function positionStash()'),
  );
  assert.ok(fn.length > 0, '配色函数必须还在（供初始化与同步调用）');
  assert.doesNotMatch(fn, /--wb-button-primary-bg|--cb-button-primary/,
    '不能再把宿主主按钮色写进插件按钮');
  assert.doesNotMatch(fn, /\.style\.background\s*=\s*bg|\.style\.color\s*=\s*fg/,
    '不再内联 background/color');
  assert.match(fn, /stashBtn\.style\.background = ''[\s\S]{0,120}exploreBtn\.style\.color = ''/,
    '调用点仍要清掉历史内联样式，旧版本注入过的值才不会残留');
  // 透明底 + 主题强调色图标由 CSS 负责（深浅色都成立）。
  assert.match(injectSource, /\.wbs-stash-inline\{[^']*background:transparent/,
    '两枚按钮的底是透明的，跟随背后输入栏');
  assert.match(injectSource, /\.wbs-stash-inline\{[^']*color:color-mix\(in srgb,var\(--wbs-theme-accent/,
    '图标颜色来自当前主题强调色');
});

test('隐藏「模型选择」真的收起整行，全部隐藏时小窗自动收起', () => {
  // 真实故障：渲染侧确实写了 section.hidden，但 CSS 里 .wbs-session-usage-model 是
  // display:flex，压过 UA 的 [hidden]{display:none}，于是关掉模型选择后整行照旧在。
  assert.match(injectSource, /\.wbs-session-usage-popover \.wbs-session-usage-model\[hidden\]\{display:none\}/,
    '模型选择关掉后整行必须真的消失');
  assert.match(injectSource, /var off = wbsUsagePlacement\('models'\) === 'off';[\s\S]{0,120}section\.hidden = off \|\| !official;/,
    '渲染侧仍按「显示内容」收起模型行');
  // 全部隐藏：窗口里没有任何读数，自动收起，不再留一只空盒子挡会话。
  assert.match(injectSource, /var WBS_USAGE_WINDOW_MODULES = \['context', 'models', 'quota', 'contextSlider', 'thinkingSlider'\];/,
    '小窗可见模块清单与「显示内容」五项一致');
  assert.match(injectSource, /function closeUsageIfEmpty\(\)[\s\S]{0,420}setUsageDetailOpen\(false\);[\s\S]{0,40}return true;/,
    '空窗收口：没有任何可见模块时真正关闭小窗');
  assert.match(injectSource, /if \(conversationUsage\.configuring \|\| conversationUsage\.closingDetail\) return false;/,
    '设置模式与收起过程中不重复触发');
  assert.match(injectSource, /syncUsageAppearanceControls\(\);[\s\S]{0,220}closeUsageIfEmpty\(\);/,
    '在侧边栏改「显示内容」后立刻判定是否该收起');
  assert.match(injectSource, /if \(!on\) closeUsageIfEmpty\(\);/, '退出设置模式时补一次空窗收口');
  assert.match(injectSource, /var emptyState = el\('div', 'wbs-usage-empty'\);[\s\S]{0,340}显示内容已全部隐藏/,
    '主动点开图标时仍给出可操作说明，而不是留一只空盒子');
  const setModule = injectSlice('function setUsageModuleOn(', 'function usageTransferItem(');
  assert.doesNotMatch(setModule, /setUsageDetailOpen/, '显隐开关只改偏好，关闭统一走空窗收口');
  // 侧边栏那张「daddy小窗」卡片算小窗的操作面：点它、停它都不收起。
  assert.match(injectSource, /target\.closest\('\.wbs-usage-model-menu'\) \|\| target\.closest\('\.wbs-usage-card'\)/,
    '点侧边栏卡片不算点外部，窗口不跟着关');
  assert.match(injectSource, /var settingsCard = document\.querySelector\('\.wbs-usage-card'\);[\s\S]{0,220}settingsCard\.matches\(':hover'\)/,
    '指针停在卡片上时不自动收起');

  // 真实执行模型行渲染：关掉「显示内容 → 模型选择」或没有官方数据时整行 hidden。
  const renderSource = injectSlice(
    '    function renderUsageModelSelector(popover, official) {',
    '    // 官方选择器/开关改完之后回读一次'
  );
  function renderModelSection(placement, official) {
    let closed = 0;
    const section = { hidden: null, querySelector: () => null };
    const sandbox = {
      conversationUsage: {},
      wbsUsagePlacement: (key) => (key === 'models' ? placement : 'pop'),
      closeUsageModelMenu: () => { closed += 1; },
      noteUsageModelChange: () => {},
      usageModelRowInfo: () => ({ icon: '', tag: '' }),
      Math: Math, String: String, Object: Object, Array: Array,
    };
    vm.createContext(sandbox);
    vm.runInContext(renderSource, sandbox, { filename: 'inject-render-model-selector.js' });
    sandbox.renderUsageModelSelector(
      { querySelector: (sel) => (sel === '[data-usage-module="model"]' ? section : null) },
      official
    );
    return { hidden: section.hidden, closed: closed };
  }
  assert.equal(renderModelSection('off', { modelName: 'M' }).hidden, true, '关闭模型选择时模型行 hidden');
  assert.equal(renderModelSection('off', { modelName: 'M' }).closed, 1, '隐藏模型行时同时收起模型菜单');
  assert.equal(renderModelSection('pop', null).hidden, true, '没有官方模型数据时模型行 hidden');
  assert.equal(renderModelSection('pop', { modelName: 'M' }).hidden, false, '开启且有数据时显示模型行');
});

test('小窗能缩到很小，窄窗内容按容器宽度收口', () => {
  assert.match(injectSource, /USAGE_POPOVER_MIN_WIDTH = 140/, '最小宽度 140px');
  assert.match(injectSource, /USAGE_POPOVER_MAX_WIDTH = 520/, '最大宽度 520px');
  assert.match(injectSource, /container-type:inline-size;container-name:wbs-usage/, '浮层自己就是容器查询的容器');
  assert.match(injectSource, /@container wbs-usage \(max-width:268px\)/, '窄窗一级让位');
  assert.match(injectSource, /@container wbs-usage \(max-width:196px\)/, '极窄窗二级让位');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-detail-title\{display:none\}/,
    '任何档位都不隐藏 daddy小窗 标题');
  assert.match(injectSource, /@container wbs-usage \(max-width:152px\)[\s\S]{0,1200}\.wbs-session-usage-copy\{display:inline-flex\}/,
    '最窄一档复制整个会话按钮仍显示');
  assert.match(injectSource, /@container wbs-usage \(max-width:152px\)[\s\S]{0,1200}\.wbs-session-usage-detail-title\{font-size:10px/,
    '最窄一档标题收字号与四个按钮同排显示');
  assert.match(injectSource, /@container wbs-usage \(max-width:152px\)[\s\S]{0,1100}flex-basis:18px;width:18px;height:18px/,
    '最窄一档四个按钮收一档给标题让位');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-bar,\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-breakdown\{display:none\}/,
    '折叠上下文占用后藏起液罐与明细');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-context-collapsed \.wbs-session-usage-hero-side\{flex-direction:row;align-items:center/,
    '折叠后只留标题 + 百分比一行');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-copy\{display:none\}/,
    '任何档位都不再隐藏复制整个会话按钮');
  assert.match(injectSource, /--wbs-usage-tank-w:50px;--wbs-usage-tank-h:92px;/, '上下文占用圆柱体整体缩小');
  assert.match(injectSource, /\.is-narrow \.wbs-session-usage-hero\{--wbs-usage-tank-w:36px[^']*\}[\s\S]{0,120}\.is-narrow \.wbs-session-usage-hero-bar\{min-height:80px\}/,
    '窄窗圆柱体同步缩小');
  assert.match(injectSource, /\.wbs-usage-empty\[hidden\]\{display:none\}/, '空态也能被 hidden 收起');
  // 高度不再保底 240：小视口里把窗口撑出屏幕，就是「盖住会话」的另一种形态。
  assert.doesNotMatch(injectSource, /maxHeight: Math\.max\(240,/, '高度不再保底 240');
  assert.match(injectSource, /maxHeight: Math\.max\(140,/, '高度下限收到 140');
});

// issue #44 的反馈称「inject.js 漏掉 LOGOUT_SVG，导致注入脚本整体抛错、机器人点不了」。
// 打包期品牌化只替换文案、不会删常量；这里锁住「先声明后引用」，
// 避免以后重构账号页时把唯一一处图标定义丢掉，整段注入在 build 阶段直接抛错。
test('账号页「登录新账号」图标的常量必须先声明再引用', () => {
  const declaration = injectSource.indexOf('var LOGOUT_SVG =');
  const usage = injectSource.indexOf("+ LOGOUT_SVG + '<span>登录新账号</span>");
  assert.ok(declaration > 0, 'LOGOUT_SVG 必须在 inject.js 内声明');
  assert.ok(usage > declaration, 'LOGOUT_SVG 必须先声明、后引用，不能依赖运行期提升');
});

test('本地暂存兜底必须在会话页可见、可发送、可删除', () => {
  // CodeDaddy 没有 WorkBuddy 的官方队列接口：暂存按钮落 /api/stash 后必须有
  // 可见入口把内容取回来，否则用户看到的是「存了就消失」。
  assert.match(injectSource, /id="wbs-stash-card"/, '会话页要有本地暂存卡片');
  assert.match(injectSource, /data-stash-send=/, '每条暂存记录都能发送');
  assert.match(injectSource, /data-stash-del=/, '每条暂存记录都能删除');
  assert.match(injectSource, /'\/api\/stash-send'[\s\S]{0,260}mode: 'delete'/, '发送后删除同一条暂存记录');
  assert.match(injectSource, /'\/api\/stash-delete'/, '支持单独删除');
  assert.match(injectSource, /stashCard\.addEventListener\('click', onStashCardClick\)/, '列表事件走统一委托');
  const stashLoads = injectSource.match(/loadStashRecords\(\);/g) || [];
  assert.ok(stashLoads.length >= 3, '建面板、暂存成功、暂存开关变化后都会刷新列表');

  const source = injectSlice('var stashUi = ', 'function renderStashRecords(data) {');
  const sandbox = { getConversationId: () => 'S1', window: {}, normalizeQueueText: (v) => String(v || ''), stashIds: () => [], stashSigs: () => [] };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__scope = stashRecordsForCurrentScope; this.__ui = stashUi;', sandbox, { filename: 'stash-scope.extracted.js' });
  const data = {
    current: 'U1',
    records: [
      { key: 'a', uid: 'U1', conversationId: 'S1' },
      { key: 'b', uid: 'U2', conversationId: 'S1' },
      { key: 'c', uid: 'U1', conversationId: 'S2' },
      { key: 'd', uid: 'U1' },
    ],
  };
  assert.deepEqual(sandbox.__scope(data).map((r) => r.key), ['a', 'd'], '默认只显示当前账号与当前会话的暂存');
  sandbox.__ui.scope = 'all';
  assert.deepEqual(sandbox.__scope(data).map((r) => r.key), ['a', 'c', 'd'], '切到全部会话后显示当前账号全部会话暂存');
});

function uiElement() {
  const handlers = {};
  return {
    hidden: false,
    textContent: '',
    innerHTML: '',
    disabled: false,
    focused: false,
    attrs: {},
    handlers: handlers,
    setAttribute: function (key, value) { this.attrs[key] = String(value); },
    getAttribute: function (key) { return key in this.attrs ? this.attrs[key] : null; },
    addEventListener: function (type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    querySelector: function (sel) { return (this._q && this._q[sel]) || null; },
    focus: function () { this.focused = true; },
    classList: { _set: {}, add: function (n) { this._set[n] = true; }, remove: function (n) { delete this._set[n]; }, contains: function (n) { return !!this._set[n]; } },
  };
}

function stashPanelHarness() {
  const card = uiElement();
  const list = uiElement();
  const scope = uiElement();
  const count = uiElement();
  card._q = {
    '#wbs-stash-card-list': list,
    '#wbs-stash-scope': scope,
    '#wbs-stash-count': count,
  };
  const state = { card: card, list: list, scope: scope, count: count, calls: [] };
  let apiImpl = () => Promise.resolve({ current: 'U1', records: [] });
  const sandbox = {
    sessionsPane: { querySelector: (sel) => (sel === '#wbs-stash-card' ? card : null) },
    sessState: { stash: true },
    window: { __wbsAdapter: { currentActiveSessionId: 'S1', getConversationMessageQueue: () => ({ items: [] }) } },
    getConversationId: () => 'S1',
    normalizeQueueText: (value) => String(value || ''),
    stashIds: () => [],
    stashSigs: () => [],
    esc: (value) => String(value == null ? '' : value),
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
    applyI18n: () => {},
    api: (url, opts) => {
      state.calls.push({ url: url, opts: opts });
      return apiImpl(url, opts);
    },
    Promise, JSON, Date, Object, Array, String, Number, Math, Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSlice(
    '    var stashUi = {',
    '    function stashRecordByKey(key) {'
  ), sandbox, { filename: 'inject-stash-ui.js' });
  state.setApi = (fn) => { apiImpl = fn; };
  return { sandbox, card, list, scope, count, calls: state.calls, setApi: state.setApi };
}

test('暂存列表真实执行：按账号与会话过滤，队列条目与跨会话发送状态正确', () => {
  const h = stashPanelHarness();
  h.sandbox.renderStashRecords({
    current: 'U1',
    records: [
      { key: 'k1', uid: 'U1', conversationId: 'S1', preview: '第一条', savedAt: '2026-12-16T00:00:00.000Z' },
      { key: 'k2', uid: 'U1', conversationId: 'S1', queueItemId: 'q1', preview: '第二条', savedAt: '' },
      { key: 'k3', uid: 'U2', conversationId: 'S1', preview: '别的账号' },
      { key: 'k4', uid: 'U1', conversationId: 'S2', preview: '别的会话' },
    ],
  });
  assert.equal(h.card.hidden, false, '有暂存记录时显示卡片');
  assert.equal(h.count.textContent, '2');
  assert.equal(h.scope.textContent, '当前会话');
  assert.match(h.list.innerHTML, /data-key="k1"/);
  assert.match(h.list.innerHTML, /data-key="k2"/);
  assert.match(h.list.innerHTML, /class="wbs-stash-row is-queue" data-key="k2"/, '官方队列暂存带队列标记');
  assert.match(h.list.innerHTML, /data-stash-send="k2">发送</, '当前会话队列条目可发送');
  assert.doesNotMatch(h.list.innerHTML, /data-key="k3"/, '别的账号的暂存不显示');
  assert.doesNotMatch(h.list.innerHTML, /data-key="k4"/, '当前会话范围不显示别的会话');

  h.sandbox.stashUi.scope = 'all';
  h.sandbox.renderStashRecords(h.sandbox.stashUi.data);
  assert.equal(h.scope.textContent, '全部会话');
  assert.match(h.list.innerHTML, /data-key="k4"/, '切到全部会话后显示当前账号其他会话');
  assert.doesNotMatch(h.list.innerHTML, /data-key="k3"/, '切到全部会话也不显示别的账号');
  assert.match(h.list.innerHTML, /data-stash-send="k4" disabled title="请先切换到对应会话再发送"/, '跨会话发送禁用并说明原因');

  h.sandbox.stashUi.scope = 'current';
  h.sandbox.renderStashRecords({ current: 'U1', records: [{ key: 'k3', uid: 'U2', conversationId: 'S1', preview: '别的账号' }] });
  assert.equal(h.count.textContent, '0');
  assert.match(h.list.innerHTML, /当前会话暂无暂存 可切换到全部会话/);

  h.sandbox.sessState.stash = false;
  h.list.innerHTML = 'stale';
  h.sandbox.renderStashRecords({ current: 'U1', records: [{ key: 'k1', uid: 'U1', conversationId: 'S1', preview: '第一条' }] });
  assert.equal(h.card.hidden, true, '关闭暂存开关后隐藏卡片');
  assert.equal(h.list.innerHTML, 'stale', '关闭开关后不再渲染条目');
});

test('暂存异步加载：关闭开关后在途响应不回显，旧请求不覆盖新列表', async () => {
  const h = stashPanelHarness();
  let resolveFirst = null;
  h.setApi((url) => {
    if (url !== '/api/stash-list') return Promise.resolve({});
    return new Promise((resolve) => { resolveFirst = resolve; });
  });
  const pending = h.sandbox.loadStashRecords();
  h.sandbox.sessState.stash = false;
  h.card.hidden = false;
  h.list.innerHTML = 'old';
  resolveFirst({ current: 'U1', records: [{ key: 'k1', uid: 'U1', conversationId: 'S1', preview: '旧数据' }] });
  await pending;
  assert.equal(h.card.hidden, true, '在途响应回来时开关已关，不能把卡片重新显示');
  assert.equal(h.list.innerHTML, 'old', '关闭后不回填条目，也不能清空已有列表');

  h.sandbox.sessState.stash = true;
  let resolveA = null;
  let resolveB = null;
  h.setApi((url) => {
    if (url !== '/api/stash-list') return Promise.resolve({});
    if (!resolveA) return new Promise((resolve) => { resolveA = resolve; });
    return new Promise((resolve) => { resolveB = resolve; });
  });
  const first = h.sandbox.loadStashRecords();
  const second = h.sandbox.loadStashRecords();
  resolveB({ current: 'U1', records: [{ key: 'k2', uid: 'U1', conversationId: 'S1', preview: '新数据' }] });
  await second;
  assert.match(h.list.innerHTML, /新数据/);
  resolveA({ current: 'U1', records: [{ key: 'k1', uid: 'U1', conversationId: 'S1', preview: '旧数据' }] });
  await first;
  assert.match(h.list.innerHTML, /新数据/);
  assert.doesNotMatch(h.list.innerHTML, /旧数据/, '旧响应不能覆盖新列表');
});

function syncSettingsHarness() {
  const modeButtons = ['off', 'session', 'pool'].map((mode) => {
    const button = uiElement();
    button.attrs['data-mode'] = mode;
    return button;
  });
  const seg = uiElement();
  seg.querySelectorAll = (sel) => (sel === '.wbs-sess-seg-btn' ? modeButtons : []);
  const targetsWrap = uiElement();
  const targetsBtn = uiElement();
  const graphBtn = uiElement();
  const errorRow = uiElement();
  errorRow.hidden = true;
  const calls = { api: [], refresh: 0, rendered: 0, renderConnGraph: 0, renderSessions: 0, loadSessions: 0, toasts: [] };
  let apiImpl = null;
  const sandbox = {
    sessionsPane: {
      querySelector: (sel) => ({
        '#wbs-sess-mode-seg': seg,
        '#wbs-sess-targetswrap': targetsWrap,
        '#wbs-sess-targets-btn': targetsBtn,
        '#wbs-sess-graph-btn': graphBtn,
        '#wbs-sess-sync-error': errorRow,
      })[sel] || null,
    },
    sessionsState: {
      syncSettings: null,
      syncSettingsAt: 0,
      syncSettingsBusy: false,
      syncModeBusy: false,
      syncModePending: null,
      syncSettingsSerial: 0,
      sharedPoolBusy: false,
      sharedPool: null,
      list: [],
      linkFingerprint: '',
    },
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: (value) => value,
    sessTr: (value) => value,
    isSharedPoolEnabledUI: () => false,
    connGraphOpen: () => false,
    connGraphMaybeRefresh: () => { calls.refresh += 1; },
    renderConnGraph: () => { calls.renderConnGraph += 1; },
    renderSessions: () => { calls.renderSessions += 1; },
    updateSharedPoolButton: () => { calls.rendered += 1; },
    updateSyncOnboarding: () => {},
    loadSessions: () => { calls.loadSessions += 1; },
    toast: (msg, isErr) => { calls.toasts.push({ msg: msg, isErr: isErr }); },
    root: {},
    api: (url, opts) => {
      calls.api.push({ url: url, opts: opts });
      assert.equal(url, '/api/sessions/sync-settings');
      return apiImpl(url, opts);
    },
    Date: Date, Promise: Promise, Error: Error, Object: Object, Number: Number,
    String: String, Array: Array, Math: Math, JSON: JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext([
    injectSlice('    function syncSettingsMode() {', '    function syncSettingsAccounts() {'),
    injectSlice('    function syncSettingsAccounts() {', '    function syncTargetAccounts(uids) {'),
    injectSlice('    function syncDefaultTargetUids() {', '    function syncSettingsFingerprint() {'),
    injectSlice('    function syncSettingsFingerprint() {', '    // 行 / 组头共用'),
    injectSlice('    function renderSyncSettings() {', '    function linkedCounts() {'),
    injectSlice('    function postSyncMode(mode, opts) {', '    function setSyncMode(next) {'),
  ].join('\n'), sandbox, { filename: 'inject-sync-settings.js' });
  return {
    sandbox: sandbox,
    modeButtons: modeButtons,
    modeButton: (mode) => modeButtons.find((button) => button.attrs['data-mode'] === mode),
    errorRow: errorRow,
    targetsWrap: targetsWrap,
    calls: calls,
    setApi: (fn) => { apiImpl = fn; },
  };
}

test('同步设置读取失败亮错误行，重试成功恢复，旧响应不覆盖新档位', async () => {
  const h = syncSettingsHarness();
  const sessionsState = h.sandbox.sessionsState;
  const allDisabled = (expectedBusy) => {
    for (const button of h.modeButtons) {
      assert.equal(button.disabled, true, button.attrs['data-mode'] + ' 档禁用');
      assert.equal(button.getAttribute('aria-busy'), expectedBusy ? 'true' : 'false', button.attrs['data-mode'] + ' 档 aria-busy');
    }
  };

  let rejectFirst = null;
  h.setApi(() => new Promise((resolve, reject) => { rejectFirst = reject; }));
  const first = h.sandbox.loadSyncSettings(true);
  assert.equal(sessionsState.syncSettingsBusy, true, '读取期间释放前保持 busy');
  allDisabled(true);
  for (const button of h.modeButtons) {
    assert.equal(button.getAttribute('aria-pressed'), 'false', '读取中三档都不画成已选中');
  }
  rejectFirst(new Error('网络断开'));
  const failed = await first;
  assert.equal(failed, null, '读取失败返回 null');
  assert.equal(sessionsState.syncSettingsBusy, false, '失败后释放 busy');
  assert.equal(h.errorRow.hidden, false, '失败后亮出错误行与重试入口');
  assert.equal(h.calls.refresh, 0, '失败不刷新连接图');
  assert.ok(h.calls.rendered > 0, '失败后真实重绘设置');
  allDisabled(false);
  const rendersAfterFailure = h.calls.rendered;

  h.setApi(() => Promise.resolve({ ok: true, mode: 'session', accounts: [{ uid: 'U1' }] }));
  const loaded = await h.sandbox.loadSyncSettings(true);
  assert.equal(loaded.mode, 'session');
  assert.equal(sessionsState.syncSettingsBusy, false);
  assert.equal(sessionsState.syncSettings.mode, 'session');
  assert.ok(sessionsState.syncSettingsAt > 0);
  assert.equal(h.errorRow.hidden, true, '重试成功隐藏错误行');
  assert.equal(h.calls.refresh, 1, '成功后刷新连接图');
  assert.ok(h.calls.rendered > rendersAfterFailure, '成功后真实重绘设置');
  assert.equal(h.modeButton('off').disabled, false, '成功后三档恢复可点');
  assert.equal(h.modeButton('off').getAttribute('aria-pressed'), 'false');
  assert.equal(h.modeButton('off').getAttribute('aria-busy'), 'false');
  assert.equal(h.modeButton('session').getAttribute('aria-pressed'), 'true', '当前档画成选中');
  assert.equal(h.modeButton('session').classList.contains('active'), true, '当前档带 active');
  assert.equal(h.modeButton('session').getAttribute('aria-busy'), 'false');
  assert.equal(h.modeButton('pool').disabled, false);
  assert.equal(h.targetsWrap.hidden, false, 'session 档显示目标账号入口');

  const apiBeforeCache = h.calls.api.length;
  const rendersBeforeCache = h.calls.rendered;
  await h.sandbox.loadSyncSettings(false);
  assert.equal(h.calls.api.length, apiBeforeCache, '缓存期内不重复请求');
  assert.equal(sessionsState.syncSettings.mode, 'session');
  assert.ok(h.calls.rendered > rendersBeforeCache, '缓存命中仍真实重绘一次');

  const newer = { ok: true, mode: 'off', accounts: [] };
  let resolveStale = null;
  h.setApi((url, opts) => {
    if (opts && opts.method === 'POST') return Promise.resolve(newer);
    return new Promise((resolve) => { resolveStale = resolve; });
  });
  const pending = h.sandbox.loadSyncSettings(true);
  assert.equal(sessionsState.syncSettingsBusy, true, '读取期间 busy');
  allDisabled(true);
  const serialBefore = sessionsState.syncSettingsSerial;
  const posted = h.sandbox.postSyncMode('off');
  assert.equal(sessionsState.syncModePending, 'off');
  allDisabled(true);
  assert.equal(h.modeButton('off').getAttribute('aria-pressed'), 'true', '改档请求期间先画成待切换档位');
  const postResult = await posted;
  assert.equal(postResult, newer, '改档成功返回新设置');
  assert.ok(sessionsState.syncSettingsSerial > serialBefore, '改档成功通过真实流程推进序号');
  assert.equal(sessionsState.syncSettings.mode, 'off');
  assert.equal(h.calls.loadSessions, 1, '改档成功刷新会话列表');
  assert.equal(h.calls.toasts[0].msg, '已关闭同步 所有连接已断开');

  // 旧 GET 仍在途，此时改档响应已落地：等旧响应回来必须被序号丢弃。
  assert.equal(sessionsState.syncSettingsBusy, true, '旧 GET 未回来前仍标记读取中');
  allDisabled(true);
  resolveStale({ ok: true, mode: 'session', accounts: [] });
  const staleResult = await pending;
  assert.equal(staleResult, newer, '旧响应直接返回当前值');
  assert.equal(sessionsState.syncSettings.mode, 'off', '旧响应不覆盖新档位');
  assert.equal(sessionsState.syncSettingsBusy, false, '旧响应也要释放 busy');
  assert.equal(h.modeButton('off').getAttribute('aria-pressed'), 'true', '最终选中新档 off');
  assert.equal(h.modeButton('session').getAttribute('aria-pressed'), 'false', '旧档 session 不再高亮');
  assert.equal(h.modeButton('off').disabled, false);
  assert.equal(h.modeButton('off').getAttribute('aria-busy'), 'false');
});

test('同步设置错误行带重试按钮并强制重读', () => {
  assert.match(injectSource, /id="wbs-sess-sync-error"[\s\S]{0,300}?id="wbs-sess-sync-retry"/, '错误行带重试入口');
  const wiring = injectSlice(
    "      var syncRetryBtn = sessionsPane.querySelector('#wbs-sess-sync-retry');",
    '      // 执行范围改成下拉'
  );
  const retryBtn = uiElement();
  const calls = [];
  const sandbox = {
    sessionsPane: { querySelector: (sel) => (sel === '#wbs-sess-sync-retry' ? retryBtn : null) },
    loadSyncSettings: (force) => { calls.push(force); },
  };
  vm.createContext(sandbox);
  vm.runInContext(wiring, sandbox, { filename: 'inject-sync-retry-wiring.js' });
  assert.equal(retryBtn.handlers.click.length, 1, '重试按钮绑定点击事件');
  retryBtn.handlers.click[0]();
  assert.deepEqual(calls, [true], '点击重试强制重读同步设置');
});
