'use strict';

// 灵感暂存：每会话独立、最多 5 条、原文/增强文双态、撤回可反复增强、跨账号键不含 uid。
// daemon 存储层用 vm 抽出纯函数做真实读写单测；前端接线与 API 路由用源码断言锁定。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daemonSource = read('daemon.js');
const injectSource = read('inject.js');

function slice(source, from, to, label) {
  const start = source.indexOf(from);
  assert.ok(start > 0, `${label} 起点不存在`);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `${label} 终点不存在`);
  return source.slice(start, end);
}

// 抽出灵感存储辅助函数（从 inspirationIndexPath 到 readComposerTextExpr 之前），在临时目录里跑真实读写。
function makeStoreHarness(temp) {
  const storeSrc = slice(
    daemonSource,
    'function inspirationIndexPath() {',
    '/**\n * 检测 WorkBuddy 当前是否在回复中',
    'inspiration store'
  );
  const MAX = 5;
  const sandbox = { DATA_DIR: temp, fs, path, MAX_INSPIRATIONS_PER_CONV: MAX, log: () => {}, safeKey: (s) => String(s || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) };
  vm.createContext(sandbox);
  vm.runInContext(storeSrc + '\nthis.API = { readInspirations, writeInspirations, normalizeInspirationContent, inspirationSummary, validateInspirationKey, listInspirationRecords, deleteInspirationsForConversations, migrateInspirationRecords, readInspirationRecord, persistInspirationRecord, displayInspirationContent, inspirationIndexPath };', sandbox);
  return sandbox.API;
}

test('灵感索引独立于旧 stash，键不含 uid，跨账号键一致', () => {
  assert.match(daemonSource, /function inspirationIndexPath\(\) \{\s*return path\.join\(DATA_DIR, 'inspiration-index\.json'\);\s*\}/, '独立索引文件');
  const add = slice(daemonSource, "p === '/api/inspiration-add'", '// 编辑：POST /api/inspiration-update', 'inspiration-add');
  assert.match(add, /const key = 'i__' \+ safeKey\(conv\) \+ '__' \+ Date\.now\(\)/, 'key 前缀 i__ 且只含会话');
  assert.doesNotMatch(add, /safeKey\(uid\)|body\.uid|current\(\)\.uid/, '新增灵感不接受 uid 入键');
  // 列表按会话过滤，不按 uid。
  const list = slice(daemonSource, "p === '/api/inspiration-list'", '// 详情：GET /api/inspiration-get', 'inspiration-list');
  assert.match(list, /listInspirationRecords\(conv\)/, '单会话视图按会话取');
  assert.match(list, /scope === 'all'/, '支持全部会话聚合视图');
  assert.match(list, /readInspirations\(\)\.sort/, '全部视图跨会话聚合，切会话也能找回');
  assert.doesNotMatch(list, /uid/, '列表不按账号过滤（跨账号可见）');
});

