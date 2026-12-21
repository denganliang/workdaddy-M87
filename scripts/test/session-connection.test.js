'use strict';

// POST /api/sessions/connection：一次请求同时落「是否连接」与「连接哪些账号」。
// 直接执行 daemon 里的真实路由体：只把 DATA_DIR 换成临时目录、把共享池开关换成桩，
// 读写全部走 lib 的真实实现；沙箱不启服务、不占端口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../lib.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

function loadConnectionRoute() {
  const marker = "if (req.method === 'POST' && p === '/api/sessions/connection') {";
  const start = daemonSource.indexOf(marker);
  assert.ok(start > 0, '连接接口必须存在');
  const end = daemonSource.indexOf('\n  }\n', start);
  assert.ok(end > start, '连接接口必须有明确结束位置');
  return daemonSource.slice(start, end + 4);
}

const routeBody = loadConnectionRoute();

function temporaryDataDir(t, autoCopy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-session-connection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy: autoCopy }, null, 2));
  return root;
}

function readRawAutoCopy(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')).autoCopy;
}

// 一条会话规则：sess-a 已进 lineage-a，但只是「未显式开启」的哨兵值。
function seedConfig(overrides) {
  return Object.assign({
    version: 2,
    mode: 'session',
    modeChosen: true,
    allSessions: false,
    targets: { default: null, workspaces: {}, sessions: {} },
    sessions: {
      'lineage-a': { enabled: false, userDisabled: false, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-a' }] },
    },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-a' } },
    workspaces: {},
    copies: {},
  }, overrides || {});
}

// 执行真实路由体。返回 { statusCode, body }。
function callConnection(dataDir, payload, options) {
  const opts = options || {};
  const sandbox = {
    DATA_DIR: dataDir,
    req: { method: 'POST', url: '/api/sessions/connection' },
    p: '/api/sessions/connection',
    res: {},
    readBody: () => Promise.resolve(payload),
    json: (res, code, body) => {
      res.statusCode = code;
      res.body = body;
      return res;
    },
    sharedSessionPoolEnabled: () => opts.pool === true,
    getAutoCopySession: (dir, uid, key) => lib.getAutoCopySession(dir, uid, key),
    setAutoCopyRule: (dir, rule) => lib.setAutoCopyRule(dir, rule),
    setAutoCopyTargets: (dir, targets) => lib.setAutoCopyTargets(dir, targets),
    invalidateAutoCopyConfigCache: (dir) => lib.invalidateAutoCopyConfigCache(dir),
    canonicalWorkspace: (value) => lib.canonicalWorkspace(value),
    // 任务组分支要读库核对归属：行由用例给定，校验函数可注入失败账号。
    sqliteQuery: async () => (opts.rows || []),
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,128}$/.test(String(id || '')),
    assertSessionAccountIdentity: (uid) => {
      if (opts.rejectUid && String(opts.rejectUid) === String(uid)) throw new Error('账号不匹配');
      return true;
    },
    path,
    fs,
  };
  sandbox.__run = vm.runInNewContext('(function () {' + routeBody + '\n})', sandbox);
  return sandbox.__run().then(() => sandbox.res);
}

test('连接一条会话同时写入规则与目标账号名单', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b', 'uid-c'] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.scope, 'session');
  assert.equal(res.body.enabled, true);
  assert.equal(res.body.lineageId, 'lineage-a', 'sessionId 必须解析成 lineageId 再写名单');
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.sessions['lineage-a'].enabled, true);
  assert.equal(written.sessions['lineage-a'].userDisabled, false, '重新连接要清掉用户关闭标记');
  assert.deepEqual(written.targets.sessions['lineage-a'], ['uid-b', 'uid-c']);
  // 解析出的 lineageId 与规则索引保持一致，后续断开才有落点。
  assert.equal(written.sessionIndex['uid-a']['sess-a'], 'lineage-a');
});

test('断开连接写 userDisabled 并清掉名单，下次连接不沿用旧账号', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b', 'uid-c'] });
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: false });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.enabled, false);
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.sessions['lineage-a'].userDisabled, true);
  assert.equal(written.sessions['lineage-a'].enabled, true, '用户关闭只写 userDisabled，不动 enabled 哨兵');
  assert.equal(written.targets.sessions['lineage-a'], undefined, '断开后名单不得留到下次连接悄悄沿用');
});

