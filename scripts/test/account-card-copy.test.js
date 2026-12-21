'use strict';

// 账号卡片文案与强调回归。
//
// 锁定的行为：
//   1. 连登只显示文字「连登 N 天」，不带成长图标；0 天弱化。
//   2. 签到标签是「已签 / 未签」+ 对应图标，title 仍给完整说明。
//   3. 有效期 7 天后只显示日期，7 天内保持到分钟。
//   4. 当前账号只有一条左侧强调线，没有底色、放大等其他强调。
//   5. 个人账号不再输出「个人版」徽标，企业名照常显示。
//
// 这些内容都会被面板的周期刷新重建，只改 DOM 或只加样式会在几秒内被还原，
// 所以必须直接执行生成函数来断言。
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

function runInSandbox(code, globals) {
  const sandbox = Object.assign({
    Date, Math, Number, String, Object, Array, RegExp, console,
  }, globals || {});
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  assert.notEqual(end, -1, `样式规则 ${selector} 未闭合`);
  return injectSource.slice(start + needle.length, end);
}

const TAG_SOURCE = slice('var CHECKIN_STATES = {', 'function el(tag, cls, text) {');
const RINGS_SOURCE = slice('function dailyProgressLabel(progress) {', 'function formatDailyTravelCountdown(');

function cardSandbox(overrides) {
  return runInSandbox(TAG_SOURCE + '\n' + RINGS_SOURCE, Object.assign({
    CAPS: { checkin: true, growthDaily: true },
    WBS_PROFILE_IS_AI: false,
    WORKBUDDY_CAT_MARK: '__WBS_BUDDY_MARK__',
    CHECKIN_OK_SVG: '<svg data-icon="ok"></svg>',
    CHECKIN_NO_SVG: '<svg data-icon="no"></svg>',
    CHECKIN_LOADING_SVG: '<svg data-icon="loading"></svg>',
    CHECKIN_FAIL_SVG: '<svg data-icon="fail"></svg>',
    escAttr: (value) => String(value == null ? '' : value).replace(/"/g, '&quot;'),
  }, overrides || {}));
}

test('连登三态：连登 N 天 / 读取中 / 读取失败，宽度由占位文案撑住', () => {
  const box = cardSandbox();
  const ready = box.activityStreakHtml({ activityStreak: { status: 'ready', days: 3 } });
  assert.match(ready, /class="wbs-daily-streak-label is-ready"/);
  assert.match(ready, /<span class="wbs-streak-label">连登 3 天<\/span>/);
  assert.match(ready, /<span class="wbs-streak-ghost" aria-hidden="true">连登 99 天<\/span>/, '占位文案保证宽度不跳');
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'ready', days: 1 } }), /wbs-streak-label">连登 1 天</);
  assert.match(box.activityStreakHtml({ activityStreak: { status: 'ready', days: 0 } }), /wbs-daily-streak-label is-ready is-zero/);
  const loading = box.activityStreakHtml({ activityStreak: { status: 'loading' } });
  assert.match(loading, /wbs-daily-streak-label is-loading/);
  assert.match(loading, /wbs-streak-label">读取中</, '读取中就显示「读取中」');
  assert.doesNotMatch(loading, /连续登录读取中/, '不再显示长文案');
  const failed = box.activityStreakHtml({ activityStreak: { status: 'unavailable' } });
  assert.match(failed, /wbs-daily-streak-label is-fail/);
  assert.match(failed, /wbs-streak-label">读取失败</);
  assert.doesNotMatch(failed, /连续登录读取失败/);
  assert.match(box.activityStreakHtml({ dailyProgress: { streak: { status: 'ready', days: 5 } } }), /连登 5 天/);
  assert.equal(cardSandbox({ CAPS: { checkin: true, growthDaily: false } })
    .activityStreakHtml({ activityStreak: { status: 'ready', days: 3 } }), '', '没有成长能力的产品整块不输出');
});

