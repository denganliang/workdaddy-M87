'use strict';

// 低负载模式（手动开关）契约。
//
// 设计约束：
//   1. 只能由用户手动开启，默认关闭，不得按 deviceMemory / hardwareConcurrency 自动开启；
//   2. 只降低绘制与后台轮询成本，不改布局、不改颜色、不改数据；
//   3. 关闭后必须立刻还原，所以所有降级都挂在 html[data-wbs-lite="1"] 上，
//      靠删属性还原，不重写样式表、不重建面板。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('inject.js');
const videoSource = read('wallpaper-video.js');

/** 取出所有 html[data-wbs-lite="1"] 开头的规则，按样式表里的顺序返回。 */
function liteRules() {
  const rules = [];
  let index = 0;
  while ((index = injectSource.indexOf('html[data-wbs-lite="1"]', index)) !== -1) {
    const end = injectSource.indexOf("',", index);
    assert.notEqual(end, -1, '低负载规则必须作为样式数组的独立元素');
    rules.push(injectSource.slice(index, end));
    index = end;
  }
  return rules;
}

test('低负载模式默认关闭，只能手动开启', () => {
  assert.match(injectSource, /var wbsLiteMode = false;/, '初始状态必须是关闭');
  assert.match(injectSource, /localStorage\.getItem\(WBS_LITE_MODE_KEY\) === '1'/, '只有显式存过 1 才算开启');
  assert.doesNotMatch(injectSource, /deviceMemory|hardwareConcurrency/, '不允许按硬件规格自动开启');
  assert.match(injectSource, /id="wbs-lite-mode"[^>]*aria-describedby="wbs-lite-help"/, '面板必须有带说明的开关');
  assert.match(injectSource, /setLiteMode\(this\.checked\)/, '拨动开关必须直接生效');
  // 文案四个产品完全一致，标题右侧不再挂提示小字。
  assert.match(injectSource, /id="wbs-lite-help">关闭毛玻璃 动画与视频壁纸 后台轮询降低频率<\/div>/, '说明文案必须四产品统一');
  assert.match(injectSource, /for="wbs-lite-mode">低负载模式<\/label>/, '标题右侧不允许再挂提示小字');
  assert.doesNotMatch(injectSource, /多会话并行或内存紧张时开启/, '旧的提示小字已删除');
  assert.doesNotMatch(injectSource, /默认关闭，随时可关/, '旧的说明文案已删除');
});

test('开关只切 html 属性，关闭后立刻还原', () => {
  const rules = liteRules();
  assert.ok(rules.length >= 3, '至少要有毛玻璃 / 视频 / 动画三条降级规则');
  for (const rule of rules) {
    assert.match(rule, /^html\[data-wbs-lite="1"\]/, '所有降级都必须在属性选择器下，删属性即还原');
  }
  assert.match(injectSource, /documentElement\.setAttribute\('data-wbs-lite', '1'\)/);
  assert.match(injectSource, /documentElement\.removeAttribute\('data-wbs-lite'\)/);
  // 不能重写样式表：那样关闭时得重建整张表，还会和 daemon 的主题样式抢所有权。
  assert.doesNotMatch(injectSource, /css\.textContent\s*=\s*[\s\S]{0,80}wbsLiteMode/);
});

