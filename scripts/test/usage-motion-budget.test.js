'use strict';

// 装饰动效的结构契约：
//   用量浮层里的星尘、粒子、渐变漂移都是纯装饰，但它们是**常驻**的无限动画。
//   星尘按原型铺 22 条独立 3px 横带，每条只在行尾挂一个星点，各自错位扫过；
//   轨道本身不再叠第二条全宽渐变扫光，粒子层也不逐颗挂动画。
//   这里锁定「条数 = 22、星点静止、扫光只在星带上」三条，防止再退回
//   「每颗星一个全宽动画层」的高开销形态。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
function readNormalized(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
const injectSource = readNormalized('scripts/inject.js');
const daddyUiCss = readNormalized('scripts/daddy-ui.css');

// 按函数边界切片：起点或终点找不到直接报错，避免 indexOf 返回 -1 后静默通过。
function sliceFunction(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, label + ' 起始标记必须存在');
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, label + ' 结束标记必须存在且在起点之后');
  return source.slice(start, end);
}
function sliceCssRule(source, marker, label) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, label + ' 选择器必须存在');
  const end = source.indexOf('}', start);
  assert.ok(end > start, label + ' 规则闭合存在');
  return source.slice(start, end + 1);
}

test('星尘按原型铺 22 条独立星带，每条行尾一个星点', () => {
  const body = sliceFunction(injectSource, 'function buildUsageStars(stars) {', 'function buildUsageSparks(sparks) {', 'buildUsageStars');
  assert.match(body, /for \(var i = 0; i < USAGE_SLIDER_STAR_COUNT; i\+\+\)/, '按 22 条星带逐行构建');
  assert.match(body, /row\.style\.top = USAGE_SLIDER_STARS\[i\]\.y \+ '%'/, '每行纵向错开');
  assert.match(body, /row\.appendChild\(dot\)/, '星点挂在各自行上');
  assert.match(body, /stars\.appendChild\(row\)/, '22 条星带各自挂载');
  assert.match(body, /--wbs-star-a/, '星点明暗走亮度变量');

  const starsSpec = Array.from({ length: 22 }, (_, i) => ({ y: i * 4 + 2, brightness: 0.4 + i * 0.01 }));
  const sandbox = {
    USAGE_SLIDER_STAR_COUNT: 22,
    USAGE_SLIDER_STARS: starsSpec,
    el: (tag, cls) => ({
      tag, cls, children: [], style: { setProperty(k, v) { this[k] = v; } },
      appendChild(child) { this.children.push(child); },
    }),
  };
  vm.createContext(sandbox);
  vm.runInContext(body + '\nthis.build = buildUsageStars;', sandbox);
  const container = { children: [], appendChild(child) { this.children.push(child); } };
  sandbox.build(container);
  assert.equal(container.children.length, 22, '真实构造出 22 条星带');
  assert.equal(container.children[21].style.top, starsSpec[21].y + '%', '真实写入错位纵坐标');
  assert.equal(container.children[0].children.length, 1, '每条星带只挂一个星点');
  assert.equal(container.children[0].children[0].style['--wbs-star-a'], String(starsSpec[0].brightness));
});

