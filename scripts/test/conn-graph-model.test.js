'use strict';

// 连接图的布局与连线模型 不碰 DOM，只跑 connBuildModel 的真实源码。
// 这里钉住三件事：200 条会话全画不截断、每条会话各自一条线（不合并）、账号列计数对得上。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function buildModel(options) {
  const opts = options || {};
  const start = injectSource.indexOf('    // ===== 连接图渲染');
  const end = injectSource.indexOf('    function paintConnEdges() {');
  assert.ok(start > 0 && end > start, '渲染模型源码切片失败');
  const groupCount = opts.groups === undefined ? 10 : opts.groups;
  const perGroup = opts.perGroup === undefined ? 20 : opts.perGroup;
  const accountCount = opts.accounts === undefined ? 20 : opts.accounts;
  const explicitIn = opts.explicit === undefined ? 0 : opts.explicit;
  const uids = [];
  for (let i = 0; i < accountCount; i++) uids.push('uid-' + i);
  const groups = [];
  let serial = 0;
  for (let g = 0; g < groupCount; g++) {
    const sessions = [];
    for (let s = 0; s < perGroup; s++) {
      serial += 1;
      sessions.push({
        id: 'sess-' + serial,
        title: '会话 ' + serial,
        cwd: 'E:\\proj' + g,
        user_id: 'uid-0',
        // undefined = 没设过自己的名单，继承工作区；null 是显式「全部账号」哨兵，不能拿来当继承。
        __connUids: serial <= explicitIn ? ['uid-1'] : undefined,
      });
    }
    groups.push({ key: 'E:\\proj' + g, cwd: 'E:\\proj' + g, uid: 'uid-0', label: '项目 ' + g, uids: uids.slice(), sessions: sessions });
  }
  const accounts = [];
  for (let i = 0; i < accountCount; i++) accounts.push({ uid: 'uid-' + i, nickname: '账号' + i });
  const sandbox = {
    CONN_ACC_COLORS: ['#4d8ff7', '#25a06b', '#e0843a', '#9b6cf0', '#e2596b', '#1f9fb5', '#c2a020', '#e069a8'],
    connGraphReadOnly: function () { return opts.readOnly === true; },
    connGraphClip: function (text, max) { return String(text || '').slice(0, max || 22); },
    connLayerId: function (kind, key) { return kind + ':' + String(key); },
    readConnLayerState: function () { return { focus: [] }; },
    sessTr: function (text) { return text; },
    syncSettingsAccounts: function () { return accounts; },
    connGraphUidLabel: function (uid) {
      if (uid === 'all') return '全部账号';
      for (var i = 0; i < accounts.length; i++) {
        if (String(accounts[i].uid) === String(uid)) return accounts[i].nickname || accounts[i].uid;
      }
      return String(uid).slice(0, 6);
    },
    connGraphGroups: function () { return groups; },
    connLayerFilter: function () {
      return {
        nodeVisible: function () { return true; },
        nodeRelated: function () { return true; },
        accountVisible: function () { return true; },
        allVisible: function () { return opts.hiddenAll !== true; },
      };
    },
    document: { getElementById: function () { return { clientWidth: 900 }; } },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.buildModel = connBuildModel;\nthis.focusEdges = function (ids) { connModel = this.buildModel(); return connFocusEdges(ids); };', sandbox, { filename: 'inject-connBuildModel.js' });
  if (opts.focus) return sandbox.focusEdges(opts.focus);
  return sandbox.buildModel();
}

test('200 条会话全画，不按工作区截断', () => {
  const model = buildModel({ groups: 10, perGroup: 20, accounts: 20 });
  const sessions = model.nodes.filter((node) => node.kind === 'session');
  assert.equal(sessions.length, 200, '一条会话都不能少');
  assert.ok(model.height > 200 * 20, '整列高度按全部会话铺开');
});

test('每条会话各自一条线，模型里不再有合并出来的带', () => {
  const model = buildModel({ groups: 10, perGroup: 20, accounts: 20 });
  assert.equal(model.bands, undefined, '不再有合并带');
  assert.equal(model.hairlines, undefined, '也不再有例外的逐条线');
  const sessions = model.nodes.filter((node) => node.kind === 'session');
  // 每个会话都带着自己那 20 颗账号：画的时候逐条出线，点哪条都找得到会话。
  sessions.forEach((node) => {
    assert.equal(node.uids.length, 20, '继承的名单原样留在会话上');
    assert.equal(node.explicit, false);
  });
});

