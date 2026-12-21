'use strict';

// 会话列表的行尾控件与组头契约：
//   1. 行内顺序固定为 标题 → 连接胶囊 → 删除按钮 → 大小；省略号菜单已移除，
//      删除不再藏进二级菜单（删除本身仍走两级确认）；
//   2. 已连接的会话 / 工作区在行尾画目标账号头像堆叠，未连接画同步箭头，
//      两者都打开同一个账号多选浮层；
//   3. 批量模式下行只切换勾选，不再渲染连接与删除按钮；
//   4. 组头不再显示「可见 / 总数」这类计数，折叠三角常驻组头最左；
//   5. 只要有会话就渲染折叠三角（含条数不超过默认展示量的组），空组不渲染；
//   6. 被筛选清空的组靠正文提示区分「筛选挡住」与「空间本来就空」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectPath = path.join(__dirname, '..', 'inject.js');
const injectSource = fs.readFileSync(injectPath, 'utf8').replace(/\r\n/g, '\n');

function sliceSource(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 与 session-single-sync.test.js 同一套沙箱：只切 renderSessions 依赖的那段源码。
function renderSessionsInSandbox(sessions, stateExtra) {
  const code = sliceSource(
    '    function isTaskSessionRecordUI(s) {',
    '    function updateAutoCopyAllButton() {',
    'renderSessions'
  );
  const listEl = { innerHTML: '', querySelector: function () { return null; } };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: [], selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0,
    sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const sandbox = {
    sessionsState: state,
    esc: escapeHtml,
    escAttr: escapeHtml,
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
    // 连接胶囊的解析与名字取自 renderSessions 之外的同名函数，切片里没有实现，按真实优先级注入。
    canonicalWorkspaceUI: function (value) { return String(value || ''); },
    syncTargetUidsFor: function (kind, key, uid, cwd) {
      const settings = state.syncSettings || {};
      const targets = settings.targets || {};
      let uids = null;
      if (kind === 'session') {
        const map = settings.sessionLineages && settings.sessionLineages[String(uid || '')];
        const lineageId = map && map[String(key)];
        const explicit = lineageId && settings.sessionTargets ? settings.sessionTargets[lineageId] : null;
        if (Array.isArray(explicit)) uids = explicit.map(String);
      }
      if (uids === null) {
        const wsList = targets.workspaces && targets.workspaces[String(cwd || key)];
        if (Array.isArray(wsList)) uids = wsList.map(String);
      }
      if (uids === null && Array.isArray(targets.default)) uids = targets.default.map(String);
      return uids;
    },
    syncTargetAccounts: function (uids) {
      const settings = state.syncSettings;
      if (!settings || !Array.isArray(settings.accounts)) return [];
      if (!state.syncLinked) return [];
      if (!uids) return settings.accounts.slice();
      const byUid = {};
      uids.forEach(function (one) { byUid[String(one)] = true; });
      return settings.accounts.filter(function (account) { return byUid[String(account.uid)]; });
    },
    syncChipLabel: function (account) { return String((account && account.nickname) || 'A').slice(0, 1); },
    resolveAccountLabel: function (account, fallback) {
      return String((account && (account.nickname || account.uid)) || fallback || '');
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

function spaceSession(id, extra) {
  return Object.assign({
    id, user_id: 'uid-a', title: '会话 ' + id, cwd: 'E:\\WorkDaddy',
    spaceId: 'space-1', spaceName: 'WorkDaddy', spaceOrder: 1, totalBytes: 10, last_activity_at: 1,
  }, extra || {});
}

function firstRow(html) {
  const start = html.indexOf('<div class="wbs-sess-row"');
  assert.ok(start >= 0, '列表里必须有会话行');
  const end = html.indexOf('<div class="wbs-sess-row"', start + 1);
  return html.slice(start, end < 0 ? html.length : end);
}

test('行内顺序为标题 → 连接胶囊 → 导出 → 删除 → 大小，省略号菜单已移除', () => {
  const { html } = renderSessionsInSandbox([spaceSession('sess-1'), spaceSession('sess-2')]);
  const row = firstRow(html);
  const iTitle = row.indexOf('wbs-sess-title');
  const iLink = row.indexOf('data-sess-part="row-link"');
  const iExport = row.indexOf('data-sess-part="row-export"');
  const iDelete = row.indexOf('data-sess-part="row-delete"');
  const iSize = row.indexOf('wbs-sess-size');
  assert.ok(iTitle >= 0 && iLink > iTitle, '连接胶囊必须在标题之后');
  assert.ok(iExport > iLink, '导出按钮在连接胶囊之后');
  assert.ok(iDelete > iExport, '删除按钮在导出之后');
  assert.ok(iSize > iDelete, '大小在删除按钮之后');
  assert.doesNotMatch(html, /wbs-sess-rowmenu|row-menu|data-row-open/, '省略号菜单不能再渲染');
  assert.match(row, /data-sess-part="row-link"[^>]*aria-haspopup="dialog"/, '连接胶囊要声明打开浮层');
  assert.match(row, /data-id="sess-1"[^>]*data-sess-part="row-delete"/, '删除按钮要带会话 id');

  // 组头类型图标要能被读出来：role=img + 可区分的无障碍名
  assert.match(html, /class="wbs-sess-group-type" role="img" title="空间" aria-label="空间"/);
});

test('已连接的会话画目标账号头像堆叠，未连接画同步箭头', () => {
  const { html } = renderSessionsInSandbox(
    [spaceSession('sess-1', { autoCopySession: true })],
    {
      syncLinked: true,
      syncSettings: {
        mode: 'session',
        accounts: [{ uid: 'uid-a', nickname: '阿伟', current: true }, { uid: 'uid-b', nickname: '贝塔' }],
        // 显式名单才逐个头像堆叠；default 为 null 是「不限账号」，只画一枚「全」标签。
        targets: { default: ['uid-a', 'uid-b'], workspaces: {}, sessions: {} },
      },
    }
  );
  const row = firstRow(html);
  assert.match(row, /class="wbs-sess-link is-on"/, '已连接要标记选中态');
  assert.equal((row.match(/class="wbs-sess-link-av"/g) || []).length, 2, '每个目标账号一颗头像');
  assert.match(row, /已同步到 阿伟 贝塔/, '标题写明同步到哪些账号');

  const { html: plain } = renderSessionsInSandbox([spaceSession('sess-1')]);
  assert.match(firstRow(plain), /class="wbs-sess-link"[^>]*data-sess-part="row-link"/, '未连接也要有入口');
  assert.doesNotMatch(firstRow(plain), /wbs-sess-link-stack/, '未连接不画头像堆叠');
});

test('批量模式下不渲染行内连接胶囊与删除按钮', () => {
  const { html } = renderSessionsInSandbox(
    [spaceSession('sess-1')],
    { batchMode: true, selected: {} }
  );
  assert.equal((html.match(/data-sess-part="row-link"/g) || []).length, 0, '批量模式不应有连接胶囊');
  assert.equal((html.match(/data-sess-part="row-delete"/g) || []).length, 0, '批量模式不应有删除按钮');
  assert.match(html, /class="wbs-sess-check"[^>]*data-sess-part="row-check"/, '批量模式只留勾选框');
});

test('组头不显示会话计数，折叠三角常驻组头最左', () => {
  const sessions = [];
  for (let i = 1; i <= 8; i += 1) sessions.push(spaceSession('sess-' + i));
  const expanded = renderSessionsInSandbox(sessions);
  // 组头右侧的「4 / 4」不是用户要的信息：条数从列表本身与「再显示」按钮读得出来。
  assert.doesNotMatch(expanded.html, /wbs-sess-group-count/, '组头不再渲染可见 / 总数计数');
  assert.doesNotMatch(expanded.html, /data-sess-part="group-count"/, '组头不再挂计数节点');
  const headStart = expanded.html.indexOf('wbs-sess-group-head');
  const headEnd = expanded.html.indexOf('</div>', headStart);
  const head = expanded.html.slice(headStart, headEnd);
  const iToggle = head.indexOf('wbs-sess-grouptoggle');
  const iName = head.indexOf('wbs-sess-group-name');
  assert.ok(iToggle >= 0 && iName > iToggle, '折叠三角必须在组名之前，贴着组头左上角');
  assert.match(expanded.html, /data-sess-part="group-toggle"[^>]*aria-expanded="true"/);
});

test('折叠到 0 条时三角朝右，正文给出「再显示 N 条」', () => {
  const sessions = [];
  for (let i = 1; i <= 8; i += 1) sessions.push(spaceSession('sess-' + i));
  const expanded = renderSessionsInSandbox(sessions);
  const key = /data-sess-part="group-toggle" data-ws="([^"]+)"/.exec(expanded.html);
  assert.ok(key, '有会话的组必须有折叠三角');
  const collapsed = renderSessionsInSandbox(sessions, { wsExpanded: { [key[1]]: 0 } });
  assert.match(collapsed.html, /data-sess-part="group-toggle"[^>]*aria-expanded="false"/);
  assert.match(collapsed.html, /再显示 8 条/, '收起后要留着一次点开全部行的入口');
});

test('条数不超过默认展示量的组也有折叠三角，空组没有', () => {
  const small = renderSessionsInSandbox([spaceSession('sess-1'), spaceSession('sess-2')]);
  assert.equal((small.html.match(/wbs-sess-grouptoggle/g) || []).length, 1, '两条的组同样要能收起展开');
  const empty = renderSessionsInSandbox([], {
    spaces: [{ id: 'space-9', name: '空空间', path: 'E:////空空间', sessionCount: 0 }],
  });
  assert.equal((empty.html.match(/wbs-sess-grouptoggle/g) || []).length, 0, '空组没有可折叠的行，不能留点不动的三角');
});

test('筛选清空后正文区分「筛选挡住」与「空间本来就空」', () => {
  const { html } = renderSessionsInSandbox([], {
    spaces: [{ id: 'space-1', name: 'WorkDaddy', path: 'E:////WorkDaddy', sessionCount: 5 }],
  });
  assert.match(html, /当前筛选下没有会话/);

  const emptySpace = renderSessionsInSandbox([], {
    spaces: [{ id: 'space-2', name: '空空间', path: 'E:////空空间', sessionCount: 0 }],
  });
  assert.match(emptySpace.html, /该空间还没有会话/);
});