test('星点与粒子不再各自常驻动画', () => {
  const dotRule = injectSource.match(/\.wbs-session-usage-slider-star-dot\{[^']+\}/);
  assert.ok(dotRule, '星点规则必须存在');
  assert.doesNotMatch(dotRule[0], /animation:/, '星点静止呈现，动画只在星带上跑一次');

  const sparkRule = injectSource.match(/\.wbs-session-usage-slider-spark\{[^']+\}/);
  assert.ok(sparkRule, '粒子规则必须存在');
  assert.doesNotMatch(sparkRule[0], /animation:/, '粒子静态撒点');
  assert.match(sparkRule[0], /opacity:var\(--wbs-spark-b/, '明暗按相位错开，静止也有疏密');

  const body = sliceFunction(injectSource, 'function buildUsageSparks(sparks) {', 'function ensureUsageSliderDecor(host) {', 'buildUsageSparks');
  assert.doesNotMatch(body, /style\.animationDelay/, '不再给每颗粒子写延迟');
  assert.doesNotMatch(body, /style\.animationDuration/, '不再给每颗粒子写周期');

  const specs = [[10, 20, 3, 0.2], [70, 60, 2, 0.8], [40, 30, 4, 0.5]];
  const sandbox = {
    USAGE_SLIDER_SPARKS: specs,
    Math, String,
    el: (tag, cls) => ({
      tag, cls, children: [], style: { setProperty(k, v) { this[k] = v; } },
      appendChild(child) { this.children.push(child); },
    }),
  };
  vm.createContext(sandbox);
  vm.runInContext(body + '\nthis.build = buildUsageSparks;', sandbox);
  const container = {
    attrs: {}, children: [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(child) { this.children.push(child); },
  };
  sandbox.build(container);
  assert.equal(container.attrs['aria-hidden'], 'true', '粒子层对辅助技术隐藏');
  assert.equal(container.children.length, 3, '按粒子表真实撒点');
  assert.equal(container.children[1].style.left, '70%');
  assert.equal(container.children[1].style['--wbs-spark-b'], '0.85', '明暗按相位换算');
  assert.equal(container.children[0].style.animationDelay, undefined, '行为上不写延迟');
  assert.equal(container.children[0].style.animationDuration, undefined, '行为上不写周期');
});

test('每条星带各自错位，档位只控条数与速度', () => {
  const body = sliceFunction(injectSource, 'function syncUsageSliderStars(host, level) {', 'function syncUsageSliderTicks(host, count, index, locked) {', 'syncUsageSliderStars');
  assert.match(body, /var rows = stars\.children;/, '逐条遍历星带');
  assert.match(body, /rows\[si\]\.style\.display/, '可见条数按档位收口');
  assert.match(body, /rows\[si\]\.style\.animationDuration = starDur/, '每条星带各自周期');
  assert.match(body, /rows\[si\]\.style\.animationDelay =/, '每条星带各自错位');
  assert.match(body, /usageStarHash\(si, 29\)/, '周期按哈希微调，与原型一致');
  assert.match(body, /USAGE_SLIDER_STARS\[si\]\.phase/, '相位取黄金比例序列');
  assert.doesNotMatch(body, /querySelector\('\.wbs-session-usage-slider-star'\)/, '不再只取唯一星带');

  const rows = Array.from({ length: 22 }, () => ({ style: {} }));
  const stars = {
    children: rows, style: {}, attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
  };
  const sandbox = {
    Math, Number, String,
    USAGE_SLIDER_STAR_COUNT: 22,
    USAGE_SLIDER_STARS: Array.from({ length: 22 }, (_, i) => ({ phase: (i * 0.6180339887) % 1 })),
    usageStarHash: (value, mod) => ((value * 31) % mod) / mod,
    conversationUsage: { boil: 0, slosh: 0 },
    lite: false,
    thinkCalls: 0,
    wbsLiteModeActive() { return sandbox.lite; },
    usageSyncThinkStars() { sandbox.thinkCalls += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(body + '\nthis.sync = syncUsageSliderStars;', sandbox);
  const host = {
    querySelector: (selector) => (selector === '.wbs-session-usage-slider-stars' ? stars : null),
    attrs: {},
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
  };

  sandbox.sync(host, 0);
  assert.equal(stars.style.opacity, '0', '0 档整层透明');
  assert.equal(stars.attrs['data-count'], '0');
  assert.equal(rows.every((row) => row.style.display === 'none'), true, '0 档整条星带全隐藏');

  sandbox.sync(host, 1);
  assert.equal(stars.attrs['data-count'], '22', '满档显示全部 22 条');
  assert.equal(rows.every((row) => row.style.display === ''), true, '满档全部可见');
  assert.match(rows[3].style.animationDuration, /^\d+\.\d{3}s$/, '周期格式固定三位小数');
  assert.match(rows[3].style.animationDelay, /^-\d+\.\d{3}s$/, '延迟为负相位错开');
  assert.notEqual(rows[0].style.animationDelay, rows[1].style.animationDelay, '相邻星带错位不同');

  sandbox.sync(host, 0.5);
  assert.equal(stars.attrs['data-count'], '11', '半档按能量收口条数');
  assert.equal(rows.slice(0, 11).every((row) => row.style.display === ''), true, '前 11 条可见');
  assert.equal(rows.slice(11).every((row) => row.style.display === 'none'), true, '其余隐藏');

  sandbox.lite = true;
  const before = rows[0].style;
  sandbox.sync(host, 1);
  assert.equal(rows[0].style, before, '低负载直接返回不改星带');
  assert.equal(stars.attrs['data-count'], '11', '低负载不重写档位');

  sandbox.lite = false;
  host.attrs['data-usage-think-slider'] = '';
  const beforeThink = rows[0].style.animationDuration;
  sandbox.sync(host, 1);
  assert.equal(sandbox.thinkCalls, 1, '思考强度滑条交给沸腾星尘同步');
  assert.equal(rows[0].style.animationDuration, beforeThink, '思考强度滑条不按档位重画');
});

test('滑条填充的渐变漂移已停用', () => {
  const body = sliceCssRule(daddyUiCss, '.wbs-session-usage-popover.wbs-session-usage-popover .wbs-session-usage-slider-fill', '滑条填充规则');
  assert.match(body, /background-image:\s*var\(--wbs-slider-fill\)/, '切片确实落在滑条填充规则上');
  assert.doesNotMatch(body, /animation:\s*wbs-ui-capsule-drift/, '填充不再每帧重绘整条渐变');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-drift/, '关键帧一并移除');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-star-twinkle/, '逐颗闪烁的关键帧一并移除');
});

test('主题预览复用同一套 22 条星带', () => {
  const body = sliceFunction(injectSource, 'function usageSliderItemHtml(theme, active) {', 'function renderUsageSliderConfig() {', 'usageSliderItemHtml');
  assert.match(body, /for \(var i = 0; i < previewVisible; i\+\+\)/, '预览按可见条数逐条构建');
  assert.match(body, /class="wbs-session-usage-slider-star"/, '预览星带与正式滑条同一结构');
  assert.match(body, /animation-delay:/, '预览同样错位进场');
  assert.match(body, /USAGE_SLIDER_STARS\[i\]\.phase/, '预览复用相位序列');

  const sandbox = {
    Math, String,
    USAGE_SLIDER_STAR_COUNT: 22,
    USAGE_SLIDER_STARS: Array.from({ length: 22 }, (_, i) => ({ phase: (i * 0.6180339887) % 1, y: i * 4 + 2, brightness: 0.5 })),
    usageStarHash: (value, mod) => ((value * 31) % mod) / mod,
    usageSliderOffset: () => 68,
    usageSliderFillWidth: () => 68,
    usageIcon: () => '<svg/>',
  };
  vm.createContext(sandbox);
  vm.runInContext(body + '\nthis.item = usageSliderItemHtml;', sandbox);
  const html = sandbox.item({ key: 'dark', name: '深色', accent: '#abc', star: '#fff', fill: '#123' }, false);
  const stars = html.match(/class="wbs-session-usage-slider-star"/g) || [];
  assert.equal(stars.length, 15, '68% 预览真实生成 round(0.68 * 22) = 15 条星带');
  assert.match(html, /animation-delay:-\d+\.\d{3}s/, '预览延迟格式与正式滑条一致');
});

test('低负载与减弱动效仍然整层停绘', () => {
  assert.match(injectSource, /:is\(html\[data-wbs-usage-motion="off"\],html\[data-wbs-lite="1"\]\)[^']*slider-star-dot[^']*\{animation:none;transition:none\}/,
    '关闭动效时星点与滑条一并静止');
  assert.match(daddyUiCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,400}animation: none !important/, '系统减弱动效优先');
});

test('切换上下文窗口后液面与读数立即重算，液罐不再可拖动', () => {
  assert.match(injectSource, /var USAGE_LEVEL_TWEEN_MS = 900/, '液位变化走 900ms 的注水/放水过渡');
  assert.match(injectSource, /state\.levelShown = \(state\.levelFrom \|\| 0\) \+ \(levelTarget - \(state\.levelFrom \|\| 0\)\) \* usageLevelEase\(levelP\)/,
    '过渡按缓入缓出推进而不是瞬间跳变');
  assert.doesNotMatch(injectSource, /bar\.style\.setProperty\('--wbs-usage-fill-level', levelKey\)/,
    '渲染阶段不再直写液位，避免覆盖过渡');
  assert.match(injectSource, /usagePreviewContextLevel\(length, \(conversationUsage\.metrics && usageNumber\(conversationUsage\.metrics\.usedTokens\)\) \|\| 0\)/,
    '提交成功的同一帧就按新窗口重画百分比，液位交给过渡');
  assert.match(injectSource, /if \(rebuilt && usageNumber\(metrics\.limitTokens\) === previewLimit\)/,
    '预览只在宿主新回包的分母一致时交还，缓存里的预览值不能自证');
  assert.match(injectSource, /Math\.min\(100, Math\.round\(\(used \/ limit\) \* 1000\) \/ 10\)/,
    '预览百分比与主计算口径一致');
  assert.match(injectSource, /USAGE_LEVEL_TWEEN_DRAG_MS = 90/,
    '拖动档位时液面用短过渡跟手');
  assert.doesNotMatch(injectSource, /applyTankDrag|tankDragNode|endTankDrag/,
    '液罐拖动链路已整体移除');
  assert.doesNotMatch(injectSource, /hero-bar\{[^'}]*cursor:ns-resize/,
    '液罐不再显示上下拖动光标');
});

test('生成过程中上下文占用实时增长，不等回合结束', () => {
  assert.match(injectSource, /state\.liveSession[\s\S]{0,200}outputTokens/, '实时增量取本轮已产出 token');
  assert.match(injectSource, /conversationUsage\.liveTurnBase = liveRaw/, '累计产出以本轮起始值为基线');
  assert.match(injectSource, /Math\.max\(0, liveRaw - usageNumber\(conversationUsage\.liveTurnBase\)\)/, '增量是累计值减基线，避免整段历史重复计入');
  assert.match(injectSource, /conversationUsage\.liveKey !== liveKey/, '实时增量变化会触发指标重建，而不是复用缓存');
  assert.match(injectSource, /conversationUsage\.livePeak = Math\.max/, '回合收尾时用实时峰值兜住读数');
  // 子智能体的产出不进父会话的上下文：父会话只收到它的一份汇报。
  // 把整段产出加进来，会出现「87% / 260.9K」与明细合计 182.7K 自相矛盾的读数。
  assert.match(injectSource, /liveDelta = Math\.max\(0, liveRaw - usageNumber\(conversationUsage\.liveTurnBase\)\);/,
    '上下文增量只取主会话本轮产出');
  assert.doesNotMatch(injectSource, /liveSubBase|liveSubLast/, '子智能体输出不再并入上下文占用');
});

test('气泡上浮到水面鼓出再破，沸腾感来自破在水面上', () => {
  // 行程只算到水面，鼓出水面的那一段交给 poke；破裂窗口压在最后几个百分点。
  assert.match(injectSource, /function usageSetHeroLevel\(level\)[\s\S]{0,400}var waterline = tankH \* value;/,
    '水面高度由液位算出，拖动与落档共用同一个写入口');
  assert.match(injectSource, /var rise = waterline - tankH \* \(fromPct \/ 100\);/, '行程按起点到水面算');
  assert.match(injectSource, /--wbs-bubble-poke', \(bubbleSize \* 0\.85 \+ 1\)/, '鼓出水面的高度写成独立变量');
  const bubbleKeyframes = injectSource.match(/@keyframes wbs-usage-bubble-rise\{[^']+\}/);
  assert.ok(bubbleKeyframes, '气泡关键帧必须存在');
  assert.match(bubbleKeyframes[0], /wbs-bubble-poke/, '破裂段把气泡顶到水面之上');
  assert.match(bubbleKeyframes[0], /scale\(1\.3,\.74\)/, '破裂是横胀竖扁，不是等比放大成一个圈');
  assert.match(bubbleKeyframes[0], /100%\{[^}]*scale\(1\.62,\.08\);opacity:0\}/, '破完立刻消失，不留挂在水面的残影');
  assert.doesNotMatch(injectSource, /--wbs-bubble-guard/, '气泡不再被余量压在水面下方');
  // 气泡层压在液面层之上，鼓出水面的那一截才不会被液面盖掉。
  assert.match(injectSource, /hero-bar-window\{position:absolute;inset:0;z-index:4;/, '气泡层在液面层之上');
});

test('液面由 Canvas 逐帧绘制，静止也有三层视差波浪', () => {
  assert.match(injectSource, /var USAGE_TANK_LAYERS = \[/, '三层视差波浪参数常驻');
  assert.match(injectSource, /function usageTankDraw\(bar, hero\)/, '液面层逐帧绘制');
  assert.match(injectSource, /liquid\.className = 'wbs-session-usage-hero-bar-liquid'/, '液面层是一张 canvas');
  assert.match(injectSource, /var ampK = 1\.15 \+ 0\.85 \* boil \+ 1\.5 \* \(st\.slosh \|\| 0\) \+ 0\.9 \* burst/,
    '空闲常流保留 1.15 的波幅基线，沸腾与冲刷再按比例抬高');
  assert.doesNotMatch(injectSource, /USAGE_TANK_WAVE_SVG|hero-bar-surface/, 'SVG 波浪层已整体移除');
  assert.doesNotMatch(injectSource, /ctx\.lineWidth = 1;\s*ctx\.strokeStyle = 'rgba\(255,255,255,'/,
    '液面不画整条白线，只留贴壁的弯月面边缘光');
});

test('液柱由 canvas 铺满，液体内流与底部热光不越过水面', () => {
  assert.match(injectSource, /hero-bar-fill\{[^']*transform:translateY\(calc\(\(1 - var\(--wbs-usage-fill-level/,
    '内流层整体下移而不是纵向拉伸');
  assert.doesNotMatch(injectSource, /hero-bar-fill\{[^']*background-image/,
    '液柱不再用 CSS 渐变，避免在波浪下面露出一条直边');
  assert.doesNotMatch(injectSource, /is-warn \.wbs-session-usage-hero-bar-fill\{background/,
    '档位不再整段覆盖液柱渐变，只换本色');
  assert.match(injectSource, /getPropertyValue\('--wbs-usage-liquid'\)/,
    '液体本色跟当前档位与主题走，不写死普通档蓝色');
  assert.match(injectSource, /hero-bar-heat\{[^']*height:calc\(var\(--wbs-usage-fill-level,0\) \* 68%\)/,
    '热光高度跟着液位收，不涨到水面之上');
  assert.match(injectSource, /hero-bar-fill::after\{[^']*animation:wbs-usage-liquid-flow/, '液体内流层');
});

test('液面循环遵守性能红线：隐藏、失焦、关闭动效时不起循环', () => {
  assert.match(injectSource, /if \(!bar \|\| st\.tankBlurred \|\| document\.hidden \|\| !usageStatMotionEnabled\(\)\) \{/,
    '面板隐藏、窗口失焦或动效关闭时直接停循环');
  assert.match(injectSource, /window\.addEventListener\('blur'/, '窗口失焦打标记');
  assert.match(injectSource, /document\.addEventListener\('visibilitychange', usageKickTank\)/, '窗口重新可见时拉起');
  assert.match(injectSource, /var dpr = Math\.min\(3, window\.devicePixelRatio \|\| 1\)/, '画布按 DPR 自适应并封顶');
  assert.match(injectSource, /var dt = st\.tankTs \? Math\.min\(50, ts - st\.tankTs\) : 16/, '单帧步长封顶，卡顿不会跳一大步');
});

test('沸腾循环能自愈，调速真正落到后代动画上', () => {
  assert.match(injectSource, /bar\.getAnimations\(\{ subtree: true \}\)/,
    'getAnimations 必须带 subtree，否则只拿到罐体自身的动画');
  assert.match(injectSource, /if \(Math\.abs\(cache\[j\]\.playbackRate - applied\) >= 0\.0125\) cache\[j\]\.playbackRate = applied;/,
    '每次重新收集在跑的动画，按速率差分写 playbackRate');
  assert.match(injectSource, /conversationUsage\.boilAnimCache = cache;/,
    '动画对象不跨刷新缓存');
  assert.match(injectSource, /state\.boilBeat = ts/, '每帧写心跳');
  assert.match(injectSource, /nowMs - state\.boilBeat > 800/, 'rAF 死掉后能被下一次渲染拉起');
  assert.match(injectSource, /st\.tankBeat = ts/, '液面循环同样每帧写心跳');
  assert.match(injectSource, /nowMs - st\.tankBeat > 800/, '液面循环死掉后能被下一次渲染拉起');
  assert.match(injectSource, /document\.querySelector\('\.wbs-session-usage-popover:not\(\[hidden\]\)'\)/,
    '面板引用失效时按文档兜底找当前挂载的液罐');
  assert.match(injectSource, /function usageBoilBubbleRate\(boil, slosh\) \{\s*return 0\.55 \+ 3\.4 \* Math\.pow\(boil, 1\.45\) \+ 0\.9 \* slosh;\s*\}/,
    '气泡上浮速度按档位与液面瞬时变化一起调，抽成公共函数');
  assert.match(injectSource, /usageApplyBoilRate\(bubbleRate\)/,
    '加速量统一落到后代动画的播放速率上');
});

test('气泡速度与生成密度跟着档位和液面变化走', () => {
  // 液面大幅变化时气泡不能还按固定慢速上浮：playbackRate 同时压缩上浮行程与生成间隔。
  assert.match(injectSource, /function usageBoilBubbleRate\(boil, slosh\) \{\s*return 0\.55 \+ 3\.4 \* Math\.pow\(boil, 1\.45\) \+ 0\.9 \* slosh;\s*\}/,
    '档位项与液面冲刷一起抬高气泡速度，比旧曲线更快');
  assert.match(injectSource, /function usageBoilBubbleReach\(boil, slosh, count\) \{\s*return boil \* \(count \+ 4\);\s*\}/,
    '气泡颗数只在生成沸腾时出现，停手后归零');
  assert.doesNotMatch(injectSource, /return 6 \+ boil/, '静止不再保留常驻气泡');
  assert.match(injectSource, /var reach = usageBoilBubbleReach\(boil, slosh, nodes\.length\);/, '气泡颗数走公共 reach');
  assert.match(injectSource, /var bubbleRate = usageBoilBubbleRate\(boil, slosh\);/, '气泡速度走公共 rate');
  assert.match(injectSource, /usageApplyBoilRate\(bubbleRate\)/, '速率落到气泡动画上');
});

test('思考强度星尘常驻流动，速度随档位与生成提速', () => {
  assert.match(injectSource, /function usageSyncThinkStars\(boil, slosh\) \{/, '星尘由当前 boil 逐帧驱动');
  assert.match(injectSource, /function usageThinkStarRate\(boil, slosh\) \{[\s\S]{0,360}var effort = usageBoilEffortCap\(\);[\s\S]{0,160}var base = 0\.75 \+ 1\.65 \* effort;[\s\S]{0,160}var burst = \(1\.1 \+ 2\.9 \* effort\) \* b;[\s\S]{0,80}return base \+ burst \+ 0\.9 \* s;/,
    '星尘有随档位抬高的常驻基础流速，生成中再叠加沸腾峰值');
  assert.match(injectSource, /function usageThinkStarVisible\(boil, effort, count\) \{[\s\S]{0,300}var base = 0\.28 \+ 0\.42 \* Math\.max\(0, Math\.min\(1, usageNumber\(effort\)\)\);[\s\S]{0,160}var ratio = Math\.min\(1, base \+ \(1 - base\) \* b\);[\s\S]{0,80}return Math\.max\(1, Math\.min\(count, Math\.round\(count \* ratio\)\)\);/,
    '星尘常驻至少保留一条，档位越高亮着越多，生成中再补满');
  assert.match(injectSource, /var visible = usageThinkStarVisible\(b, effort, count\);/, '可见条数走常驻比例');
  assert.match(injectSource, /var rate = usageThinkStarRate\(b, s\);/, '速度走星尘独立公式，不等液面沸腾');
  assert.match(injectSource, /var bubbleCount = USAGE_TANK_BUBBLES\.length;/, '基准周期沿用气泡表时长');
  assert.match(injectSource, /var baseDur = USAGE_TANK_BUBBLES\[p % bubbleCount\]\[3\] \* \(0\.92 \+ 0\.16 \* usageStarHash\(p, 29\)\);/,
    '基准周期取气泡表同一组上浮时长');
  assert.match(injectSource, /var all = typeof stars\.getAnimations === 'function' \? stars\.getAnimations\(\{ subtree: true \}\) : \[\];/,
    '每次重新收集当前在跑的星尘动画');
  assert.match(injectSource, /if \(Math\.abs\(list\[j\]\.playbackRate - applied\) >= 0\.005\) list\[j\]\.playbackRate = applied;/,
    '星尘速度落到播放速率上，改 boil 不跳相位');
  assert.match(injectSource, /usageSyncThinkStars\(boil, slosh\);/, '沸腾每帧同步星尘');
  assert.match(injectSource, /if \(host\.hasAttribute && host\.hasAttribute\('data-usage-think-slider'\)\) \{[\s\S]{0,160}usageSyncThinkStars/,
    '思考强度滑条不再按档位画星尘');
});

test('沸腾只在生成时爬升，停手后逐渐平息到零', () => {
  assert.match(injectSource, /var running = usageBoilRunning\(\);/, '生成状态决定沸腾方向');
  assert.match(injectSource, /state\.boilHeat = running\s*\? Math\.min\(1, \(state\.boilHeat \|\| 0\) \+ dt \/ USAGE_BOIL_RAMP_MS\)\s*: Math\.max\(0, \(state\.boilHeat \|\| 0\) - dt \/ USAGE_BOIL_COOL_MS\);/,
    '非生成时热度按冷却时长回落');
  assert.match(injectSource, /function usageBoilTarget\(\) \{[\s\S]{0,360}return effort \* eased;/, '目标由生成热度与档位决定，热度归零时目标为零');
  assert.doesNotMatch(injectSource, /var floor = effort \* 0\.6;/, '去掉常驻基础沸腾，气泡与液面沸腾不再在静止时保留');
  assert.match(injectSource, /function usageBoilRunning\(\) \{[\s\S]{0,120}return !!\(conversationUsage\.state && conversationUsage\.state\.live\);/,
    '运行时判定取会话 live 状态');
});

test('注水放水有冲刷过渡', () => {
  assert.match(injectSource, /state\.slosh = Math\.max\(levelVel \* 1\.1/, '冲刷强度取液面速度包络');
  assert.match(injectSource, /Math\.exp\(-dt \/ 240\)/, '停水后按 240ms 衰减');
  assert.match(injectSource, /--wbs-slosh/, '冲刷写到 CSS 变量');
  assert.match(injectSource, /var settleGate = 1 - 0\.25 \* slosh/, '过渡期气泡只轻压，生成中不会闪');
  assert.match(injectSource, /return boil \* \(count \+ 4\);/, '静止时气泡颗数为零，只在生成时上浮');
});

test('低负载或关闭动效时沸腾循环立即停下并落静态帧', () => {
  const start = injectSource.indexOf('function usageKickBoil() {');
  const end = injectSource.indexOf('// 换窗预览', start);
  assert.ok(start > 0 && end > start, 'usageKickBoil 必须可定位');
  const body = injectSource.slice(start, end);
  assert.match(body, /if \(!usageStatMotionEnabled\(\)\) \{/, '低负载、关闭动效、系统减弱统一走 usageStatMotionEnabled');
  assert.match(body, /cancelAnimationFrame\(state\.boilRaf\)/, '进入静态分支必须取消已排的 rAF');
  assert.match(body, /state\.boilRaf = 0;\s*\n\s*state\.boilTs = 0;\s*\n\s*state\.boilBeat = 0;/);
  assert.match(body, /state\.boilHeat = usageBoilRunning\(\) \? 1 : 0;/);
  assert.match(body, /state\.boil = usageBoilTarget\(\);/);
  assert.match(body, /state\.slosh = 0;/);
  assert.match(body, /usageApplyBoil\(\);\s*\n\s*return;/, '静态分支必须在拉起循环前返回');
  assert.ok(body.indexOf('usageApplyBoil();') < body.indexOf('requestAnimationFrame(usageTickBoil)'));
  assert.doesNotMatch(body, /prefers-reduced-motion/, '不能只看系统偏好，忽略低负载与全局关闭动效');
});

test('上下文数字滚字方向恒向上，回落时不反向', () => {
  // 与「会话指标」同一套位移：旧数往上滚出、新数从下面滚进，数值回落也照旧向上。
  assert.match(injectSource, /@keyframes wbs-ctx-stat-roll-in\{from\{transform:translateY\(100%\);opacity:\.35\}to\{transform:translateY\(0\);opacity:1\}\}/,
    '新数从下方进入');
  assert.match(injectSource, /@keyframes wbs-ctx-stat-roll-out\{from\{transform:translateY\(0\);opacity:1\}to\{transform:translateY\(-100%\);opacity:0\}\}/,
    '旧数向上退出');
  assert.match(injectSource, /\.wbs-session-usage-popover \.wbs-stat-cell\.is-up>\.wbs-stat-roll-to\{animation:wbs-ctx-stat-roll-in/,
    '浮层内复用同一套滚字动画');
  assert.match(injectSource, /\.wbs-session-usage-popover \.wbs-stat-cell\.is-up>\.wbs-stat-roll-from\{animation:wbs-ctx-stat-roll-out/,
    '旧数层同步滚出');
  assert.match(injectSource, /if \(!usageStatMotionEnabled\(\) \|\| prev === undefined \|\| prev === '' \|\| prev === '—'\)/,
    '首次赋值与关闭动效时直接落字');
  assert.match(injectSource, /usageStatRollText\(node, prev, text\);/, '数值变化交给逐位滚字');
});

test('液体在模型空闲时也保持常流，运行时再加速并放开沸腾装饰', () => {
  assert.match(injectSource, /var USAGE_TANK_IDLE_SPEED = 0\.55;/, '空闲常流速度常量存在');
  assert.match(injectSource, /var USAGE_TANK_FLOW = \[[\s\S]{0,260}depth: 0\.30/, '液内暗涌参数常驻');
  assert.match(injectSource, /hero-bar-fill::after\{[^']*animation:wbs-usage-liquid-flow 6\.8s/, '内流光斑维持可感知的常流周期');
  assert.match(injectSource, /@keyframes wbs-usage-liquid-flow\{0%,100%\{transform:translate3d\(-4%,2%,0\) scale\(1\.04\)\}50%\{transform:translate3d\(4%,-3%,0\) scale\(1\.12\)\}\}/, '内流光斑摆幅加大');
  assert.match(injectSource, /hero-bar-fill::before\{[^']*animation:wbs-usage-liquid-undertow 8s/, '新增反向深层光幕');
  assert.match(injectSource, /@keyframes wbs-usage-liquid-undertow\{0%,100%\{transform:translate3d\(5%,3%,0\) scale\(1\.05\)\}50%\{transform:translate3d\(-5%,-2%,0\) scale\(1\.12\)\}\}/, '深层光幕反向缓移');

  const energySrc = injectSource.slice(
    injectSource.indexOf('function usageTankEnergetic() {'),
    injectSource.indexOf('function usageTankFrame(ts) {')
  );
  assert.ok(energySrc.length > 0, '活力档与常流速度函数必须存在');
  assert.match(energySrc, /function usageTankSpeed\(\) \{[\s\S]{0,260}USAGE_TANK_IDLE_SPEED \+ \(1 - USAGE_TANK_IDLE_SPEED\) \* \(awake \? 1 : 0\) \+[\s\S]{0,120}0\.9 \* \(st\.boil \|\| 0\) \+ 0\.55 \* \(st\.slosh \|\| 0\);/,
    '常流速度 = 空闲基线 + 运行提速 + 沸腾/冲刷增益');
  const sandbox = {
    USAGE_TANK_IDLE_SPEED: 0.55,
    conversationUsage: {},
    usageDragLevel() { return sandbox.drag == null ? null : sandbox.drag; },
    usageBoilRunning() { return !!(sandbox.conversationUsage.state && sandbox.conversationUsage.state.live); },
    drag: null,
  };
  vm.createContext(sandbox);
  vm.runInContext(energySrc + '\nthis.__energetic = usageTankEnergetic; this.__speed = usageTankSpeed;', sandbox);
  assert.equal(sandbox.__energetic(), false, '空闲时不属于活力档');
  assert.ok(Math.abs(sandbox.__speed() - 0.55) < 1e-9, '空闲按常流速度推进液面');
  sandbox.conversationUsage.state = { live: true };
  assert.equal(sandbox.__energetic(), true, '会话运行中属于活力档');
  assert.ok(Math.abs(sandbox.__speed() - 1) < 1e-9, '运行时回到正常流速');
  sandbox.conversationUsage.boil = 0.5;
  assert.ok(Math.abs(sandbox.__speed() - 1.45) < 1e-9, '沸腾在正常流速上再抬');
  sandbox.conversationUsage.state = { live: false };
  sandbox.conversationUsage.boil = 0;
  assert.equal(sandbox.__energetic(), false, '停止后不属于活力档');
  assert.ok(Math.abs(sandbox.__speed() - 0.55) < 1e-9, '停止后回落到常流速度');
  sandbox.conversationUsage.slosh = 0.4;
  assert.equal(sandbox.__energetic(), true, '液面冲刷仍是活力档');
  assert.ok(Math.abs(sandbox.__speed() - (0.55 + 0.55 * 0.4)) < 1e-9, '冲刷在常流上加速');
  sandbox.conversationUsage.slosh = 0;
  sandbox.conversationUsage.tankBurstAt = 0;
  assert.equal(sandbox.__energetic(), true, '满档涌浪未结束仍是活力档');
  sandbox.conversationUsage.tankBurstAt = -1;
  sandbox.conversationUsage.heroLevel = 0.4;
  sandbox.conversationUsage.levelShown = 0.2;
  assert.equal(sandbox.__energetic(), true, '液位过渡仍是活力档');
  sandbox.conversationUsage.levelShown = 0.4;
  assert.equal(sandbox.__energetic(), false, '液位到位后回到空闲档');
  sandbox.drag = 0.3;
  assert.equal(sandbox.__energetic(), true, '拖动滑条仍是活力档');

  const frame = injectSource.slice(injectSource.indexOf('function usageTankFrame(ts) {'), injectSource.indexOf('function usageKickTank() {'));
  assert.match(frame, /st\.tankTime = \(st\.tankTime \|\| 0\) \+ \(dt \/ 1000\) \* usageTankSpeed\(\);/, '常流：每帧都按速度推进相位');
  assert.match(frame, /usageTankDraw\(bar, hero\);\s*st\.tankRaf = requestAnimationFrame\(usageTankFrame\);\s*\}/, '画完继续排下一帧，不再因空闲停表');
  assert.doesNotMatch(frame, /is-calm/, '液面循环不再给罐体挂静帧类');
  assert.match(frame, /if \(!\(bar\.clientWidth > 2\) \|\| !\(bar\.clientHeight > 2\)\) \{/, '折叠/不可见导致罐体量不到尺寸时停表，展开再拉起');
  assert.match(frame, /if \(WBS_USAGE_GENERATION !== window\.__wbsUsageGeneration\) \{\s*st\.tankRaf = 0;\s*st\.tankTs = 0;\s*st\.tankBeat = 0;\s*return;\s*\}/, '重新注入后旧代液面循环自退，不污染新面板');
  assert.match(injectSource, /function usageKickTank\(\) \{\s*var st = conversationUsage;\s*if \(WBS_USAGE_GENERATION !== window\.__wbsUsageGeneration\) return;/, '旧代不再拉起液面循环');
  const boilFn = injectSource.slice(injectSource.indexOf('function usageTickBoil(ts) {'), injectSource.indexOf('function usageKickBoil() {'));
  assert.match(boilFn, /if \(WBS_USAGE_GENERATION !== window\.__wbsUsageGeneration\) \{\s*state\.boilRaf = 0;\s*state\.boilTs = 0;\s*state\.boilBeat = 0;\s*return;\s*\}/, '旧代沸腾循环自退');
  assert.match(injectSource, /function usageKickBoil\(\) \{\s*var state = conversationUsage;\s*if \(WBS_USAGE_GENERATION !== window\.__wbsUsageGeneration\) return;/, '旧代不再拉起沸腾循环');

  const calmSync = injectSource.slice(injectSource.indexOf('var calm = !usageTankEnergetic();'), injectSource.indexOf('var glints = state.tankGlintNodes || [];'));
  assert.match(calmSync, /state\.tankCalm !== calm \|\| bar\.classList\.contains\('is-calm'\) !== calm/, 'class 缓存之外还核对真实 DOM，外部写入的 is-calm 会被当拍纠正');
  assert.match(calmSync, /bar\.classList\.toggle\('is-calm', calm\)/, '按本拍活力档同步 is-calm');
  assert.match(calmSync, /if \(!state\.tankRaf\) usageKickTank\(\);/, '常流循环不归 is-calm 管，被打断后由沸腾同步补拉');
  const calmRule = sliceCssRule(injectSource, '.wbs-session-usage-hero-bar.is-calm .wbs-session-usage-hero-bar-heat', 'calm 规则');
  assert.match(calmRule, /animation-play-state:paused/, 'is-calm 仍暂停沸腾装饰');
  assert.match(calmRule, /hero-bar-heat/, '空闲暂停热光');
  assert.match(calmRule, /hero-bar-bubble/, '空闲暂停气泡');
  assert.match(calmRule, /hero-bar-beam/, '空闲暂停光束');
  assert.match(calmRule, /hero-bar-ripple/, '空闲暂停涟漪');
  assert.doesNotMatch(calmRule, /hero-bar-fill/, '空闲不暂停液体内流');
  assert.doesNotMatch(calmRule, /hero-bar-glint/, '空闲保留高光点闪烁');
  assert.ok(injectSource.indexOf('@media (prefers-reduced-motion: reduce){.wbs-session-usage-hero-bar-fill::before,.wbs-session-usage-hero-bar-fill::after{animation:none}}') >= 0,
    '减弱动效停掉两层内流');
  assert.match(injectSource, /:is\(html\[data-wbs-usage-motion="off"\],html\[data-wbs-lite="1"\]\) \.wbs-session-usage-hero-bar-fill::before[^']*\{animation:none\}/,
    '关闭动效/低负载停掉内流伪元素');
  assert.match(injectSource, /USAGE_BOIL_COOL_MS = 1500[\s\S]{0,120}USAGE_BOIL_TAU_DOWN = 360/, '冷却时长保证停止后几秒内归零');
});

test('液内暗涌与液面流光只在液体裁剪区内绘制', () => {
  const flow = sliceFunction(injectSource, 'function usageTankFlow(ctx, t, waterY, w, h, col, boil) {', 'function usageTankSheen(ctx, t, waterY, w, h, boil) {', 'usageTankFlow');
  assert.match(flow, /if \(depth < 16\) return;/, '液柱太浅时不画暗涌，避免贴底露边');
  assert.match(flow, /F\.alpha \* \(0\.9 \+ 0\.5 \* boil\)/, '暗涌亮度随沸腾略增');
  assert.match(flow, /Math\.sin\(USAGE_TANK_TAU \* \(\(x - F\.spd \* t\) \/ F\.lam\) \+ F\.ph\)/, '暗涌按各自相位与方向随 t 推进');
  const sheen = sliceFunction(injectSource, 'function usageTankSheen(ctx, t, waterY, w, h, boil) {', 'function usageTankDraw(bar, hero) {', 'usageTankSheen');
  assert.match(sheen, /var p = \(t \* 0\.26\) % 2;\s*if \(p > 1\) p = 2 - p;/, '流光用折返而不是循环跳变');
  assert.match(sheen, /if \(depth < 14\) return;/, '液柱太浅时不画流光');
  const draw = sliceFunction(injectSource, 'function usageTankDraw(bar, hero) {', 'function usageTankBar() {', 'usageTankDraw');
  const clipAt = draw.indexOf('ctx.clip()');
  const flowAt = draw.indexOf('usageTankFlow(ctx, t, waterY, w, h, col, boil);');
  const sheenAt = draw.indexOf('usageTankSheen(ctx, t, waterY, w, h, boil);');
  const restoreAt = draw.indexOf('ctx.restore()', clipAt);
  assert.ok(clipAt > 0 && flowAt > clipAt && sheenAt > flowAt && sheenAt < restoreAt,
    '两层流动都裁在液体路径内、按暗涌到流光的顺序绘制');
});

test('上下文明细网格与模型选择列表取消延时，移出模块或弹层立即消失', () => {
  assert.doesNotMatch(injectSource, /WBS_USAGE_GRID_HIDE_MS|WBS_USAGE_FLOAT_HIDE_MS/, '不再保留 0.3 秒延时常量');
  assert.doesNotMatch(injectSource, /scheduleHideUsageContextGrid|scheduleCloseUsageModelMenu|clearUsageGridTimer|clearUsageModelMenuClose/, '不再排延时收起');
  assert.match(injectSource, /listen\(document, 'mousemove', function \(event\) \{\s*var node = conversationUsage\.gridWindow;\s*if \(!node \|\| node\.hidden\) return;\s*if \(usageContextHoverZoneContains\(event\.clientX, event\.clientY\)\) \{[\s\S]{0,160}var key = usageGridHoverKey\(event\.target\);\s*if \(key !== null\) usageGridHot\(key\);\s*return;\s*\}\s*hideUsageContextGrid\(\);/, '上下文占用移出模块或网格立即隐藏，联合区内未命中分类则回全览');
  assert.match(injectSource, /listen\(document, 'mousemove', function \(event\) \{\s*if \(!modelMenu \|\| modelMenu\.hidden \|\| !conversationUsage\.modelMenuHoverOpen\) return;\s*if \(usageModelHoverZoneContains\(event\.clientX, event\.clientY\)\) return;\s*closeUsageModelMenu\(\);/, '模型列表移出模型行或列表立即收起');
});