test('存储层真实读写：新增、双态、撤回、每会话隔离', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-inspiration-'));
  try {
    const api = makeStoreHarness(temp);
    const mk = (text) => api.normalizeInspirationContent({ text, items: [] });
    const base = (key, conv, content, createdAt) => ({
      key, conversationId: conv,
      createdAt, updatedAt: createdAt,
      original: content, enhanced: null, display: 'original', enhancedAt: null,
      summary: api.inspirationSummary(content),
    });

    // 两会话各写两条，互不串。
    api.writeInspirations([
      base('i__A__1', 'S1', mk('a1'), '2026-12-16T00:00:00.000Z'),
      base('i__A__2', 'S1', mk('a2'), '2026-12-17T00:00:00.000Z'),
      base('i__B__1', 'S2', mk('b1'), '2026-12-17T00:00:00.000Z'),
    ]);
    assert.equal(api.listInspirationRecords('S1').map((r) => String(r.key)).join(','), 'i__A__2,i__A__1', '按会话隔离且按创建时间倒序');
    assert.equal(api.listInspirationRecords('S2').map((r) => String(r.key)).join(','), 'i__B__1');

    // 增强：写 enhanced 并切 display，原文保留。
    const rec = api.readInspirationRecord('i__A__1');
    rec.enhanced = mk('a1-enhanced');
    rec.display = 'enhanced';
    api.persistInspirationRecord(rec);
    const enhanced = api.readInspirationRecord('i__A__1');
    assert.equal(enhanced.original.text, 'a1', '原文永久保留');
    assert.equal(enhanced.enhanced.text, 'a1-enhanced');
    assert.equal(api.displayInspirationContent(enhanced).text, 'a1-enhanced', '展示态为增强文');

    // 撤回：display 回原文，增强文仍在（可再次增强覆盖）。
    enhanced.display = 'original';
    api.persistInspirationRecord(enhanced);
    const reverted = api.readInspirationRecord('i__A__1');
    assert.equal(api.displayInspirationContent(reverted).text, 'a1', '撤回后展示原文');
    assert.ok(reverted.enhanced, '增强文保留，供反复增强');

    // 持久化到磁盘：换一个 harness 仍能读到。
    const api2 = makeStoreHarness(temp);
    assert.equal(api2.readInspirationRecord('i__A__1').enhanced.text, 'a1-enhanced', '跨进程持久化');

    // key 校验：拒绝路径穿越。
    assert.throws(() => api.validateInspirationKey('../evil'), /非法灵感 key/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('/api/inspiration-add 满 5 条返回 409，且拒绝空内容', () => {
  const block = slice(daemonSource, "p === '/api/inspiration-add'", '// 迁移：POST /api/inspiration-migrate', 'inspiration-add handler');
  assert.match(block, /existing\.length >= MAX_INSPIRATIONS_PER_CONV/, '达到上限判定');
  assert.match(block, /json\(res, 409,/, '满额返回 409');
  assert.match(block, /if \(!content\.text\.trim\(\) && !content\.items\.length\) return json\(res, 400/, '空内容拒绝');
});

test('新会话灵感桶：迁移记录改归属并重签 key，保留双态，目标满额时余下留原桶', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-inspiration-move-'));
  try {
    const api = makeStoreHarness(temp);
    const mk = (text) => api.normalizeInspirationContent({ text, items: [] });
    const base = (key, conv, content, createdAt) => ({
      key, conversationId: conv,
      createdAt, updatedAt: createdAt,
      original: content, enhanced: null, display: 'original', enhancedAt: null,
      summary: api.inspirationSummary(content),
    });
    const draftKey = 'wbs-new-session';
    api.writeInspirations([
      base('i__wbs-new-session__1_a', draftKey, mk('草稿一'), '2026-12-20T00:00:00.000Z'),
      base('i__wbs-new-session__2_b', draftKey, mk('草稿二'), '2026-12-20T00:01:00.000Z'),
      base('i__other__1_c', 'other', mk('别的会话'), '2026-12-20T00:02:00.000Z'),
    ]);
    // 给第二条加增强文，迁移后双态/展示态必须原样保留。
    const enhanced = api.readInspirationRecord('i__wbs-new-session__2_b');
    enhanced.enhanced = mk('草稿二-增强');
    enhanced.display = 'enhanced';
    enhanced.enhancedAt = '2026-12-20T00:03:00.000Z';
    api.persistInspirationRecord(enhanced);

    const moved = api.migrateInspirationRecords(draftKey, 'sess-new');
    assert.deepEqual(JSON.parse(JSON.stringify(moved)), { moved: 2, remaining: 0 }, '两条全部迁入新会话');
    const target = api.listInspirationRecords('sess-new');
    assert.equal(target.length, 2, '目标会话拿到两条');
    assert.deepEqual(Array.from(target, (r) => r.original.text).sort(), ['草稿一', '草稿二'], '内容完整迁移');
    assert.ok(target.every((r) => /^i__sess-new__/.test(r.key)), 'key 改签为新会话前缀');
    assert.equal(api.listInspirationRecords(draftKey).length, 0, '原草稿桶清空');
    assert.equal(api.listInspirationRecords('other').length, 1, '无关会话不受影响');
    const kept = target.find((r) => r.original.text === '草稿二');
    assert.equal(kept.display, 'enhanced', '展示态保留');
    assert.equal(kept.enhanced.text, '草稿二-增强', '增强文保留');
    assert.equal(kept.enhancedAt, '2026-12-20T00:03:00.000Z', '增强时间保留');

    // 目标会话已有 4 条：只放得下 1 条，另一条留在草稿桶。
    api.writeInspirations([
      base('i__wbs-new-session__3_a', draftKey, mk('待迁一'), '2026-12-20T00:04:00.000Z'),
      base('i__wbs-new-session__4_b', draftKey, mk('待迁二'), '2026-12-20T00:05:00.000Z'),
      ...Array.from({ length: 4 }, (_, i) => base('i__sess-new__e' + i, 'sess-new', mk('已有' + i), '2026-12-20T00:06:00.000Z')),
    ]);
    const partial = api.migrateInspirationRecords(draftKey, 'sess-new');
    assert.deepEqual(JSON.parse(JSON.stringify(partial)), { moved: 1, remaining: 1 }, '按目标空位迁移，余下不丢');
    assert.equal(api.listInspirationRecords('sess-new').length, 5, '目标不超过每会话上限');
    assert.equal(api.listInspirationRecords(draftKey).length, 1, '多余记录留在原桶');

    // 迁移接口接线。
    const migrateApi = slice(daemonSource, "p === '/api/inspiration-migrate'", '// 编辑：POST /api/inspiration-update', 'inspiration-migrate');
    assert.match(migrateApi, /migrateInspirationRecords\(from, to\)/, '路由复用存储层迁移');
    assert.match(migrateApi, /缺少会话 id/, '缺少 from/to 拒绝');
    const migrateFn = slice(daemonSource, 'function migrateInspirationRecords(from, to) {', 'function deleteInspirationsForConversations', 'migrateInspirationRecords');
    assert.match(migrateFn, /MAX_INSPIRATIONS_PER_CONV - already/, '按目标会话上限腾空位');
    assert.match(migrateFn, /conversationId: target/, '改归属到目标会话');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('新会话也直接显示灵感入口：CodeDaddy/WorkBuddy 新任务输入区与草稿桶接线', () => {
  const surface = slice(injectSource, 'var COMPOSER_SURFACE_SELECTOR =', 'function positionStash()', 'composer surface');
  assert.match(surface, /agents-chat-input/, 'CodeDaddy Agents 输入区容器');
  assert.match(surface, /agents-new-task-home|agents-new-task-composer/, 'CodeDaddy 新建任务输入区容器');
  assert.match(surface, /wb-home-composer|wb-home-route__input-box/, 'WorkBuddy 新任务输入区容器');
  const hasReal = slice(injectSource, 'function hasRealSessionComposer() {', 'function isWelcomePage()', 'hasRealSessionComposer');
  assert.match(hasReal, /isComposerSurfaceEditor\(ed\)/, '新任务输入区也算真实输入框，不再要求已建会话');
  const newSurface = slice(injectSource, 'function inspIsNewSessionSurface() {', 'var inspDraftKnownConvIds = null;', 'inspIsNewSessionSurface');
  assert.match(newSurface, /agents-new-task-button\.is-selected/, 'CodeDaddy 新建任务选中态识别');
  assert.match(newSurface, /querySelector\('\.wb-home-page'\)/, 'WorkBuddy 新任务首页识别');
  const inspId = slice(injectSource, 'function inspCurrentSessionId() {', 'function inspRecordByKey(key) {', 'inspCurrentSessionId');
  assert.match(inspId, /if \(inspIsNewSessionSurface\(\)\)[\s\S]*?return INSP_NEW_SESSION_CONV;[\s\S]*?return currentStashSessionId\(\);/, '新会话使用独立草稿桶，不落到侧栏第一个会话');
  assert.match(injectSource, /var INSP_NEW_SESSION_CONV = 'wbs-new-session';/, '新会话草稿桶常量');
  const load = slice(injectSource, 'function loadInspRecords() {', '// 每条灵感两件事', 'loadInspRecords');
  assert.match(load, /maybeMigrateInspDraft\(\)/, '加载前检查新会话迁移');
  const migrate = slice(injectSource, 'function maybeMigrateInspDraft() {', 'function inspCurrentSessionId() {', 'maybeMigrateInspDraft');
  assert.match(migrate, /api\('\/api\/inspiration-migrate'/, '首次拿到真实会话 id 后调用迁移接口');
  assert.match(migrate, /known\.indexOf\(real\) >= 0/, '点侧栏已有会话不迁移');
  assert.match(migrate, /Date\.now\(\) - inspDraftSendPendingAt > 120000/, '只在发送后短窗口内迁移');
  assert.match(injectSource, /function onInspSendClickCapture\(event\) \{[\s\S]*?noteInspNewSessionSend\(\);[\s\S]*?noteInspSendAttempt\(\);/, '点发送记录新会话发送待迁移');
  assert.match(injectSource, /function onInspSendKeydownCapture\(event\) \{[\s\S]*?noteInspNewSessionSend\(\);[\s\S]*?noteInspSendAttempt\(\);/, '回车发送同样记录待迁移');
  const clear = slice(injectSource, 'function clearModernComposerDraft(ed, sessionId) {', 'function clearComposerViaOnChange(expectedContent) {', 'clearModernComposerDraft');
  assert.match(clear, /var newSessionDraft = sessionId === INSP_NEW_SESSION_CONV;/, '识别新会话草稿桶');
  assert.match(clear, /if \(!storeMatched && newSessionDraft\)[\s\S]*?store\.api\.clear/, '新会话清空同 fiber 的 composer store');
});

test('编辑只落当前展示态，不改归属；撤回回原文；发送仅填入；增强操纵宿主按钮', () => {
  const update = slice(daemonSource, "p === '/api/inspiration-update'", '// 删除：POST /api/inspiration-delete', 'update');
  assert.match(update, /if \(rec\.display === 'enhanced' && rec\.enhanced\) rec\.enhanced = content;\s*else rec\.original = content;/, '实时保存到展示态');
  assert.doesNotMatch(update, /rec\.conversationId\s*=|rec\.createdAt\s*=|rec\.uid\s*=/, '不改归属/创建时间');

  const revert = slice(daemonSource, "p === '/api/inspiration-revert'", '// 发送：POST /api/inspiration-send', 'revert');
  assert.match(revert, /rec\.display = 'original'/, '撤回回原文');
  assert.doesNotMatch(revert, /rec\.enhanced = null/, '增强文不清空，可反复增强');

  const send = slice(daemonSource, "p === '/api/inspiration-send'", '// 增强：POST /api/inspiration-enhance', 'send');
  assert.match(send, /sendStashToComposer\(\{ content, noSend: true \}\)/, '发送仅填入不自动发送');

  const enhance = slice(daemonSource, "p === '/api/inspiration-enhance'", "p === '/api/open-dir'", 'enhance-exists');
  assert.match(enhance, /enhanceInspiration\(key\)/, '增强路由调用增强流程');
  const enhanceFn = slice(daemonSource, 'async function enhanceInspiration(key) {', '/**\n * 查询剩余积分余额', 'enhance fn');
  assert.match(enhanceFn, /sendStashToComposer\(\{ content: \{ text, items: \[\] \}, noSend: true \}\)/, '增强前置填入');
  assert.match(enhanceFn, /clickHostEnhanceButton\(\)/, '真实点击官方增强按钮');
  assert.match(enhanceFn, /rec\.enhanced = content;\s*rec\.display = 'enhanced';/, '结果写增强文并切展示态');
  const click = slice(daemonSource, 'async function clickHostEnhanceButton()', '/**\n * 对一条灵感执行增强', 'click fn');
  assert.match(click, /cdpMouseClick\('inspiration:enhance'/, '走真实鼠标点击');
  assert.match(click, /cr-enhance-button-tooltip/, '定位宿主增强按钮 selector');
});

test('sendStashToComposer 支持 noSend 仅填入分支', () => {
  const fn = slice(daemonSource, 'async function sendStashToComposer(record) {', '// 读取当前会话输入框纯文本', 'sendStashToComposer');
  assert.match(fn, /if \(record\.noSend\) \{[\s\S]*?return filled;\s*\}/, 'noSend 分支在填入后返回');
  const noSendBranch = slice(daemonSource, 'if (record.noSend) {', 'const sendExpr =', 'noSend');
  assert.doesNotMatch(noSendBranch, /cdpMouseClick/, '仅填入分支不点击发送');
});

test('前端：灵感按钮存入当前输入，浮层仅展示列表，会话页面板不放卡片', () => {
  assert.doesNotMatch(injectSource, /id="wbs-insp-card"/, '会话页面板不再出现灵感卡片');
  assert.doesNotMatch(injectSource, /id="wbs-insp-card-list"/, '会话页不再渲染灵感列表容器');
  assert.doesNotMatch(injectSource, /wbs-insp-card-list/, '卡片专用样式一并移除');
  assert.doesNotMatch(injectSource, /inspCard\.addEventListener/, '不再给会话页卡片绑事件');
  assert.match(injectSource, /id="wbs-insp-pop-list"/, '输入框灵感浮层保留列表容器');
  assert.match(injectSource, /pop\.addEventListener\('click', onInspCardClick\)/, '浮层行操作事件委托保留');
  assert.match(injectSource, /var INSP_LIMIT = 5;/, '每会话上限 5');
  assert.match(injectSource, /api\('\/api\/inspiration-add'/, '按钮走新增灵感 API');
  assert.doesNotMatch(injectSource, /scope: 'all'/, '不再有全部会话范围状态');
  assert.match(injectSource, /\/api\/inspiration-list\?conversationId=/, '只按当前会话拉取灵感');
  assert.doesNotMatch(injectSource, /id="wbs-insp-scope"|id="wbs-insp-pop-scope"/, '没有全部会话/当前会话切换');
  // 点击输入框灵感按钮：直接存入当前输入，不再打开浮层/切换。
  const btnClick = slice(injectSource, "listen(stashBtn, 'click', function (event) {", 'stashBusy = true;', 'stashBtn click');
  assert.match(btnClick, /saveComposerToInspiration\(\);\s*return;/, '点击按钮直接存为灵感');
  assert.doesNotMatch(btnClick, /openInspPopover\(\)/, '点击不再打开浮层');
  // 按钮显隐不再依赖输入框有内容。
  const shouldShow = slice(injectSource, 'function shouldShowStash() {', 'var stashSyncThrottle;', 'shouldShowStash');
  assert.match(shouldShow, /return hasRealSessionComposer\(\)/, '有真实会话输入框即显示');
  assert.doesNotMatch(shouldShow, /composerHasContent/, '不再要求输入框有内容');
});

test('输入框灵感按钮：改灯泡图标、固定图标钮、无原生 title 与滑出文字', () => {
  // Q2/Q3：title 原生悬浮提示去掉，只保留 aria-label； hover 不再滑出文字。
  assert.match(injectSource, /stashBtn\.setAttribute\('aria-label', '灵感暂存'\)/, '按钮无障碍名称');
  assert.doesNotMatch(injectSource, /stashBtn\.title\s*=/, '不再设置原生 title 悬浮提示');
  assert.match(injectSource, /stashBtn\.className = 'wbs-stash-inline wbs-stash-icon-only'/, '按钮固定图标态类');
  assert.match(injectSource, /\.wbs-stash-inline\.wbs-stash-icon-only \.wbs-stash-txt\{display:none!important\}/, '固定图标钮不显示滑出文字');
  assert.match(injectSource, /\.wbs-stash-inline\.wbs-stash-icon-only,\.wbs-stash-inline\.wbs-stash-icon-only:hover\{width:28px!important/, 'hover 不变宽');
  // 灯泡图标（实心填充 + 线性两套，替换旧标签图标）。
  const stashSvg = slice(injectSource, 'var STASH_SVG =', 'var EXPLORE_SVG =', 'STASH_SVG');
  assert.match(stashSvg, /<path d="M12 2a7 7 0 0 0-4\.2 12\.6/, '实心灯泡图标');
  assert.doesNotMatch(stashSvg, /M21\.41 11\.58/, '旧标签图标已移除');
  const nativeSvg = slice(injectSource, 'var NATIVE_STASH_SVG =', 'var NATIVE_EXPLORE_SVG =', 'NATIVE_STASH_SVG');
  assert.match(nativeSvg, /M12 3a6 6 0 0 0-3\.6 10\.8/, '线性灯泡图标');
});

test('浮层无底部存入行，行内仅正文与发送/删除两个小图标按钮', () => {
  const markup = slice(injectSource, 'function inspPopMarkup() {', 'function positionInspPopover() {', 'inspPopMarkup');
  assert.match(markup, /id="wbs-insp-pop-list"/, '浮层列表容器');
  assert.match(markup, /id="wbs-insp-pop-close"/, '浮层关闭按钮');
  assert.doesNotMatch(markup, /wbs-insp-pop-foot|wbs-insp-pop-save|存入当前输入/, '去掉底部存入当前输入整行');
  const rows = slice(injectSource, 'function inspRowsHtml(records) {', 'function renderInspRecords(data) {', 'inspRowsHtml');
  assert.match(rows, /class="wbs-insp-item"/, '行容器');
  assert.match(rows, /data-insp-fill="' \+ escAttr\(key\) \+ '"/, '点击正文填入输入框入口');
  assert.match(rows, /data-insp-direct-send="' \+ escAttr\(key\) \+ '"/, '直接发送图标入口');
  assert.match(rows, /aria-label="立即发送"/, '立即发送无障碍名');
  assert.match(rows, /class="wbs-insp-send-btn"/, '直接发送图标按钮');
  assert.match(rows, /class="wbs-insp-acts"/, '两个图标按钮成组');
  assert.match(rows, /class="wbs-insp-del-btn" type="button" data-insp-del="' \+ escAttr\(key\) \+ '" aria-label="删除"/, '删除图标按钮');
  assert.match(injectSource, /var INSP_DEL_SVG =[\s\S]*?<path d="M2\.5 4\.5h11"/, '删除图标为垃圾桶 SVG');
  assert.match(rows, /class="wbs-insp-tip"/, '左侧悬浮预览小窗容器');
  assert.match(rows, /class="wbs-insp-tip-body"/, '全文滚动容器');
  assert.doesNotMatch(rows, /data-insp-(toggle|edit|enhance|revert|send|done)="/, '编辑/增强/撤回/填入/完成按钮全部移除');
  assert.doesNotMatch(rows, /wbs-insp-ops|wbs-insp-badge|wbs-insp-editor|wbs-insp-full/, '操作行/徽章/编辑框/展开全文全部移除');
  const click = slice(injectSource, 'function onInspCardClick(event) {', 'function buildSessionsPane() {', 'onInspCardClick');
  assert.match(click, /api\('\/api\/inspiration-send'/, '复用灵感发送 API');
  assert.match(click, /direct \? \{ key: key, send: true \} : \{ key: key \}/, '直接发送图标带 send:true，点正文仅填入');
  assert.match(click, /setInspPending\(conv, \{ key: key, text: cur\.text \|\| '', at: Date\.now\(\) \}\)/, '填入后记录待发送灵感');
  assert.match(click, /var delBtn = target\.closest\('\[data-insp-del\]'\);/, '删除图标独立分支');
  assert.match(click, /api\('\/api\/inspiration-delete', \{[\s\S]*?body: JSON\.stringify\(\{ key: key \}\)[\s\S]*?clearInspPending\(conv, key\)[\s\S]*?loadInspRecords\(\)/, '删除走删除 API 并清待发送标记刷新列表');
  assert.match(click, /if \(inspPop && inspPop\.open\) closeInspPopover\(\);\s*api\('\/api\/inspiration-send'/, '点击后立刻收起浮层再请求填入/发送');
  assert.doesNotMatch(injectSource, /onInspContainerInput|flushInspSave|onInspEditorInput|ensureInspContent/, '去掉实时编辑/保存/详情读取前端链路');
  assert.doesNotMatch(injectSource, /'\/api\/inspiration-update'|'\/api\/inspiration-enhance'|'\/api\/inspiration-revert'/, '去掉编辑/增强/撤回前端 API 调用');
  assert.doesNotMatch(rows, /data-insp-revert="' \+ escAttr\(key\)/, '不再渲染撤回按钮');
});

test('悬浮出现浮层、移开收起，与快捷短语同款样式但更紧凑', () => {
  assert.match(injectSource, /var inspPop = null;/, '浮层状态');
  assert.match(injectSource, /className = 'wbs-explore-pop wbs-insp-pop'/, '复用快捷短语探索浮层样式');
  assert.match(injectSource, /stashBtn\.addEventListener\('mouseenter', function \(\) \{ cancelInspClose\(\); openInspPopover\(\); \}\)/, '鼠标悬浮按钮即弹出');
  assert.match(injectSource, /stashBtn\.addEventListener\('mouseleave', function \(\) \{ scheduleInspClose\(\); \}\)/, '移开按钮延时收起');
  assert.match(injectSource, /pop\.addEventListener\('mouseenter', onPopEnter\)/, '移入浮层取消收起');
  assert.match(injectSource, /pop\.addEventListener\('mouseleave', onPopLeave\)/, '移出浮层延时收起');
  assert.match(injectSource, /inspCloseTimer = setTimeout\(function \(\) \{[\s\S]*?closeInspPopover\(\);[\s\S]*?\}, 120\)/, '与快捷短语同款 120ms 延时');
  assert.match(injectSource, /function pointerInsideInsp\(\)[\s\S]*?matches\(':hover'\)/, '真实 :hover 判定');
  assert.match(injectSource, /window\.addEventListener\('blur', onWinBlur\)/, '窗口失焦收起');
  assert.match(injectSource, /document\.addEventListener\('mousemove', onDocMove, true\)/, 'mousemove 兜底收起');
  assert.match(injectSource, /function saveComposerToInspiration\(\)/, '点击按钮存入当前输入实现');
  const close = slice(injectSource, 'function closeInspPopover() {', 'function toggleInspPopover() {', 'closeInspPopover');
  assert.match(close, /inspPop\.open = false;[\s\S]*?classList\.remove\('is-open'\)/, '关闭同步收起');
  assert.doesNotMatch(close, /flushInspSave/, '关闭不依赖保存请求');
  assert.match(injectSource, /\.wbs-explore-pop\.wbs-insp-pop\{width:260px;max-width:86vw\}/, '浮层比快捷短语 280px 更收敛');
  assert.match(injectSource, /\.wbs-insp-send-btn\{[^}]*width:24px;height:24px/, '发送图标尺寸 24px');
  assert.match(injectSource, /\.wbs-insp-acts\{[^}]*gap:4px/, '图标按钮组 4px 间距');
  assert.match(injectSource, /\.wbs-insp-del-btn\{[^}]*width:24px;height:24px/, '删除图标尺寸 24px');
  assert.match(injectSource, /\.wbs-insp-del-btn:hover\{[^}]*#d64545/, '删除 hover 显红');
  assert.match(injectSource, /\.wbs-explore-insert\{[^}]*width:24px;height:24px/, '快捷短语图标尺寸 24px');
  assert.match(injectSource, /\.wbs-insp-item\{[^}]*padding:5px 6px 5px 8px/, '行内边距收紧');
  assert.match(injectSource, /\.wbs-insp-preview\{[^}]*line-clamp:2/, '预览两行省略');
  assert.match(injectSource, /pop\.addEventListener\('click', onInspCardClick\)/, '浮层复用行操作事件委托');
  assert.match(injectSource, /mountPersistentOverlay\(pop\)/, '浮层挂 body 覆盖层');
});

test('直接发送由 daemon 真实发送并在成功后自动删除；仅填入保留记录', () => {
  const send = slice(daemonSource, "p === '/api/inspiration-send'", '// 增强：POST /api/inspiration-enhance', 'inspiration-send');
  assert.match(send, /const wantSend = !!\(body && body\.send\);/, '识别直接发送标记');
  assert.match(send, /if \(wantSend\) \{[\s\S]*?sendStashToComposer\(\{ content \}\)[\s\S]*?sent\.sent[\s\S]*?writeInspirations\(next\)/, '发送成功后自动删除记录');
  assert.match(send, /const filled = await sendStashToComposer\(\{ content, noSend: true \}\)/, '仅填入仍不发送');
  const fillPart = send.slice(send.indexOf('const filled = await sendStashToComposer'));
  assert.doesNotMatch(fillPart, /writeInspirations|inspiration-delete/, '仅填入不删除记录');
});

test('用户手动发送后自动删除灵感；未发送的编辑或清空不删除', () => {
  const pen = slice(injectSource, 'function noteInspSendAttempt() {', 'function onInspSendClickCapture(event) {', 'noteInspSendAttempt');
  assert.match(pen, /if \(!cur\.text && !cur\.items\) return;/, '输入框空不触发');
  assert.match(pen, /clearInspPending\(conv, pending\.key\);\s*return;/, '已改成别的内容不删除');
  assert.match(pen, /if \(!now\.text && !now\.items\) \{[\s\S]*?deleteInspirationAfterSend\(key, conv\);/, '确认发送后输入框清空才删除');
  const del = slice(injectSource, 'function deleteInspirationAfterSend(key, conv) {', '// 发送尝试', 'deleteInspirationAfterSend');
  assert.match(del, /api\('\/api\/inspiration-delete'/, '走灵感删除 API');
  assert.match(injectSource, /document\.addEventListener\('click', onInspSendClickCapture, true\)/, '发送按钮点击捕获');
  assert.match(injectSource, /document\.addEventListener\('keydown', onInspSendKeydownCapture, true\)/, '回车发送捕获');
  assert.match(injectSource, /if \(event\.isComposing \|\| event\.keyCode === 229\) return;/, '输入法候选回车不误判');
  assert.doesNotMatch(injectSource, /inspCard\.addEventListener\('input'/, '移除编辑输入监听');
  assert.doesNotMatch(injectSource, /pop\.addEventListener\('input'/, '移除浮层编辑输入监听');
  // 直接发送前清掉旧的待发送标记，避免把另一条灵感误删。
  assert.match(injectSource, /clearInspPending\(conv\);[\s\S]*?api\('\/api\/inspiration-send'/, '直接发送前清旧标记');
  assert.match(injectSource, /var INSP_PENDING_KEY = 'wbs_insp_pending_v1';/, '待发送标记持久化到会话存储');
});

test('Q5 增强前记住输入框原草稿 成功失败后都恢复且结果只写回灵感条目', () => {
  const fn = slice(daemonSource, 'async function enhanceInspiration(key) {', 'function fetchResource(', 'enhanceInspiration');
  assert.match(fn, /const savedDraft = await readComposerTextNow\(\);/, '增强前记录原草稿');
  assert.match(fn, /const restored = await restoreComposerDraft\(savedDraft\);/, '增强后恢复原草稿');
  assert.match(fn, /catch \(e\) \{\s*failure = e;\s*\}/, '失败也走到恢复阶段');
  assert.match(fn, /outcome\.draftRestored = restored/, '返回恢复结果');
  const restore = slice(daemonSource, 'async function restoreComposerDraft(text) {', '/**\n * 对一条灵感执行增强', 'restoreComposerDraft');
  assert.match(restore, /sendStashToComposer\(\{ content: \{ text: draft, items: \[\] \}, noSend: true, allowEmpty: true \}\)/, '空草稿走 allowEmpty 清空');
  assert.match(daemonSource, /if \(!text && !allItems\.length && !record\.allowEmpty\) throw new Error\('暂存内容为空'\)/, 'allowEmpty 允许清空输入框');
  assert.match(daemonSource, /'button\[aria-label="增强提示词"\]'/, '5.13.1 官方增强按钮 selector');
});

test('按钮与设置开关可见文案改为灵感暂存，底层兼容 id/CSS 不变', () => {
  assert.match(injectSource, /<span class="wbs-stash-txt">灵感暂存<\/span>/, '按钮文案改名');
  assert.match(injectSource, /<span class="wbs-nd-title">灵感暂存<\/span>/, '设置开关文案改名');
  // 兼容别名：DOM/CSS/API 仍用 stash，避免破坏门禁与自动化草稿。
  assert.match(injectSource, /id="wbs-sess-stash"/, '开关 id 保持');
  assert.match(injectSource, /wbs-stash-inline/, '按钮 CSS 类保持');
  assert.match(daemonSource, /writeAutomationDraftStash/, '自动化草稿旁路保留');
});

test('填入与增强不再等待 AI 空闲：noSend 跳过 waitAiIdle，避免被停止态卡 60 秒', () => {
  const fn = slice(daemonSource, 'async function sendStashToComposer(record) {', 'async function clickHostEnhanceButton()', 'sendStashToComposer');
  assert.match(fn, /const skipIdle = !!\(record\.noSend \|\| record\.skipIdle\);/, 'noSend/skipIdle 跳过空闲等待');
  assert.match(fn, /if \(!skipIdle\) \{[\s\S]*?waitAiIdle\(60000, record\.isCancelled \? 100 : 500, record\.isCancelled\)/, '只有真正发送才等待 AI 空闲');
  assert.match(fn, /if \(record\.guard\) await record\.guard\(\);/, '跳过空闲等待后仍执行 guard');
  const enhanceFn = slice(daemonSource, 'async function enhanceInspiration(key) {', 'function fetchResource(', 'enhanceInspiration');
  assert.doesNotMatch(enhanceFn, /waitAiIdle\(/, '增强只改输入框，不再等待 AI 空闲');
  assert.match(enhanceFn, /const savedDraft = await readComposerTextNow\(\);/, '仍先记住原草稿');
});

test('灵感与快捷短语互斥：悬浮/打开一个时立刻收起另一个浮层', () => {
  const explore = slice(injectSource, 'function mountExplorePopover(button, popup, onClose) {', 'function mountQuickPhraseInsertTooltip(popup) {', 'mountExplorePopover');
  assert.match(explore, /function open\(\) \{[\s\S]*?closeInspPopover\(\);/, '快捷短语打开时立刻收起灵感浮层');
  const insp = slice(injectSource, 'function openInspPopover() {', 'function closeInspPopover() {', 'openInspPopover');
  assert.match(insp, /if \(exploreMenu && typeof exploreMenu\.close === 'function'\) exploreMenu\.close\(\);/, '灵感浮层打开时立刻收起快捷短语浮层');
});

test('灵感悬浮预览：左侧全文小窗与快捷短语同款可滚动，立即发送有悬浮提示', () => {
  assert.match(injectSource, /\.wbs-insp-item\{[^}]*position:relative/, '行作为预览定位基准');
  assert.match(injectSource, /\.wbs-insp-tip\{[^}]*right:calc\(100% \+ 10px\)/, '预览小窗出现在行左侧');
  assert.match(injectSource, /\.wbs-insp-tip\{[^}]*opacity:0;visibility:hidden/, '默认隐藏');
  assert.match(injectSource, /\.wbs-insp-tip\.is-visible\{opacity:1;visibility:visible;pointer-events:auto\}/, '悬停显示并可交互滚动');
  assert.match(injectSource, /\.wbs-insp-tip-body\{[^}]*max-height:240px;overflow-y:auto/, '长文可上下滚动');
  assert.match(injectSource, /\.wbs-insp-pop-list\{[^}]*overflow:visible/, '列表不裁切左侧小窗');
  assert.doesNotMatch(injectSource, /\.wbs-insp-card-list/, '不再有会话页卡片隐藏预览小窗的补丁');
  assert.match(injectSource, /wireInspHoverTips\(popList\)/, '浮层渲染后接线悬停预览');
  const wire = slice(injectSource, 'function wireInspHoverTips(listNode) {', 'function hideInspSendTip() {', 'wireInspHoverTips');
  assert.match(wire, /item\.addEventListener\('mouseenter', showTip\)/, '悬停行显示小窗');
  assert.match(wire, /item\.addEventListener\('mouseleave', hideTipDelayed\)/, '移开行延时收起');
  assert.match(wire, /tip\.addEventListener\('mouseenter'/, '移入小窗保持显示');
  assert.match(injectSource, /function loadInspTipText\(key\) \{[\s\S]*?\/api\/inspiration-get\?key=/, '按需读取当前展示态全文');
  assert.match(wire, /body\.textContent = full/, '全文回填预览小窗');
  assert.match(wire, /tip\.addEventListener\('mouseleave', hideTipDelayed\)/, '移出小窗延时收起');
  // 立即发送按钮悬浮提示。
  assert.match(injectSource, /sendTip\.id = 'wbs-insp-send-tooltip'/, '提示节点挂在覆盖层');
  assert.match(injectSource, /sendTip\.textContent = '立即发送'/, '提示文案立即发送');
  assert.match(injectSource, /'立即发送': 'Send now'/, '英文翻译');
  assert.match(injectSource, /pop\.addEventListener\('pointerover', onPopPointerOver\)/, '悬停发送按钮显示提示');
  assert.match(injectSource, /pop\.addEventListener\('pointerout', onPopPointerOut\)/, '移开隐藏提示');
  assert.match(injectSource, /showInspSendTip\(btn\)/, '按按钮位置定位提示');
  assert.match(injectSource, /target\.closest\('\[data-insp-direct-send\],\[data-insp-del\]'\)/, '发送与删除图标共用提示定位');
  assert.match(injectSource, /function inspTipLabelFor\(button\) \{[\s\S]*?hasAttribute\('data-insp-del'\)[\s\S]*?classList\.contains\('armed'\) \? '确认删除' : '删除'/, '删除图标提示文案随确认态切换');
  assert.match(injectSource, /if \(inspSendTip\.__inspTipLabel !== label\) \{[\s\S]*?inspSendTip\.textContent = label;[\s\S]*?applyI18n\(inspSendTip\)/, '动态切换提示文案并同步翻译');
  assert.match(injectSource, /function closeInspPopover\(\)[\s\S]*?hideInspSendTip\(\);/, '关闭浮层隐藏发送提示');
});

test('会话删除时按 conversationId 全局清理灵感，不分账号来源', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-inspiration-del-'));
  try {
    const api = makeStoreHarness(temp);
    const mk = (text) => api.normalizeInspirationContent({ text, items: [] });
    const rec = (key, conv, t) => ({
      key, conversationId: conv, createdAt: t, updatedAt: t,
      original: mk(t), enhanced: null, display: 'original', enhancedAt: null,
      summary: api.inspirationSummary(mk(t)),
    });
    api.writeInspirations([
      rec('i__A__1', 'conv-A', 'a1'),
      rec('i__A__2', 'conv-A', 'a2'),
      rec('i__B__1', 'conv-B', 'b1'),
    ]);
    assert.equal(api.deleteInspirationsForConversations(['conv-A']), 2, '删掉目标会话全部灵感');
    assert.equal(api.readInspirations().map((r) => r.key).join(','), 'i__B__1', '其它会话不受影响');
    assert.equal(api.deleteInspirationsForConversations(['conv-A']), 0, '重复清理幂等');
    assert.equal(api.deleteInspirationsForConversations(['conv-B', 'conv-A']), 1, '支持批量按会话清理');
    assert.equal(api.readInspirations().length, 0);
    assert.equal(api.deleteInspirationsForConversations([]), 0, '空列表不写盘');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('删除会话的各条路径都会清理对应灵感（面板/官方核对/永久清理/回收站/同步清理）', () => {
  const transactional = slice(daemonSource, 'async function deleteSessionCopiesTransactional(rows) {', 'async function deleteSessionCopies(memberIds, matchedRows, options = {}) {', 'deleteSessionCopiesTransactional');
  assert.match(transactional, /deleteInspirationsForConversations\(ids\)/, '事务删除成功后清理');
  const copies = slice(daemonSource, 'async function deleteSessionCopies(memberIds, matchedRows, options = {}) {', 'function handleApi(req, res) {', 'deleteSessionCopies');
  assert.ok((copies.match(/deleteInspirationsForConversations\(ids\)/g) || []).length >= 2, 'CodeDaddy 与 WorkBuddy 分支都清理');
  const reconcile = slice(daemonSource, 'async function reconcileOfficialSessionDeletions() {', '// Thin wrapper', 'reconcileOfficialSessionDeletions');
  assert.match(reconcile, /deleteInspirationsForConversations\(deletedRows\.map/, '官方已软删会话也清理');
  const soft = slice(daemonSource, 'async function softDeleteAutomationSessions(ids, reason) {', 'function buildAutomationRetentionPreview', 'softDeleteAutomationSessions');
  assert.match(soft, /deleteInspirationsForConversations\(targetIds\)/, '自动化软删会话清理');
  const purge = slice(daemonSource, "p === '/api/sessions/purge-deleted'", '// 恢复会话', 'purge-deleted');
  assert.match(purge, /deleteInspirationsForConversations\(deleteIds\)/, '永久清理已软删会话时清理');
});

test('删除灵感按钮与提示文案接入 i18n；点击后先收浮层不等待请求', () => {
  assert.match(injectSource, /'灵感已删除': 'Idea deleted'/, '删除成功文案翻译');
  assert.match(injectSource, /'删除': 'Delete'/, '删除提示翻译');
  const click = slice(injectSource, 'function onInspCardClick(event) {', 'function buildSessionsPane() {', 'onInspCardClick');
  assert.match(click, /delete inspUi\.tipTexts\[key\]/, '删除后清理预览缓存');
  assert.match(click, /loadInspRecords\(\)/, '删除后刷新当前会话灵感');
  assert.match(click, /var delRow = target\.closest\('\.wbs-insp-item'\);\s*if \(delRow\) delRow\.classList\.add\('is-busy'\)/, '删除中标记该行忙碌');
  assert.match(click, /if \(delRow\) delRow\.classList\.remove\('is-busy'\)/, '删除结束恢复该行');
});

test('填入提速：聚焦与内容探测合并为一次 CDP 往返，清空改轮询不再固定等待 120/300ms', () => {
  const fn = slice(daemonSource, 'async function sendStashToComposer(record) {', 'async function clickHostEnhanceButton()', 'sendStashToComposer');
  assert.match(fn, /var hasContent = String\(editorText \|\| ''\)\.replace\(\/\[\\\\uFEFF[\s\S]*?return \{ ok: true, hasContent: hasContent \};/, '聚焦表达式同时探测输入框是否已有内容');
  assert.doesNotMatch(fn, /const clr = await guardedSend\('Runtime\.evaluate'/, '不再单独发一次 clearExpr 探测');
  assert.match(fn, /if \(record\.requireEmpty && fv\.hasContent\)/, 'requireEmpty 用合并探测结果判定');
  assert.match(fn, /if \(!nativeTextInserted && fv\.hasContent\) \{/, '有内容才走清空分支');
  assert.match(fn, /setTimeout\(r, 16\)[\s\S]*?Input\.dispatchKeyEvent', \{ type: 'keyDown', key: 'Backspace'/, '全选后只等一帧再退格');
  assert.match(fn, /for \(let i = 0; i < 10; i\+\+\) \{[\s\S]*?setTimeout\(r, 15\)[\s\S]*?clearExpr[\s\S]*?if \(!evv \|\| evv\.ok === false \|\| !evv\.hasContent\) break;/, '退格后轮询清空结果自适应结束');
  assert.doesNotMatch(fn, /setTimeout\(r, 120\)/, '去掉全选后固定 120ms 等待');
  const clearBranch = slice(fn, 'if (!nativeTextInserted && fv.hasContent) {', '// 真实键入文本', 'clearBranch');
  assert.doesNotMatch(clearBranch, /setTimeout\(r, 120\)|setTimeout\(r, 300\)/, '清空分支去掉固定 120ms/300ms 等待');
  assert.match(fn, /const skipIdle = !!\(record\.noSend \|\| record\.skipIdle\);/, '仍跳过空闲等待');
});

test('删除灵感与账号页删除账号同款两击确认：首次点击进入红色确认态，3 秒内再点才删除', () => {
  const click = slice(injectSource, 'function onInspCardClick(event) {', 'function buildSessionsPane() {', 'onInspCardClick');
  const armPart = slice(click, "if (delBtn) {", 'disarmInspDelete();\n        hideInspSendTip();', 'delArm');
  assert.match(armPart, /if \(inspUi\.delArmedKey !== key\) \{[\s\S]*?disarmInspDelete\(\);[\s\S]*?inspUi\.delArmedKey = key;[\s\S]*?delBtn\.classList\.add\('armed'\);[\s\S]*?toast\('再次点击确认删除该灵感 删除后不可恢复', true, root\);[\s\S]*?setBuildTimeout\([\s\S]*?3000\)[\s\S]*?return;/, '首次点击只进入确认态并 3 秒后自动复位，不调用删除 API');
  assert.doesNotMatch(armPart, /\/api\/inspiration-delete|\/api\/inspiration-send/, '确认态阶段不发起删除或发送请求');
  assert.match(click, /disarmInspDelete\(\);\s*hideInspSendTip\(\);\s*inspUi\.busyKey = key;[\s\S]*?api\('\/api\/inspiration-delete'/, '第二次点击才真正调用删除 API');
  assert.match(injectSource, /function disarmInspDelete\(\) \{[\s\S]*?clearTimeout\(inspUi\.delArmedTimer\)[\s\S]*?inspUi\.delArmedKey = '';[\s\S]*?querySelectorAll\('\.wbs-insp-del-btn\.armed'\)[\s\S]*?classList\.remove\('armed'\)/, '复位清理定时器、状态与红色确认态');
  assert.match(injectSource, /function closeInspPopover\(\) \{\s*cancelInspClose\(\);\s*disarmInspDelete\(\);/, '关闭浮层自动取消确认态');
  assert.match(injectSource, /if \(inspPop && inspPop\.root && inspPop\.root\.isConnected && inspPop\.open\) \{\s*disarmInspDelete\(\);/, '列表重渲染自动取消确认态');
  assert.match(injectSource, /var dispose = function \(\) \{\s*cancelInspClose\(\);\s*disarmInspDelete\(\);/, '浮层销毁清理确认态定时器');
  assert.match(injectSource, /'再次点击确认删除该灵感 删除后不可恢复': 'Click again to confirm deleting this idea\. This cannot be undone\.'/, '二次确认提示有英文翻译');
  assert.match(injectSource, /\.wbs-insp-del-btn\.armed,\.wbs-insp-del-btn\.armed:hover\{background:#f53f3f;color:#fff\}/, '确认态与账号页删除按钮同为 #f53f3f 红底白图标');
});

// ===== 新版 WorkBuddy composer store 链路：真实源码切片 + 页面沙箱直接执行 =====
// 在 5.13+ 中直接 CDP 键入只改 DOM，不更新官方 store → 输入框不实时显示且发送按钮不可用。
// 这里把 daemon 的 sendStashToComposer 和 composerStoreTransferExpr 抽到 VM 里，用假
// CDP 页面沙箱执行真实源码，锁定「填入实时写入 store」「立即发送调用官方 send 并确认清空」。

function composerStoreHarness(pageOptions = {}) {
  const page = { calls: null, state: null };
  const state = page.state = {
    blocks: Array.isArray(pageOptions.blocks) ? pageOptions.blocks.map((b) => ({ ...b })) : [],
    activeSessionId: pageOptions.activeSessionId === undefined ? 'conv-1' : pageOptions.activeSessionId,
    storeFound: pageOptions.storeFound !== false,
    staleSameText: !!pageOptions.staleSameText,
    domText: pageOptions.domText === undefined
      ? (Array.isArray(pageOptions.blocks) ? pageOptions.blocks.map((b) => b.text || '').join('') : '')
      : pageOptions.domText,
    calls: { setText: [], clear: 0, send: 0, focusAtEnd: 0, focus: 0 },
    sendHandler: pageOptions.sendHandler || null,
  };
  const store = {
    getSnapshot() { return { activeSessionId: state.activeSessionId, draft: { content: { blocks: state.blocks } } }; },
    api: {
      getDraft() { return { content: { blocks: state.blocks.map((b) => ({ ...b })) } }; },
      isEmpty() { return !state.blocks.some((b) => b && b.type === 'text' && String(b.text || '').trim()); },
      setText(text) {
        state.calls.setText.push(text);
        const prevText = state.blocks.map((b) => b.text || '').join('');
        state.blocks = text ? [{ type: 'text', text }] : [];
        // 真实 store 对内容相同的 set-text 不产生新状态，订阅不会触发，DOM 保持原样。
        if (state.staleSameText && text === prevText) return;
        state.domText = text;
      },
      clear() { state.calls.clear += 1; state.blocks = []; state.domText = ''; },
      focusAtEnd() { state.calls.focusAtEnd += 1; },
      focus() { state.calls.focus += 1; },
      async send() {
        state.calls.send += 1;
        if (state.sendHandler) return state.sendHandler(state);
        state.blocks = [];
        state.domText = '';
        return { ok: true };
      },
    },
  };
  const editor = {
    tagName: 'DIV',
    getBoundingClientRect() { return { width: 600, height: 48, top: 400, left: 100, bottom: 448, right: 700 }; },
    closest() { return null; },
    parentElement: null,
    cloneNode() {
      return {
        innerText: state.domText,
        textContent: state.domText,
        querySelectorAll() { return []; },
      };
    },
  };
  if (state.storeFound) editor.__reactFiber$test = { memoizedProps: { store }, return: null };
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    document: {
      querySelector(sel) { return sel === '.voice-mic-wrap' ? null : null; },
      querySelectorAll(sel) { return /contenteditable/.test(sel) ? [editor] : []; },
    },
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; },
    setTimeout(fn) { fn(); return 0; },
  };
  vm.createContext(sandbox);
  page.sandbox = sandbox;
  page.window = windowObj;
  page.store = store;
  return page;
}

function loadComposerTransferExpr() {
  const fnSrc = slice(
    daemonSource,
    'function composerStoreTransferExpr(mode, text, options) {',
    '/**\n * 通过 CDP 把暂存内容发送到 WorkBuddy 输入框：',
    'composerStoreTransferExpr'
  );
  const box = {
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 60,
    COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 250,
  };
  vm.createContext(box);
  vm.runInContext(fnSrc + '\nthis.expr = composerStoreTransferExpr;', box);
  return box.expr;
}

function loadSendStashToComposer(page, options = {}) {
  const exprFn = loadComposerTransferExpr();
  const sendFnSrc = slice(
    daemonSource,
    'async function sendStashToComposer(record) {',
    '// 读取当前会话输入框纯文本',
    'sendStashToComposer'
  );
  const calls = { evaluate: 0, insertText: 0, mouseClick: 0, waitIdle: 0, beforeSubmit: 0, beforeSendCalledAt: -1, sendAt: -1 };
  const box = {
    cdp: { connected: true, targetUrl: 'sandbox' },
    PROFILE: { id: 'workbuddy-cn' },
    COMPOSER_SUBMIT_CONFIRM_ATTEMPTS: 60,
    COMPOSER_SUBMIT_CONFIRM_INTERVAL_MS: 250,
    log: () => {},
    waitAiIdle: async () => { calls.waitIdle += 1; return true; },
    cdpMouseClick: async () => { calls.mouseClick += 1; throw new Error('旧链路鼠标点击不应执行'); },
    cdpSend: async (method, params) => {
      if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
        calls.insertText += 1;
        throw new Error('旧链路 CDP 键入不应执行: ' + method);
      }
      if (method !== 'Runtime.evaluate') {
        calls.insertText += 1;
        throw new Error('旧链路 CDP 指令不应执行: ' + method);
      }
      calls.evaluate += 1;
      const value = await vm.runInContext(params.expression, page.sandbox);
      return { result: { value } };
    },
  };
  vm.createContext(box);
  box.composerStoreTransferExpr = exprFn;
  // 记录 beforeSubmit 与 store.send 的先后顺序。
  const originalSend = page.store.api.send;
  page.store.api.send = async function () {
    calls.sendAt = calls.beforeSubmit;
    return originalSend.apply(this, arguments);
  };
  vm.runInContext(sendFnSrc + '\nthis.sendStashToComposer = sendStashToComposer;', box);
  return {
    calls,
    async send(record) {
      if (record && typeof record.beforeSubmit === 'function') {
        const userBefore = record.beforeSubmit;
        record = { ...record, beforeSubmit: async () => { calls.beforeSubmit += 1; return userBefore(); } };
      }
      return box.sendStashToComposer(record);
    },
  };
}

test('新版输入框：填入实时写入官方 composer store 并聚焦，不走旧 CDP 键入', async () => {
  const page = composerStoreHarness();
  const harness = loadSendStashToComposer(page);
  const result = await harness.send({ content: { text: '第一行\n第二行', items: [] }, noSend: true });
  assert.equal(result.filled, true, '返回已填入');
  assert.equal(result.sent, false, '不发送');
  assert.deepEqual(page.state.calls.setText, ['第一行\n第二行'], '内容经 store.api.setText 写入，React 立即重渲染');
  assert.equal(page.state.calls.focusAtEnd, 1, '写入后聚焦输入框末尾');
  assert.equal(page.state.calls.send, 0, '仅填入不触发发送');
  assert.equal(harness.calls.insertText, 0, '不调用 Input.insertText');
  assert.equal(harness.calls.mouseClick, 0, '不点击发送按钮');
  assert.equal(page.state.blocks[0].text, '第一行\n第二行', 'store 草稿已是填入内容');
});

test('新版输入框：store 已是同一文本但输入框 DOM 未同步时，填入强制对账并当场可见', async () => {
  const page = composerStoreHarness({
    blocks: [{ type: 'text', text: '同一段灵感' }],
    staleSameText: true,
    domText: '',
  });
  const harness = loadSendStashToComposer(page);
  const result = await harness.send({ content: { text: '同一段灵感', items: [] }, noSend: true });
  assert.equal(result.filled, true, '返回已填入');
  assert.equal(page.state.domText, '同一段灵感', '可见输入框 DOM 立即与 store 一致');
  assert.ok(page.state.calls.clear >= 1, '通过 clear 制造状态变化驱动编辑器对账');
  assert.deepEqual(page.state.calls.setText, ['同一段灵感', '同一段灵感'], '先 setText 命中旧 store，再清空后写回');
});

test('存入灵感清空输入框前设置当前会话 id，避免绕过官方 store 只清 DOM', () => {
  const save = slice(injectSource, 'function saveComposerToInspiration() {', '// 灵感暂存与会话绑定', 'saveComposerToInspiration');
  assert.match(save, /stashSessionAtClick = inspSid \|\| null;[\s\S]*?clearComposerViaOnChange\(content\);/, '清空前绑定本次会话 id，clearModernComposerDraft 才会清官方 store 草稿');
});

test('新版输入框：立即发送走官方 store.api.send，发送成功清空草稿才算成功', async () => {
  const page = composerStoreHarness();
  const harness = loadSendStashToComposer(page);
  const result = await harness.send({ content: { text: '立即发送测试', items: [] } });
  assert.equal(result.sent, true, '返回已发送');
  assert.equal(page.state.calls.setText[0], '立即发送测试', '先写入待发送文本');
  assert.equal(page.state.calls.send, 1, '调用官方 store.api.send');
  assert.equal(page.state.blocks.length, 0, '发送后草稿清空');
  assert.equal(harness.calls.insertText, 0, '不依赖旧 CDP 键入');
  assert.equal(harness.calls.mouseClick, 0, '不依赖旧发送按钮点击');
  assert.equal(page.window.__wbsComposerTransfer, undefined, '提交后清理暂存引用');
});

test('新版输入框：发送前才调用 beforeSubmit，且 store 内容变化后拒绝误发', async () => {
  const page = composerStoreHarness();
  const harness = loadSendStashToComposer(page);
  let flag = false;
  await harness.send({
    content: { text: '发送顺序', items: [] },
    beforeSubmit: () => { flag = true; assert.equal(page.state.calls.send, 0, 'beforeSubmit 时尚未发送'); },
  });
  assert.equal(flag, true, 'beforeSubmit 已调用');
  assert.equal(harness.calls.beforeSubmit, 1, '只调用一次');
  assert.equal(page.state.calls.send, 1, '随后发送');

  const page2 = composerStoreHarness();
  const harness2 = loadSendStashToComposer(page2);
  let mutated = false;
  await assert.rejects(
    () => harness2.send({
      content: { text: '原始内容', items: [] },
      beforeSubmit: () => { mutated = true; page2.state.blocks = [{ type: 'text', text: '被用户改写' }]; },
    }),
    /输入框内容已变化 未发送/,
    'prepare 与 submit 之间内容被改动时拒绝发送'
  );
  assert.equal(mutated, true);
  assert.equal(page2.state.calls.send, 0, '未调用官方发送');
});

test('新版输入框：requireEmpty 保护已有草稿；allowEmpty 清空草稿', async () => {
  const page = composerStoreHarness({ blocks: [{ type: 'text', text: '用户草稿' }] });
  const harness = loadSendStashToComposer(page);
  await assert.rejects(
    () => harness.send({ content: { text: '新内容', items: [] }, requireEmpty: true }),
    /会话输入框非空 未覆盖草稿 未发送/,
    '非空草稿不被覆盖'
  );
  assert.equal(page.state.calls.setText.length, 0, '未写入任何文本');
  assert.equal(page.state.calls.send, 0, '未发送');

  const page2 = composerStoreHarness({ blocks: [{ type: 'text', text: '旧草稿' }] });
  const harness2 = loadSendStashToComposer(page2);
  const filled = await harness2.send({ content: { text: '', items: [] }, noSend: true, allowEmpty: true });
  assert.equal(filled.filled, true, '允许空草稿回填');
  assert.equal(page2.state.calls.clear, 1, '通过官方 store.api.clear 清空');
  assert.equal(page2.state.blocks.length, 0, '草稿已清空');
});

test('新版输入框：宿主拒绝发送、返回失败或草稿未清空时不报发送成功（灵感不被删除）', async () => {
  for (const [label, sendHandler, pattern] of [
    ['reject', async () => { throw new Error('host-rejected'); }, /host-rejected/],
    ['ok:false', async () => ({ ok: false, reason: 'before-send-rejected' }), /before-send-rejected/],
    ['未清空', async () => ({ ok: true }), /输入框仍有内容 未确认发送 不会自动重发/],
  ]) {
    const page = composerStoreHarness({ sendHandler });
    const harness = loadSendStashToComposer(page);
    await assert.rejects(
      () => harness.send({ content: { text: '会失败的内容', items: [] } }),
      pattern,
      label + ' 时必须抛出失败，不能返回 sent:true'
    );
    assert.equal(page.state.calls.send, 1, label + ' 只尝试发送一次，不自动重发');
    assert.ok(page.state.blocks.length > 0, label + ' 时草稿保留供重试');
  }
});

test('新版输入框：找不到官方 store 时返回 unavailable，交给旧链路回退', async () => {
  const page = composerStoreHarness({ storeFound: false });
  const exprFn = loadComposerTransferExpr();
  const value = await vm.runInContext(exprFn('fill', '文本', {}), page.sandbox);
  assert.equal(value.unavailable, true, '无 store 明确标记回退');
});

test('sendStashToComposer：纯文本先走 store 链路，rich items 与旧版仍保留原链路', () => {
  const fn = slice(daemonSource, 'async function sendStashToComposer(record) {', '// 读取当前会话输入框纯文本', 'sendStashToComposer');
  const storeAt = fn.indexOf('composerStoreTransferExpr(record.noSend ? \'fill\' : \'prepare\'');
  const legacyAt = fn.indexOf('const focusExpr =');
  assert.ok(storeAt > 0, '接入 store 写入/准备');
  assert.ok(legacyAt > 0 && storeAt < legacyAt, 'store 链路在旧 CDP 聚焦/键入之前');
  assert.match(fn, /const codeBuddyNative = typeof PROFILE !== 'undefined' && PROFILE &&\s*\(PROFILE\.id === 'codebuddy-cn' \|\| PROFILE\.id === 'codebuddy-intl'\);/, '识别 CodeDaddy 原生输入框');
  assert.match(fn, /if \(!allItems\.length && !codeBuddyNative\) \{[\s\S]*?composerStoreTransferExpr\(record\.noSend \? 'fill' : 'prepare'/, '仅 WorkBuddy 纯文本走 store；CodeDaddy 原生输入框与含图片/块的内容保留原链路');
  assert.match(fn, /if \(codeBuddyNative\) \{[\s\S]{0,900}ref\.replace\(/, 'CodeDaddy 纯文本经 imperative ref 即时同步 Slate 模型与 DOM，不等切会话重绘');
  assert.match(fn, /if \(record\.beforeSubmit\) await record\.beforeSubmit\(\);\s*if \(record\.guard\) await record\.guard\(\);\s*let submitted = null;/, '提交前执行 beforeSubmit/guard 钩子');
  assert.match(fn, /composerStoreTransferExpr\('submit'/, '提交阶段调用官方 store.api.send');
  assert.match(fn, /storeValue\.unavailable !== true/, 'store 不可用时回退旧链路');
  assert.match(fn, /via: 'composer-store'/, '返回结果标记 store 链路');
});