test('省略 uids 表示不限账号：写显式全部账号哨兵，压过工作区名单且不再沿用旧名单', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b'] });
  assert.deepEqual(readRawAutoCopy(dataDir).targets.sessions['lineage-a'], ['uid-b']);
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true });
  assert.equal(res.statusCode, 200);
  const targets = readRawAutoCopy(dataDir).targets;
  assert.equal(Object.prototype.hasOwnProperty.call(targets.sessions, 'lineage-a'), true, '保留键，不能靠删键回落继承');
  assert.equal(targets.sessions['lineage-a'], null, '显式全部账号写 null 哨兵');
  // 工作区名单受限时，这条会话仍是全部账号；旧名单 uid-b 不残留。
  const dataDir2 = temporaryDataDir(t, seedConfig());
  await callConnection(dataDir2, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b'] });
  lib.setAutoCopyTargets(dataDir2, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  await callConnection(dataDir2, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: null });
  const config = lib.readAutoCopyConfig(dataDir2);
  assert.equal(config.targets.sessions['lineage-a'], null, '显式全部账号写 null 哨兵');
  assert.equal(lib.resolveAutoCopyTargets(config, { lineageId: 'lineage-a', workspace: 'D:/work/proj' }), null);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-c', { lineageId: 'lineage-a', workspace: 'D:/work/proj' }), true);
});

test('连接工作区按归一后的路径写规则与名单', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const res = await callConnection(dataDir, { scope: 'workspace', uid: 'uid-a', key: 'D:\\work\\proj\\', enabled: true, uids: ['uid-b'] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.scope, 'workspace');
  assert.equal(res.body.enabled, true);
  const written = readRawAutoCopy(dataDir);
  assert.ok(written.workspaces['D:/work/proj'], '工作区规则按 canonicalWorkspace 归一');
  assert.deepEqual(written.targets.workspaces['D:/work/proj'], ['uid-b']);
  // 工作区断开把两处一起撤掉。
  const off = await callConnection(dataDir, { scope: 'workspace', uid: 'uid-a', key: 'D:/work/proj', enabled: false });
  assert.equal(off.statusCode, 200);
  const after = readRawAutoCopy(dataDir);
  assert.equal(after.workspaces['D:/work/proj'], undefined);
  assert.equal(after.targets.workspaces['D:/work/proj'], undefined);
});

test('共享池开启时拒绝连接，一个字段都不写', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const before = readRawAutoCopy(dataDir);
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b'] }, { pool: true });
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /共享会话池已开启/);
  assert.deepEqual(readRawAutoCopy(dataDir), before);
});

test('四种非法入参都回 400 且不写盘', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const before = readRawAutoCopy(dataDir);
  const cases = [
    [{ scope: 'other', uid: 'uid-a', key: 'sess-a' }, /无效的连接范围/],
    [{ scope: 'session', uid: 'uid-a', enabled: true }, /缺少连接对象/],
    [{ scope: 'session', key: 'sess-a', enabled: true }, /缺少源账号 uid/],
    [{ scope: 'session', uid: 'uid-a', key: 'sess-a', uids: 'uid-b' }, /目标账号名单无效/],
    [{ scope: 'workspace', uid: 'uid-a', key: '  ', enabled: true }, /缺少连接对象/],
  ];
  for (const [payload, pattern] of cases) {
    const res = await callConnection(dataDir, payload);
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    assert.match(res.body.error, pattern);
  }
  assert.deepEqual(readRawAutoCopy(dataDir), before);
});

test('没有同步规则的会话显式断开时建档并记录禁用', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-unknown', enabled: false });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.lineageId, '显式断开必须生成可追踪的 lineage，不能回空 id 假成功');
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.sessionIndex['uid-a']['sess-unknown'], res.body.lineageId);
  assert.equal(written.sessions[res.body.lineageId].userDisabled, true);
  assert.equal(written.sessions[res.body.lineageId].enabled, false, '新建关闭规则只写 userDisabled，enabled 留非显式开启哨兵');
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').disabledSessionIds, ['sess-unknown']);
});

