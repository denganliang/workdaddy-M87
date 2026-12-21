'use strict';

// 官方 WorkBuddy 的分组是「空间」：spaces.name 是侧边栏显示名，实际目录只是附属
// 信息。历史实现按 sessions.cwd 分组并直接把目录最后一段当标题，于是同一个空间
// 因为 D:\x 与 D:/x 两种写法被拆成两组，标题还显示成时间戳目录名。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../lib.js');

const B = String.fromCharCode(92);
const spaces = [
  { id: 'space-workdaddy', name: 'WorkDaddy', primary_folder_path: null, create_folder_path: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_12_07_20-03-23', pinned: 0, sort_order: 1 },
  { id: 'space-course', name: '课程学习', primary_folder_path: 'E:' + B + '课程学习', create_folder_path: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_11_24_14-13-38', pinned: 1, sort_order: 3 },
];
const folders = [
  { space_id: 'space-workdaddy', path: 'E:' + B + 'WorkDaddy' },
  { space_id: 'space-course', path: 'E:' + B + '课程学习' },
  { space_id: 'space-course', path: 'E:' + B + '旁听课程' },
  { space_id: 'space-deleted', path: 'E:' + B + '已删除空间' },
];

test('空间索引按 id 保留显示名与排序，按目录反查空间', () => {
  const index = lib.buildSpaceIndex(spaces, folders);
  assert.equal(index.supported, true);
  assert.equal(index.byId['space-workdaddy'].name, 'WorkDaddy');
  assert.equal(index.byId['space-course'].order, 3);
  assert.equal(index.byId['space-course'].pinned, true);
  // 空分组也要能显示，所以索引必须给出一个可读目录：优先空间自己的目录，
  // 其次 space_folders 的关联目录，最后才退回官方管理目录（不能当标题用）。
  assert.equal(index.byId['space-course'].path, 'E:' + B + '课程学习');
  assert.equal(index.byId['space-workdaddy'].path, 'E:' + B + 'WorkDaddy');
  const createOnly = lib.buildSpaceIndex([
    { id: 'space-new', name: '新建空间', primary_folder_path: null, create_folder_path: 'E:' + B + 'WorkBuddy' + B + 'spaces' + B + '2026_12_09_13-00-00', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(createOnly.byId['space-new'].path, 'E:' + B + 'WorkBuddy' + B + 'spaces' + B + '2026_12_09_13-00-00');
  // 一个空间可以有多个关联目录（space_folders），全部映射到同一个空间。
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:' + B + '旁听课程' }, index).id, 'space-course');
  // 斜杠方向、大小写都不应把同一空间拆开。
  assert.equal(lib.resolveSessionSpace({ cwd: 'e:/workdaddy' }, index).id, 'space-workdaddy');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_12_07_20-03-23' }, index).id, 'space-workdaddy');
  // 没有空间归属的会话不能被硬塞进任何分组。
  assert.equal(lib.resolveSessionSpace({ cwd: 'D:' + B + '独立项目' }, index), null);
  assert.equal(lib.resolveSessionSpace({ cwd: '' }, index), null);
});

test('会话行自带 space_id 时以官方归属为准，目录不一致也不影响', () => {
  const index = lib.buildSpaceIndex(spaces, folders);
  const hit = lib.resolveSessionSpace({ space_id: 'space-course', cwd: 'D:' + B + '别的地方' }, index);
  assert.equal(hit.id, 'space-course');
  assert.equal(hit.name, '课程学习');
  // 指向已删除空间的 space_id 不能直接用，退回目录反查。
  const fallback = lib.resolveSessionSpace({ space_id: 'space-deleted', cwd: 'E:' + B + 'WorkDaddy' }, index);
  assert.equal(fallback.id, 'space-workdaddy');
});

test('没有 spaces 表的环境（CodeDaddy / 旧库）返回空索引', () => {
  const index = lib.emptySpaceIndex();
  assert.equal(index.supported, false);
  assert.equal(lib.resolveSessionSpace({ space_id: 'x', cwd: 'E:' + B + 'WorkDaddy' }, index), null);
});

test('会话接口附带空间名，前端按空间分组并沿用官方排序', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  // 老库没有 space_id 列，必须先探测再拼 SQL，不能写死。
  assert.match(daemon, /async function sessionHasSpaceColumn\(\)/);
  assert.match(daemon, /PRAGMA table_info\(sessions\)/);
  assert.match(daemon, /\(hasSpaceColumn \? ", space_id" : ""\)/);
  assert.match(daemon, /row\.spaceId = space\.id;/);
  assert.match(daemon, /row\.spaceName = space\.name;/);
  assert.match(daemon, /row\.spaceOrder = space\.order;/);
  assert.match(daemon, /row\.spacePinned = space\.pinned;/);
  // 官方空间读取失败只能退回 cwd 分组，不能影响会话列表本身。
  assert.match(daemon, /buildSpaceIndex\(spaces, folders\)/);
  assert.match(daemon, /emptySpaceIndex\(\)/);
  assert.match(daemon, /读取官方空间信息失败 按工作目录分组/);

  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  // 分组键用 spaceId，标题用 spaceName，而不是目录最后一段。
  assert.match(inject, /function sessionGroupKeyUI\(s\) \{/);
  assert.match(inject, /owner \+ '::space:' \+ spaceId/);
  assert.match(inject, /var groupKey = sessionGroupKeyUI\(s\);/);
  assert.match(inject, /spaceName: String\(s\.spaceName \|\| ''\)\.trim\(\)/);
  assert.match(inject, /var groupLabel = group\.spaceName \|\| shortWs\(group\.cwd\)/);
  assert.match(inject, /esc\(groupLabel\)/);
  // 置顶空间优先，其余按组内最近活动时间从新到旧；时间相同才用后端下发的 spaces 顺序。
  assert.match(inject, /ga\.spacePinned \? 0 : \(\(ga\.latest \|\| 0\) > 0 \? 1 : 2\)/);
  assert.match(inject, /spaceRank\[ga\.spaceId\]/);
  // 勾选整组与展开都必须用同一把键，否则会选中别的分组。
  assert.equal((inject.match(/return sessionGroupKeyUI\(s\) === w2?;/g) || []).length, 2);
});
test('多个账号共用同一目录时按账号取各自的空间名', () => {
  const index = lib.buildSpaceIndex([
    { id: 'space-a', user_id: 'uid-a', name: 'A 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
    { id: 'space-b', user_id: 'uid-b', name: 'B 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:////Shared', user_id: 'uid-a' }, index).name, 'A 的项目');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:/shared', user_id: 'uid-b' }, index).name, 'B 的项目');
  // 严格分域：索引里只有 uid-a 的空间时，uid-b 的会话不能借用它的空间名，
  // 否则面板会把 B 的会话显示成 A 的空间（空组也会记到 A 名下）。
  const onlyA = lib.buildSpaceIndex([
    { id: 'space-a', user_id: 'uid-a', name: 'A 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:/shared', user_id: 'uid-b' }, onlyA), null);
  // 没有 user_id 的历史行才允许走全局兜底。
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:////Shared' }, onlyA).name, 'A 的项目');
  // 官方 space_id 是权威归属，不受目录与账号映射影响。
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-a', cwd: 'D:' + B + 'elsewhere', user_id: 'uid-b' }, onlyA).name, 'A 的项目');
});

test('没有会话的官方空间也要下发给面板（空分组也列出）', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  // 空间列表从官方空间索引派生，而不是从会话行反推，否则空空间永远不出现。
  assert.match(daemon, /const spaces = spaceIndex\.supported/);
  assert.match(daemon, /Object\.keys\(spaceIndex\.byId\)/);
  // 指定账号时只下发该账号的空间，避免多账号视图串组。
  assert.match(daemon, /\.filter\(\(space\) => !uid \|\| !space\.uid \|\| space\.uid === uid\)/);
  // 会话数用未按时间筛选的 allSessions 统计：前端据此区分「空间是空的」与
  // 「有会话但被当前筛选挡住」，不能把两者说成同一件事。
  assert.match(daemon, /const spaceSessionCount = Object\.create\(null\);/);
  assert.match(daemon, /allSessions\.forEach\(\(row\) => \{/);
  assert.match(daemon, /sessionCount: spaceSessionCount\[space\.id\] \|\| 0/);
  // 置顶优先 + sort_order，与服务端给会话行的排序一致。
  assert.match(daemon, /if \(a\.pinned !== b\.pinned\) return a\.pinned \? -1 : 1;/);
  assert.match(daemon, /\n          spaces,\n/);
  // 空间表被改写（合并重复工作区 / 账号归属迁移）后必须立刻作废索引，否则
  // 15 秒内下发的 spaces 仍带旧 user_id / 旧排序，当前账号的空组会被滤掉。
  assert.match(daemon, /function invalidateSpaceIndexCache\(\)/);
  assert.equal((daemon.match(/invalidateSpaceIndexCache\(\);/g) || []).length, 4, '归属迁移、空间去重、去重中断补回、工作区置顶状态写入四条写路径都要作废空间索引');
  // 数据库被临时占用时保留最近一次可用索引（最多 5 分钟），不要立刻退化成 cwd。
  assert.match(daemon, /const SPACE_INDEX_STALE_MAX_MS = 5 \* 60 \* 1000;/);
  assert.match(daemon, /const keepPrevious = previous && previous\.supported/);
  // 一个空间的多个关联目录按确定顺序取，tooltip 不会每次刷新换一个路径。
  assert.match(daemon, /FROM space_folders ORDER BY space_id, path;/);
  // 任务会话在面板里单独归入「任务」组，不计入空间的会话数。
  assert.match(daemon, /if \(Number\(row\.is_playground\) === 1\) return;/);

  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(inject, /function sessionSpacesUI\(\) \{/);
  assert.match(inject, /if \(uid && owner && owner !== uid\) return false;/);
  // 空列表但有空间时不能提前渲染「当前筛选下没有会话」。
  assert.match(inject, /if \(!filteredSessions\(\)\.length && \(mismatch \|\| !spaceList\.length\)\) \{/);
  assert.match(inject, /spaceList\.forEach\(function \(space\) \{/);
  assert.match(inject, /spaceSessionCount: Number\(space\.sessionCount\) \|\| 0/);
  // 空组正文要区分两种空，并且不渲染整组自动同步 / 勾选框。
  assert.match(inject, /group\.spaceSessionCount > 0 \? '当前筛选下没有会话' : '该空间还没有会话'/);
  assert.match(inject, /wbs-sess-row-empty/);
  assert.match(inject, /\(batch && arr\.length \? '<input type="checkbox" class="wbs-ws-check"/);
  // 排序采用后端下发的 spaces 顺序，不能在同 sort_order 时退回「谁先出现」。
  assert.match(inject, /var spaceRank = Object\.create\(null\);/);
  assert.match(inject, /if \(ra !== rb\) return ra - rb;/);
  // 新增文案必须进英文表，否则英文环境下空组标题与提示都是中文。
  assert.match(inject, /'该空间还没有会话': 'No sessions in this space yet'/);
  assert.match(inject, /'未命名空间': 'Untitled space'/);
  // 只剩空分组时批量入口应禁用（否则进去后所有操作都因为「已选 0」隐藏）。
  assert.match(inject, /batchBtn\.disabled = !sessionsState\.batchMode && filteredSessions\(\)\.length === 0;/);
});

// 真实跑一遍 renderSessions：空分组是用户可见行为，只靠源码正则容易漏掉
// 「组补进去了但正文没渲染」这类半成品。分组/筛选函数（filteredSessions、
// sessionSpacesUI、sessionGroupKeyUI、canonicalWorkspaceUI）直接执行 inject.js
// 里的真实源码，避免测试桩与生产实现分叉后仍然显示绿。
function renderSessionsInSandbox(sessions, spaceRows, stateExtra) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  // 切片要一直覆盖到 renderSessions 依赖的 isSharedPoolEnabledUI（定义在其后），
  // 但停在 updateAutoCopyAllButton 之前，那里开始是界面按钮而不是分组逻辑。
  const start = source.indexOf('    function isTaskSessionRecordUI(s) {');
  const end = source.indexOf('    function updateAutoCopyAllButton() {');
  assert.ok(start > 0 && end > start, 'renderSessions 源码切片失败');
  const code = source.slice(start, end);
  assert.ok(code.trimEnd().endsWith('}'), 'renderSessions 源码切片必须在函数右括号处完整结束');
  assert.match(code, /function sessionSpacesUI\(\) \{/);
  assert.match(code, /function filteredSessions\(\) \{/);
  const listEl = { innerHTML: '', querySelector: function () { return null; } };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: spaceRows, selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0, sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const escapeHtml = function (value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };
  const sandbox = {
    sessionsState: state,
    // 这一组是与「空间分组」无关的展示工具与界面钩子，保留桩即可；分组逻辑本身
    // 全部来自上面的真实切片。
    esc: escapeHtml,
    escAttr: escapeHtml,
    // 组头文案走 sessTr：沙箱里按原字返回，中文键本身就是期望输出。
    sessTr: function (value) { return value; },
    fmtHumanTime: function () { return '刚刚'; },
    sessionCopySizeText: function () { return '1 KB'; },
    EXPORT_ICON: '<svg class="wbs-sess-export-icon" aria-hidden="true"></svg>',
    sessionCopyCountText: function (n) { return String(n); },
    shortWs: function (w) { const parts = String(w || '').split(/[\\/]/); return parts[parts.length - 1] || ''; },
    updateAutoCopyAllButton: function () {},
    updateAutomationSyncButton: function () {},
    updateSharedPoolButton: function () {},
    updateSessionSummary: function () {},
    bindSessEvents: function () {},
    sessionsPane: {
      querySelector: function (selector) {
        if (selector === '#wbs-sess-list') return listEl;
        if (selector === '#wbs-sess-count') return countEl;
        return null;
      },
    },
    root: {},
    toast: function () {},
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

test('没有会话的官方空间渲染成空分组，并区分「空间是空的」与「筛选挡住」', () => {
  const { html } = renderSessionsInSandbox([], [
    { id: 'space-empty', uid: 'uid-a', name: 'TraeDaddy', order: 1, pinned: false, path: 'E:\\TraeDaddy', sessionCount: 0 },
    { id: 'space-filtered', uid: 'uid-a', name: '课程学习', order: 3, pinned: false, path: 'E:\\课程学习', sessionCount: 4 },
    { id: 'space-other-account', uid: 'uid-b', name: '别的账号的空间', order: 0, pinned: true, path: 'D:\\x', sessionCount: 0 },
  ]);
  assert.match(html, /TraeDaddy/);
  assert.match(html, /课程学习/);
  assert.match(html, /该空间还没有会话/);
  assert.match(html, /当前筛选下没有会话/);
  assert.equal((html.match(/wbs-sess-row-empty/g) || []).length, 2);
  // 指定账号时不能把别的账号的空空间也铺进来。
  assert.doesNotMatch(html, /别的账号的空间/);
  // 空组没有会话可勾选，不能出现整组勾选框。
  assert.equal((html.match(/class="wbs-ws-check"/g) || []).length, 0);
});

test('批量模式下只有含会话的空间才出现整组勾选框', () => {
  const { html } = renderSessionsInSandbox([
    { id: 's1', user_id: 'uid-a', title: '会话一', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', spaceOrder: 1, spacePinned: false, totalBytes: 10, last_activity_at: 1 },
  ], [
    { id: 'space-work', uid: 'uid-a', name: 'WorkDaddy', order: 1, pinned: false, path: 'E:\\WorkDaddy', sessionCount: 1 },
    { id: 'space-empty', uid: 'uid-a', name: '空空间', order: 2, pinned: false, path: 'E:\\空空间', sessionCount: 0 },
  ], { batchMode: true });
  assert.equal((html.match(/class="wbs-ws-check"/g) || []).length, 1);
  assert.match(html, /空空间/);
  assert.match(html, /该空间还没有会话/);
  // 有会话的空间已经在 groups 里，不能再补一个同名空组。
  assert.equal((html.match(/wbs-sess-group-head"/g) || []).length, 2);
});

test('既没有会话也没有官方空间时保留原来的空态', () => {
  const { html } = renderSessionsInSandbox([], [], {});
  assert.match(html, /wbs-empty/);
  assert.match(html, /当前筛选下没有会话/);
});

test('共享池「归属其他账号」提示优先于空分组', () => {
  // 当前账号只要有一个空空间，就不能拿「该空间还没有会话」盖掉可修复的归属问题。
  const { html } = renderSessionsInSandbox([], [
    { id: 'space-empty', uid: 'uid-a', name: '空空间', order: 1, pinned: false, path: 'E:\\空空间', sessionCount: 0 },
  ], { sharedPool: { enabled: true }, ownership: { mismatch: true, otherTotal: 3 } });
  assert.match(html, /归属其他账号/);
  assert.doesNotMatch(html, /该空间还没有会话/);
});

test('最近使用的组排在前面，活动时间相同才按后端空间顺序', () => {
  const { html } = renderSessionsInSandbox([
    { id: 's1', user_id: 'uid-a', title: '会话一', cwd: 'E:\\has', spaceId: 'space-has', spaceName: '有会话', spaceOrder: 0, spacePinned: false, totalBytes: 10, last_activity_at: 1 },
  ], [
    { id: 'space-empty-first', uid: 'uid-a', name: '空一', order: 0, pinned: false, path: 'E:\\a', sessionCount: 0 },
    { id: 'space-has', uid: 'uid-a', name: '有会话', order: 0, pinned: false, path: 'E:\\has', sessionCount: 1 },
    { id: 'space-empty-second', uid: 'uid-a', name: '空二', order: 0, pinned: false, path: 'E:\\b', sessionCount: 0 },
  ]);
  const active = html.indexOf('有会话');
  const first = html.indexOf('空一');
  const last = html.indexOf('空二');
  // 有序会活动的组在最上面；两个空组没有活动时间，按后端顺序排在后面。
  assert.ok(active >= 0 && first > active && last > first, '按最近活动倒序，空组垫底：' + html.slice(0, 200));
});

test('任务组按最近活动参与排序，不固定钉在列表顶部', () => {
  const spaceRows = [
    { id: 'space-work', uid: 'uid-a', name: 'WorkDaddy', order: 1, pinned: false, path: 'E:\\WorkDaddy', sessionCount: 1 },
  ];
  const workSession = { id: 's1', user_id: 'uid-a', title: '刚用过的会话', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', spaceOrder: 1, spacePinned: false, totalBytes: 10, last_activity_at: 900 };
  // 任务组是「没有工作区的会话」，不是空间；它必须先和其他组排队，
  // 否则固定在最上面就会把刚用过的空间挤下去。
  const older = renderSessionsInSandbox([
    { id: 'task-1', user_id: 'uid-a', title: '旧的一次性任务', is_playground: 1, totalBytes: 10, last_activity_at: 100 },
    workSession,
  ], spaceRows);
  assert.ok(older.html.indexOf('刚用过的会话') >= 0 && older.html.indexOf('wbs-sess-tasks') > older.html.indexOf('刚用过的会话'),
    '任务组比空间旧时必须排在空间后面：' + older.html.slice(0, 240));

  const newer = renderSessionsInSandbox([
    { id: 'task-1', user_id: 'uid-a', title: '刚跑过的一次性任务', is_playground: 1, totalBytes: 10, last_activity_at: 990 },
    workSession,
  ], spaceRows);
  assert.ok(newer.html.indexOf('wbs-sess-tasks') >= 0 && newer.html.indexOf('wbs-sess-tasks') < newer.html.indexOf('刚用过的会话'),
    '任务组比空间新时必须排在空间前面：' + newer.html.slice(0, 240));
});