test('毛玻璃与视频壁纸必须真正停掉', () => {
  const rules = liteRules();
  const glass = rules.find((rule) => /backdrop-filter:none!important/.test(rule));
  assert.ok(glass, '必须有停掉 backdrop-filter 的规则');
  assert.match(glass, /#root/, '宿主内容区也要停，否则只省了注入层的零头');
  assert.match(glass, /\.wbs-root/, '注入层同样要停');
  // 弹层（.wbs-status-popover 等）的 backdrop-filter 写在容器自己身上，
  // 只写后代选择器（`*`）会漏掉最显眼的那一层——实机验证过，必须同时列容器自身。
  assert.match(glass, /\.wbs-status-popover,\.wbs-status-popover \*/, '弹层自身与其后代都要覆盖');
  assert.match(glass, /\[data-wbs-panel-overlay\],\[data-wbs-panel-overlay\] \*/, '持久浮层同样要覆盖自身');
  const video = rules.find((rule) => /#wbs-video-wallpaper/.test(rule));
  assert.ok(video, '视频壁纸必须有降级规则');
  assert.match(video, /display:none!important/, '低负载下视频层不能继续绘制');
  // 只改 CSS 不够：display:none 的 <video> 仍会解码，必须在播放前拦一道。
  assert.match(videoSource, /documentElement\.getAttribute\('data-wbs-lite'\) === '1'/, '视频播放前必须检查低负载标记');
  assert.match(videoSource, /video\.pause\(\)/, '低负载下要真的暂停解码');
  assert.match(injectSource, /function applyLiteModeToWallpaper\(\)/, '切换开关时要同步视频状态');
});

test('挂到 body 的持久浮层都走统一入口，否则低负载漏降级', () => {
  // 毛玻璃规则靠 [data-wbs-panel-overlay] 才能选到面板外的浮层。直接
  // document.body.appendChild 的节点没有这个标记：低负载下继续合成毛玻璃，
  // CodeDaddy 下还会缺面板深色变量（tooltip 一直是浅色）。
  // 会话用量明细固定在 body 上，因此一并走统一入口；
  // 机器人入口在输入工具条里，不能挂 body。
  assert.match(injectSource, /conversationUsage\.popover = popover;\n\s*mountPersistentOverlay\(popover\);/, '会话用量明细必须走统一入口');
  assert.doesNotMatch(injectSource, /mountPersistentOverlay\(launcher\)/, '机器人入口不能挂到 body');
  assert.doesNotMatch(injectSource, /mountPersistentOverlay\(conversationUsage\.launcher\)/, '机器人入口不能挂到 body');
  assert.match(injectSource, /if \(mount === document\.body\) mountPersistentOverlay\(root\);/, '消息导航浮层必须走统一入口');
  assert.match(injectSource, /mountPersistentOverlay\(mask\);\n\s*state\.sessionCopyDetailsModal = mask;/, '会话同步明细弹窗必须走统一入口');
  const mount = injectSource.match(/function mountPersistentOverlay\(node\) \{[\s\S]*?\n    \}/);
  assert.ok(mount, 'mountPersistentOverlay 必须存在');
  assert.match(mount[0], /setAttribute\('data-wbs-panel-overlay', ''\)/, '统一入口必须打持久浮层标记');
});

test('多窗口之间要同步开关状态', () => {
  assert.match(injectSource, /addEventListener\('storage'/, '另一个窗口拨开关时必须跟着变');
  assert.match(injectSource, /event\.key !== WBS_LITE_MODE_KEY/, '只认低负载自己的键');
  // 匿名监听无法移除：同一文档重复注入会叠加 N 份回调（每份都改写 html 属性与复选框）。
  assert.match(injectSource, /window\.__wbsLiteStorageHandler/, '监听必须挂到可引用的句柄上');
  assert.match(
    injectSource,
    /removeEventListener\('storage', window\.__wbsLiteStorageHandler\)/,
    '重复注入前必须摘掉上一次的监听'
  );
});

test('宿主动画不跟着停，避免看起来像卡死', () => {
  const rules = liteRules();
  const animation = rules.find((rule) => /animation-duration:0s!important/.test(rule));
  assert.ok(animation, '注入层必须关掉过渡与动画');
  assert.doesNotMatch(animation, /#root/, '宿主自己的动画不能一起关，否则流式输出与加载态会静止');
  assert.match(animation, /transition-duration:0s!important/);
  assert.match(animation, /animation-delay:0s!important/, '延迟播放的动画也要立刻到终态');
});

test('后台轮询降到 1/3，切换开关即时生效', () => {
  assert.match(injectSource, /function wbsLitePollGap\(baseMs\)/, '必须有统一的降频函数');
  assert.match(injectSource, /wbsLiteMode \? Math\.round\(base \* 3\) : base/, '低负载按 1/3 频率');
  assert.match(injectSource, /now - lastPollAt < wbsLitePollGap\(5000\)/, '模型状态轮询必须降频');
  assert.match(injectSource, /now - sessionsSilentLastPoll < wbsLitePollGap\(5000\)/, '会话列表刷新必须降频');
  assert.match(injectSource, /now - sessionDirtySidebarLastPoll < wbsLitePollGap\(5000\)/, '侧边栏脏标记轮询必须降频');
  // 心跳必须仍是 5 秒：靠 tick 内判断而不是重建 interval，才能「拨开关即时生效」。
  assert.match(injectSource, /\}, 5000\);\s*\n\s*return \{ refresh: refresh/, '模型状态心跳不能被拉长');
});

test('侧边栏 apply 的合并窗口在低负载下放宽', () => {
  assert.match(injectSource, /wbsLiteModeActive\(\) \? 150 : 40/, '流式输出时的 DOM 遍历要降到 1/4');
});

test('新增 UI（消息指标卡 / 模型菜单 / 滑条样式面板）都有独立低负载降级', () => {
  const rules = liteRules();
  // 星尘与满档粒子是常驻动画层，必须整层停绘，而不是只把动画时长调 0。
  const stars = rules.find((rule) => /wbs-session-usage-slider-stars/.test(rule) && /display:none!important/.test(rule));
  assert.ok(stars, '星尘层在低负载下必须直接不绘制');
  // 消息卡与模型菜单挂在会话正文 / body 上，不在原有注入层名单里，必须单独覆盖。
  const cards = rules.find((rule) => /\.wbs-message-usage/.test(rule) && /animation-duration:0s!important/.test(rule));
  assert.ok(cards, '消息指标卡必须停掉过渡与动画');
  assert.match(cards, /\.wbs-usage-model-menu/, 'body 级模型菜单也要覆盖');
  assert.match(cards, /\.wbs-usage-slider-config/, '滑条样式面板也要覆盖');
  const shadow = rules.find((rule) => /\.wbs-message-usage/.test(rule) && /box-shadow:none!important/.test(rule));
  assert.ok(shadow, '新 UI 表面的重阴影在低负载下要关掉');
  // 呼吸点与光环不能再无限动画唤醒合成器。
  const pulse = rules.find((rule) => /wbs-message-usage-dot/.test(rule));
  assert.ok(pulse, '呼吸点必须有降级规则');
  assert.match(pulse, /animation:none!important/);
});

test('新增 UI 的秒级刷新与空闲扫描有降频与可见性保护', () => {
  assert.match(injectSource, /function usagePollGap\(\)[\s\S]{0,500}wbsLiteModeActive\(\) \? 4000 : 1600/, '空闲轮询要拉长，低负载再翻倍');
  assert.match(injectSource, /function syncConversationUsage\(force\)[\s\S]{0,700}document\.visibilityState === 'hidden'/, '隐藏时整链路停摆');
  assert.match(injectSource, /wbsLiteModeActive\(\) && tickNow - \(conversationUsage\.tickAt \|\| 0\) < 2000/, '低负载秒表降到 2 秒');
  assert.match(injectSource, /wbsLiteModeActive\(\)\) return;/, '星尘逐颗写样式在低负载下必须早退');
  assert.match(injectSource, /function usageOfficialCacheTtl\(\)[\s\S]{0,160}wbsLiteModeActive\(\)\) return 5000/, 'fiber 读数缓存在低负载下放宽');
  assert.match(injectSource, /function invalidateUsagePerfCaches\(\)/, '切换低负载时必须失效滑条/读数缓存');
  // 低负载下连 40 个纯装饰节点都不创建，关闭低负载后再按需补建。
  assert.match(injectSource, /if \(!wbsLiteModeActive\(\)\) buildUsageStars\(stars\);/, '低负载不创建星尘节点');
  assert.match(injectSource, /if \(!wbsLiteModeActive\(\)\) buildUsageSparks\(sparks\);/, '低负载不创建粒子节点');
  assert.match(injectSource, /function ensureUsageSliderDecor\(host\)/, '关闭低负载后要能补建装饰层');
});