test('同步会话档下连接不改档位与全量开关', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig({ mode: 'off' }));
  await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-a', enabled: true, uids: ['uid-b'] });
  const written = readRawAutoCopy(dataDir);
  // 关档也能按行连接：连接只是规则与名单，模式由下拉决定。
  assert.equal(written.mode, 'off');
  assert.equal(written.allSessions, false);
});

// 任务组：一次请求把整组一次性任务逐条落地，中途失败必须把 meta.json 还原。
test('任务组整组连接：跨账号逐条写规则与名单，一次完成', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const rows = [
    { id: 'task-a', user_id: 'uid-a', is_playground: 1 },
    { id: 'task-b', user_id: 'uid-b', is_playground: 1 },
    { id: 'task-c', user_id: 'uid-a', is_playground: 1 },
  ];
  const res = await callConnection(dataDir, {
    scope: 'task', enabled: true, uids: ['uid-b'], ids: rows.map((row) => row.id),
  }, { rows });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.scope, 'task');
  assert.equal(res.body.total, 3, '三条任务都要落地');
  const written = readRawAutoCopy(dataDir);
  for (const row of rows) {
    const lineageId = written.sessionIndex[row.user_id][row.id];
    assert.ok(lineageId, row.id + ' 必须建立 lineage');
    assert.equal(written.sessions[lineageId].enabled, true);
    assert.deepEqual(written.targets.sessions[lineageId], ['uid-b'], row.id + ' 的名单要写在自己那条 lineage 上');
  }
});

test('任务组里混进非任务会话就整组拒绝，一条都不写', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const before = readRawAutoCopy(dataDir);
  const res = await callConnection(dataDir, {
    scope: 'task', enabled: true, uids: null, ids: ['task-a', 'sess-a'],
  }, { rows: [{ id: 'task-a', user_id: 'uid-a', is_playground: 1 }, { id: 'sess-a', user_id: 'uid-a', is_playground: 0 }] });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(readRawAutoCopy(dataDir), before, '拒绝时不得留下半截规则');
});

test('任务组中途归属校验失败就回滚到进入时的 meta.json', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const before = fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8');
  const rows = [
    { id: 'task-a', user_id: 'uid-a', is_playground: 1 },
    { id: 'task-b', user_id: 'uid-b', is_playground: 1 },
  ];
  const res = await callConnection(dataDir, {
    scope: 'task', enabled: true, uids: ['uid-b'], ids: rows.map((row) => row.id),
  }, { rows, rejectUid: 'uid-b' });
  assert.equal(res.statusCode, 400, '接口统一把这类拒绝回成 400');
  assert.equal(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8'), before, '失败必须还原字节，不能连了一半');
});

test('全量档下未建 lineage 的会话断开也落盘并进入禁用名单', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig({ allSessions: true }));
  const res = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-new', enabled: false });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.enabled, false);
  assert.ok(res.body.lineageId, '断开必须返回并写入新建的 lineage');
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.sessionIndex['uid-a']['sess-new'], res.body.lineageId);
  assert.equal(written.sessions[res.body.lineageId].userDisabled, true);
  assert.equal(written.sessions[res.body.lineageId].enabled, false, '新建关闭档只写 userDisabled，enabled 留哨兵');
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual(rules.disabledSessionIds, ['sess-new']);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-new', cwd: 'D:/x' }), false);
  const reopen = await callConnection(dataDir, { scope: 'session', uid: 'uid-a', key: 'sess-new', enabled: true, uids: null });
  assert.equal(reopen.statusCode, 200);
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').disabledSessionIds, []);
  assert.equal(lib.isAutoCopySessionSelected(lib.getAutoCopyRules(dataDir, 'uid-a'), { id: 'sess-new', cwd: 'D:/x' }), true);
});

test('任务组没有 id 或 id 非法都回 400', async (t) => {
  const dataDir = temporaryDataDir(t, seedConfig());
  const before = readRawAutoCopy(dataDir);
  assert.equal((await callConnection(dataDir, { scope: 'task', enabled: true, ids: [] })).statusCode, 400);
  assert.equal((await callConnection(dataDir, { scope: 'task', enabled: true, ids: ['bad id!'] })).statusCode, 400);
  assert.deepEqual(readRawAutoCopy(dataDir), before);
});