test('连登入口只剩文字，不再带成长图标，两条刷新路径同一口径', () => {
  const box = cardSandbox();
  const html = box.dailyRingsHtml({ uid: 'u1', dailyProgress: null, activityStreak: { status: 'ready', days: 2 } });
  assert.match(html, /class="wbs-daily-rings/);
  assert.match(html, /连登 2 天/);
  assert.doesNotMatch(html, /wbs-daily-vessel/, '连登文字前不能再有图标');
  assert.doesNotMatch(injectSource, /dailyRingsSvg/, '图标生成函数应随图标一起删除');
  const rebuilds = injectSource.match(/innerHTML = activityStreakHtml\(/g) || [];
  assert.equal(rebuilds.length, 2, '周期刷新与成长批量刷新都要重建为纯文字');
});

test('签到标签三态：已签到 / 未签到 / 读取中，都带图标且宽度不变', () => {
  const box = cardSandbox();
  const checked = box.checkinHtml({ checkin: { ok: true } });
  assert.match(checked, /wbs-checkin-tag ok/);
  assert.match(checked, /data-icon="ok"/);
  assert.match(checked, /wbs-checkin-label">已签到</);
  assert.match(checked, /title="今日已签到"/);
  const pending = box.checkinHtml({ checkin: null });
  assert.match(pending, /wbs-checkin-tag pending/);
  assert.match(pending, /data-icon="no"/);
  assert.match(pending, /wbs-checkin-label">未签到</);
  assert.match(pending, /title="今日未签到"/);
  assert.match(box.checkinHtml({ checkin: { ok: false } }), /wbs-checkin-label">未签到</, '查过但失败的回执同样是未签到');
  const loading = box.checkinHtml({});
  assert.match(loading, /wbs-checkin-tag loading/);
  assert.match(loading, /data-icon="loading"/);
  assert.match(loading, /wbs-checkin-label">读取中</, 'daemon 今天没查过签到（不下发 checkin 键）时显示读取中，不能谎报未签到');
  // 三种状态都把全部文案铺在占位格里：标签宽度由最长的状态决定，切换状态时不跳。
  for (const html of [checked, pending, loading]) {
    assert.match(html, /wbs-checkin-ico/, '每个状态都要有图标');
    for (const label of ['已签到', '未签到', '读取中']) {
      assert.match(html, new RegExp('wbs-checkin-ghost" aria-hidden="true">' + label + '<'));
    }
  }
  assert.equal(cardSandbox({ CAPS: { checkin: false, growthDaily: true } })
    .checkinHtml({ checkin: { ok: true } }), '', '没有签到能力的产品不输出标签');
});

// Issue #89：凭据本地解不开或服务端刚 401 拒过时，签到不能永远停在「读取中」。
test('签到读取失败态：凭据不可读或被服务端拒绝时显示读取失败并可提示重新登录', () => {
  const box = cardSandbox();
  for (const account of [{ checkinUnavailable: true }, { authRejected: true }, { checkinUnavailable: true, checkin: null }]) {
    const html = box.checkinHtml(account);
    assert.match(html, /wbs-checkin-tag fail/, '必须落到 fail 态');
    assert.match(html, /data-icon="fail"/);
    assert.match(html, /wbs-checkin-label">读取失败</);
    assert.match(html, /title="账号凭据不可读 请重新登录"/);
    assert.match(html, /wbs-checkin-label">读取失败</, '主标签必须是读取失败');
    assert.doesNotMatch(html, /wbs-checkin-label">读取中</, '不能继续把读取中当主状态');
  }
  const css = cssRule('.wbs-checkin-tag.fail');
  assert.match(css, /color:#dc2626/, '读取失败用红色提示，与读取中区分');
  // 已经查到今天的回执时不能被状态标记盖掉；只有不可读/被拒才走 fail。
  assert.match(box.checkinHtml({ checkin: { ok: true }, authRejected: false }), /wbs-checkin-tag ok/);
});

test('有效期 7 天后只显示日期，7 天内保持到分钟', () => {
  const timeSource = slice('function fmtDateTime(ts) {', 'function fmtCredits(');
  const tokenSource = slice('function tokenState(expiresAt, account) {', 'function accountHealth(a) {');
  const box = runInSandbox(timeSource + '\n' + tokenSource, { isIdentityExpired: () => false });
  const day = 24 * 3600 * 1000;

  const far = box.tokenState(Date.now() + 30 * day, null);
  assert.equal(far.warn, false);
  assert.match(far.label, /^\d{4}-\d{2}-\d{2}$/, '7 天后只显示日期');

  const near = box.tokenState(Date.now() + 3 * day, null);
  assert.equal(near.warn, true);
  assert.match(near.label, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, '7 天内保持到分钟');

  const soon = box.tokenState(Date.now() + 3600 * 1000, null);
  assert.match(soon.label, /^即将过期 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  const gone = box.tokenState(Date.now() - day, null);
  assert.equal(gone.expired, true);
  assert.match(gone.label, /^已过期 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  assert.equal(box.tokenState(0, null).label, '-');
});

test('当前账号只有一条左侧强调线，颜色跟随主题而不是写死紫色', () => {
  const rule = cssRule('.wbs-card.cur');
  assert.doesNotMatch(rule, /background/, '当前账号不能靠底色区分');
  assert.match(rule, /box-shadow:inset 2px 0 0 color-mix\(in srgb,var\(--wb-button-primary-bg,var\(--wb-color-text-primary,#1f1f1f\)\) 38%,transparent\)/,
    '强调线跟随主题主色（发送按钮色），取不到时退回文字色');
  assert.doesNotMatch(rule, /rgba\(139,124,246/, '不能再写死紫色');
  assert.doesNotMatch(rule, /transform|scale|outline/, '不做放大等其他强调');
});

test('连登 0 天弱化到 50% 不透明度', () => {
  assert.match(cssRule('.wbs-daily-streak-label.is-zero'), /opacity:\.5/);
});

test('个人账号不再输出「个人版」徽标，企业名照常显示', () => {
  const line = /var editionBadge = [^\n]+/.exec(injectSource);
  assert.ok(line, '找不到版本标签生成逻辑');
  const editionBadge = vm.runInNewContext('(function (a) {' + line[0] + ' return editionBadge; })');
  assert.equal(editionBadge({ type: 'personal' }), '');
  assert.equal(editionBadge({ type: 'personal', enterpriseName: '星海科技' }), '');
  assert.equal(editionBadge({ type: 'enterprise', enterpriseName: '星海科技' }), '星海科技');
  assert.equal(editionBadge({ type: 'enterprise' }), '企业');
  assert.equal(editionBadge({}), '');
});

test('新文案在英文界面有对应译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const box = runInSandbox(injectSource.slice(start, end), { navigator: { language: 'en' } });
  const en = (value) => box.wbsTranslateString(value, 'en');
  for (const value of ['连登 3 天', '已签到', '未签到', '读取中', '读取失败', '正在读取签到状态', '今日已签到', '今日未签到',
    '今日消耗', '积分明细', '合计', '鼠标悬浮显示积分明细', '鼠标悬浮在账号卡片上时显示的内容',
    '保存失败']) {
    assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
  assert.equal(en('连登 3 天'), 'Streak 3 days');
  assert.equal(en('保存失败'), 'Save failed', '整句条目，不能按前缀拼成 SaveFailed');
});

test('今日消耗标签：文案改为「今日消耗」，数值口径不变', () => {
  const creditsSource = slice('function fmtCredits(value) {', 'function fmtCreditExpiry(');
  const usageSource = slice('function todayUsageHtml(a) {', 'function accountStatusTagsHtml(a) {');
  const box = runInSandbox(creditsSource + '\n' + usageSource, { CREDIT_ICON: '<svg data-icon="credit"></svg>' });
  const html = box.todayUsageHtml({ todayUsage: { synced: true, used: 12.5 } });
  assert.match(html, /今日消耗/);
  assert.doesNotMatch(html, /今日已使用/);
  assert.match(html, /12\.50/);
  assert.equal(box.todayUsageHtml({ todayUsage: { synced: false, used: 5 } }), '', '未同步不显示');
  assert.equal(box.todayUsageHtml({ todayUsage: { synced: true, used: 0 } }), '', '零消耗不显示');
});

test('摘要行只隐藏「剩余」「手机」标签，积分与手机号不做任何突出', () => {
  assert.match(cssRule('.wbs-phone-cell .wbs-lbl,.wbs-credit-left .wbs-lbl'), /display:none/, '两个标签整体隐藏');
  assert.match(cssRule('.wbs-credit-total'), /font-size:12px/, '积分保持原有字号');
  assert.match(cssRule('.wbs-mi'), /font-size:12px/, '手机号保持原有字号');
  assert.doesNotMatch(injectSource, /\.wbs-phone-cell \.wbs-val\{[^}]*font-size/, '手机号不能被放大');
  assert.doesNotMatch(injectSource, /\.wbs-credit-left \.wbs-credit-total b\{[^}]*font-size/, '积分不能被放大');
  assert.match(cssRule('.wbs-phone-cell'), /margin-right:auto/, '积分与手机号贴左，不能跑到行中间');
  assert.ok(injectSource.includes("'.wbs-token-cell{justify-content:flex-end}'"), '有效期仍靠右');
});

test('积分条保持 5px 细条，段间保留 2px 间隙，无积分空态可读', () => {
  const bar = cssRule('.wbs-credit-bar');
  assert.match(bar, /height:5px/);
  assert.match(bar, /gap:2px/);
  assert.match(cssRule('.wbs-credit-segment'), /height:5px/);
  assert.match(cssRule('.wbs-credit-empty'), /height:auto/, '无积分空态不能压成 5px 细条导致文字被裁掉');
  assert.match(cssRule('.wbs-credit-empty'), /font-size:12px/);
});

test('第一张卡片上方的间距与卡片之间的视觉间距一致，不贴着工具条', () => {
  // 工具条下内边距 13px + 1px 分隔线 = 14px，等于卡片下外边距 4px + 下一张卡上内边距 8px + 文字行距 2px。
  assert.match(cssRule('.wbs-acct-toolbar'), /padding:10px 14px 13px/);
  assert.match(cssRule('.wbs-card'), /padding:8px 12px/);
  assert.match(cssRule('.wbs-card'), /margin-bottom:4px/);
});

test('主题页：悬浮机器人与主题外观两处分段控件等宽铺满，显示内容不显示数量与空占位', () => {
  assert.match(
    injectSource,
    /\.wbs-robot-seg \.wbs-theme-opt,#wbs-theme-seg \.wbs-theme-opt\{flex:1 1 0;min-width:0\}/,
    '两处分段控件每项平分整行'
  );
  assert.doesNotMatch(injectSource, /wbs-theme-option:has\(input\[value="system"\]\)\{flex:1\.5\}/, '不再让「跟随系统」独占整行');
  assert.doesNotMatch(injectSource, /wbs-usage-transfer-count/, '显示/隐藏列头右上角不再显示数量');
  assert.doesNotMatch(injectSource, /'全部隐藏' : '空'/, '空列不再显示「空」占位文字');
  assert.match(injectSource, /if \(!items\.length && kind === 'on'\) body\.appendChild\(el\('div', 'wbs-usage-transfer-empty', '全部隐藏'\)\);/,
    '「显示」列全隐藏时保留「全部隐藏」提示');
  assert.match(injectSource, /<span class="wbs-ask-label">小窗显示内容<\/span>/,
    'daddy小窗卡片里的标题必须带「小窗」前缀，否则容易被读成上一条「会话指标」的附属项');
  assert.doesNotMatch(injectSource, /<span class="wbs-ask-label">显示内容<\/span>/, '不能再用裸的「显示内容」当卡片标题');
});

test('悬浮窗口新增「鼠标悬浮显示积分明细」开关，关闭后卡片与汇总浮层都不再弹明细', () => {
  assert.match(injectSource, /var WBS_CREDIT_DETAIL_HOVER_KEY = 'workdaddy\.account\.creditDetailHover\.' \+ PROFILE_ID;/);
  const fn = /function creditDetailHoverEnabled\(\) \{[\s\S]*?\n    \}/.exec(injectSource);
  assert.ok(fn, '找不到积分明细悬浮开关的读取函数');
  const key = 'workdaddy.account.creditDetailHover.p';
  const off = runInSandbox(fn[0], { WBS_CREDIT_DETAIL_HOVER_KEY: key, localStorage: { getItem: (k) => (k === key ? '0' : null) } });
  assert.equal(off.creditDetailHoverEnabled(), false, '存过 0 视为关闭');
  const on = runInSandbox(fn[0], { WBS_CREDIT_DETAIL_HOVER_KEY: key, localStorage: { getItem: () => null } });
  assert.equal(on.creditDetailHoverEnabled(), true, '默认开启');
  assert.match(injectSource, /data-credit-detail-hover/, '账号设置里要有这个开关');
  assert.match(injectSource, /localStorage\.setItem\(WBS_CREDIT_DETAIL_HOVER_KEY, creditHover \? '1' : '0'\)/, '保存时写入开关');
  assert.match(injectSource, /function showCreditTooltip\(segment\) \{\n      if \(!segment \|\| !segment\.getAttribute\('data-tip'\) \|\| !creditDetailHoverEnabled\(\)\) return;/,
    '分段提示受开关控制');
  assert.match(injectSource, /if \(!creditHover\) hideCreditTooltip\(\);/, '保存关闭时收起已打开的明细');
});

test('卡片积分条按分段悬浮：每个积分块显示自己的积分，不整条汇总', () => {
  assert.match(
    injectSource,
    /listen\(accountsPane, 'mouseover', function \(event\) \{\n        var segment = findCreditSegment\(event\.target\);\n        if \(!segment \|\| segment === creditTooltipSegment\) return;\n        showCreditTooltip\(segment\);/,
    '卡片积分条回到按分段悬浮的逻辑'
  );
  assert.doesNotMatch(injectSource, /creditDetailPopoverHtml|findCreditBlock|creditDetailOwner/, '整条汇总的明细浮层已删除');
  const start = injectSource.indexOf('function creditPopoverHtml(segment) {');
  const end = injectSource.indexOf('function hideCreditTooltip()');
  assert.ok(start > 0 && end > start, '找不到分段提示生成函数');
  const box = runInSandbox(injectSource.slice(start, end), { esc: (value) => String(value) });
  const html = box.creditPopoverHtml({
    getAttribute: () => '赠送与加量包\n10.00 积分\n到期时间 2026-12-20（剩余 3 天）\n测试账号',
  });
  assert.match(html, /赠送与加量包/);
  assert.match(html, /10\.00 积分/, '显示该分段自己的积分');
  assert.match(html, /剩余 3 天/);
  assert.doesNotMatch(html, /合计/, '不能出现整条合计');
});

function fakePopoverNode() {
  return {
    id: '', className: '', hidden: true, innerHTML: '', style: {},
    setAttribute() {},
    getAttribute: () => 'u1',
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }),
  };
}

function creditSegmentNode(tip) {
  const segment = fakePopoverNode();
  segment.getAttribute = (name) => (name === 'data-tip' ? tip : null);
  return segment;
}

function popoverSandbox(overrides) {
  const statusSource = slice('var statusPopover = null;', 'function creditPopoverHtml(segment) {');
  const tooltipSource = slice('var creditTooltipSegment = null;', '\n    if (accountsPane) {');
  return runInSandbox(statusSource + '\n' + tooltipSource, Object.assign({
    document: { createElement: () => fakePopoverNode() },
    mountPersistentOverlay: () => {},
    applyI18n: () => {},
    window: { innerWidth: 1000, innerHeight: 800 },
    accountsPane: {},
    creditDetailHoverEnabled: () => true,
    esc: (value) => String(value),
  }, overrides || {}));
}

test('分段提示不抢占已固定的浮层，没有属主时也不误关别人的浮层', () => {
  const pinned = fakePopoverNode();
  const segment = creditSegmentNode('赠送与加量包\n10.00 积分\n到期时间 2026-12-20');

  // 已有别的属主（点击固定的成长计划浮层）：悬浮积分段不能换内容、不能改属主，
  // 否则 aria-expanded 仍为 true，键盘与 Esc 关闭会被挡。
  const busy = popoverSandbox();
  const popup = busy.showStatusPopover(pinned, '<div>成长计划</div>', 'daily', 'side');
  busy.showCreditTooltip(segment);
  assert.equal(popup.innerHTML, '<div>成长计划</div>', '已固定的浮层内容不能被分段提示换掉');
  assert.equal(popup.hidden, false);
  assert.equal(busy.statusPopoverOwner, pinned, '属主不能被改掉');
  busy.hideCreditTooltip();
  assert.equal(popup.hidden, false, '没有自己的属主时不能收起别人的浮层');

  // 关掉开关后 mouseout 仍会走到 hide：同样不能误关已固定的浮层。
  const off = popoverSandbox({ creditDetailHoverEnabled: () => false });
  const offPopup = off.showStatusPopover(pinned, '<div>模型限制</div>', 'rate-limit', 'side');
  off.showCreditTooltip(segment);
  off.hideCreditTooltip();
  assert.equal(offPopup.hidden, false, '关闭开关后 mouseout 不能收起已固定的浮层');
  assert.equal(off.statusPopoverOwner, pinned);

  // 没有别的属主时正常弹出，并能被自己的 mouseout 收起。
  const free = popoverSandbox();
  free.showCreditTooltip(segment);
  assert.equal(free.statusPopoverOwner, segment);
  assert.match(free.statusPopover.innerHTML, /10\.00 积分/);
  free.hideCreditTooltip();
  assert.equal(free.statusPopover.hidden, true);
});

test('账号设置二级窗口：标题栏可关闭、悬浮窗口三项开关成组、打开时翻译', () => {
  const start = injectSource.indexOf('function openAccountOrderModal()');
  const end = injectSource.indexOf('function setupCreditSummary()');
  assert.ok(start > 0 && end > start, '找不到账号设置弹窗');
  const body = injectSource.slice(start, end);
  assert.match(body, /wbs-account-order-head/);
  assert.match(body, /wbs-account-order-body/);
  assert.match(body, /data-order-close/);
  assert.match(body, /mask\.querySelector\('\[data-order-close\]'\)\.addEventListener\('click', close\)/, '关闭按钮真的能关');
  assert.match(body, /wbs-account-settings-group/);
  assert.match(body, /鼠标悬浮显示账号备注/);
  assert.match(body, /鼠标悬浮显示成长计划/);
  assert.match(body, /鼠标悬浮显示积分明细/);
  assert.match(body, /applyI18n\(mask\)/, '打开时翻译一次，英文界面不残留中文');
  assert.match(injectSource, /\.wbs-account-order-modal \.wbs-password-error:empty\{display:none\}/, '没有错误时不占空行');
});

test('积分汇总悬浮：汇总函数不引用 build 作用域外符号，能生成到期分布并带账号名', () => {
  const start = injectSource.indexOf('function summarizeCreditDays(');
  const end = injectSource.indexOf('function creditOpacity(');
  assert.ok(start > 0 && end > start, '找不到积分汇总函数');
  // 汇总函数在模块顶层执行，绝不能直接调用只存在于 build() 里的账号显示名函数，
  // 否则悬浮按钮时 show() 会在弹层出现前抛 ReferenceError，表现为「悬浮没有出现」。
  const box = runInSandbox(injectSource.slice(start, end), { isIdentityExpired: () => false });
  const now = Date.now();
  const DAY = 24 * 3600 * 1000;
  const summary = box.summarizeCreditDays([
    { uid: 'u1', credits: 30, creditSegments: [
      { remaining: 10, expiresAt: now + DAY, source: 'package' },
      { remaining: 20, expiresAt: now + 3 * DAY, source: 'meter' },
    ] },
    { uid: 'u2', credits: 5, creditSegments: [{ remaining: 5, expiresAt: now + DAY, source: 'meter' }] },
    { uid: 'u3', credits: 7, creditSegments: [{ remaining: 7, expiresAt: null }] },
    { uid: 'u4', credits: null },
  ], now, (account, fallback) => '已脱敏-' + (account.uid || fallback));
  assert.equal(summary.rows.length, 2, '缺失有效期的余额不猜测到期日');
  assert.equal(summary.rows[0].days, 1);
  assert.equal(summary.rows[0].credits, 15);
  assert.equal(summary.rows[1].days, 3);
  assert.equal(summary.rows[1].credits, 20);
  const segments = Object.getOwnPropertyDescriptor(summary.rows[0], 'segments').value;
  assert.equal(segments.map((segment) => segment.accountName).join(','), '已脱敏-u1,已脱敏-u2');
  assert.equal(summary.unavailable, 1);
  assert.equal(summary.accountCount, 4);
  assert.match(injectSource, /var summary = summarizeCreditDays\(state\.accounts, Date\.now\(\), resolveAccountLabel\)/,
    '调用处必须把 build 内的账号显示名解析器传进去，保证脱敏口径统一');
});