test('自己设过名单的会话保留自己那份，其余照旧继承', () => {
  const model = buildModel({ groups: 10, perGroup: 20, accounts: 20, explicit: 3 });
  const sessions = model.nodes.filter((node) => node.kind === 'session');
  const own = sessions.filter((node) => node.explicit);
  assert.equal(own.length, 3, '例外的那几条仍在模型里');
  assert.deepEqual(own[0].uids, ['uid-1']);
  assert.equal(sessions.filter((node) => !node.explicit && node.uids.length === 20).length, 197);
});

test('共享池开启时一律按全部账号画，不按账号扇出', () => {
  const model = buildModel({ groups: 10, perGroup: 20, accounts: 20, readOnly: true });
  assert.equal(model.showAll, true);
  model.nodes.forEach((node) => {
    if (node.kind === 'session' || node.kind === 'workspace') assert.equal(node.uids, null);
  });
});

test('池里就算藏过全部账号，汇点也必须保留，否则整张图一条线都没有', () => {
  const model = buildModel({ groups: 3, perGroup: 4, accounts: 5, readOnly: true, hiddenAll: true });
  assert.equal(model.showAll, true, '池档强制显示全部账号');
  const all = model.nodes.find((node) => node.kind === 'account' && node.key === 'all');
  assert.ok(all, '汇点节点要在模型里');
  assert.equal(model.visibleAccounts.length, 0, '池里不摆逐颗账号，只留汇点');
  assert.equal(model.edgeTotal, 12, '每条会话一条线，全部汇到这颗节点');
});

test('账号列计数与节点顺序对得上', () => {
  const model = buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2 });
  assert.equal(model.accCount['uid-1'], 10, '两条例外加上八条继承');
  assert.equal(model.accCount['uid-2'], 8, '没有例外的账号只数继承');
  const order = model.order;
  assert.ok(order.indexOf('workspace:E:\\proj0') >= 0);
  assert.equal(order[order.length - 1].indexOf('account:'), 0, '账号排在图里最后一段');
});

test('点账号只返回它连到的那一束会话线，别的账号与工作区线都不返回', () => {
  const hit = buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2, focus: ['account:uid-1'] });
  assert.equal(hit.length, 10, '两条例外加八条继承都连到 uid-1');
  assert.ok(hit.every((edge) => edge.kind === 'session' && edge.uid === 'uid-1'), '只留选中账号自己的线');
  const rest = buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2, focus: ['account:uid-2'] });
  assert.equal(rest.length, 8, 'uid-2 只接了继承的八条会话');
  const one = buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2, focus: ['session:sess-1'] });
  assert.equal(one.length, 1);
  assert.equal(one[0].uid, 'uid-1');
  const ws = buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2, focus: ['workspace:E:\\proj0'] });
  assert.ok(ws.every((edge) => edge.kind === 'session'), '工作区选中也不凭空多出工作区线');
  assert.equal(ws.length, 62, '两条例外加三条继承二十颗账号');
});

test('模型边表：每条会话按账号逐条出边，边 id 唯一且回指会话与账号', () => {
  const model = buildModel({ groups: 2, perGroup: 5, accounts: 4, explicit: 0 });
  assert.equal(model.edges.length, 40, '10 条会话 × 4 颗账号逐条出边');
  const ids = model.edges.map((edge) => edge.id);
  assert.equal(new Set(ids).size, 40, '每条会话到每颗账号的边 id 唯一');
  const sample = model.edges.find((edge) => edge.kind === 'session' && edge.key === 'sess-2' && edge.uid === 'uid-2');
  assert.ok(sample, '能按会话与账号找回对应的线');
  assert.equal(sample.owner, 'uid-0');
  assert.equal(sample.id, 'session\u0001sess-2\u0001uid-0\u0001uid-2', '边 id 按 kind/key/owner/uid 稳定拼出');
  const perSession = model.edges.filter((edge) => edge.key === 'sess-1');
  assert.equal(perSession.length, 4, '一条会话连几颗账号就几条边');
  assert.deepEqual(Array.from(perSession, (edge) => edge.uid).sort(), ['uid-0', 'uid-1', 'uid-2', 'uid-3']);
});

test('模型边表：共享池每条会话只出到全部账号汇点的一条边', () => {
  const model = buildModel({ groups: 2, perGroup: 3, accounts: 4, readOnly: true });
  assert.equal(model.edges.length, 6, '6 条会话各一条线');
  assert.ok(model.edges.every((edge) => edge.kind === 'session' && edge.uid === 'all'), '池里不按账号扇出');
  assert.equal(new Set(model.edges.map((edge) => edge.id)).size, 6);
  assert.ok(model.edges.every((edge) => edge.id === 'session\u0001' + edge.key + '\u0001' + edge.owner + '\u0001all'));
});
