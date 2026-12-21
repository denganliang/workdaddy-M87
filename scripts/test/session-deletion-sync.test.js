'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../lib.js');

// 会话在不同账号里是同一段历史的不同物理副本（lineage）。官方客户端删除只写
// sessions.deleted_at，不经过 WorkDaddy 的删除接口；如果这次删除没有登记成
// 「该账号已删除」，下一次切号的全量同步会把另一个账号里的副本复制回来，
// 于是删掉的对话复活、切回来再同步一次，甚至报同步冲突。
function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-deletion-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2,
      allSessions: true,
      sessions: {
        'lineage-shared': {
          enabled: true,
          createdAt: 1,
          members: [
            { uid: 'uid-a', id: 'sess-a' },
            { uid: 'uid-b', id: 'sess-b' },
          ],
        },
      },
      sessionIndex: {
        'uid-a': { 'sess-a': 'lineage-shared' },
        'uid-b': { 'sess-b': 'lineage-shared' },
      },
      workspaces: {},
      copies: {},
    },
  }, null, 2));
  return root;
}

function readLineage(dataDir, lineageId = 'lineage-shared') {
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8'));
  return meta.autoCopy.sessions[lineageId];
}

test('官方删除登记后，目标账号不会再被自动复制回来', (t) => {
  const dataDir = temporaryDataDir(t);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);

  const recorded = lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.equal(recorded, 1);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  // 另一个账号没有删除过，仍然可以接收/发送更新。
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), false);
  // 同源关系必须保留：排除只挡住「复制回该账号」，不拆散 lineage。
  assert.equal(readLineage(dataDir).members.length, 2);
});

test('重复登记是幂等的，不会重复写排除', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.deepEqual(readLineage(dataDir).excludedUids, ['uid-a']);
});

test('恢复会话会解除该账号的删除排除', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);

  const cleared = lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }]);
  assert.equal(cleared, 1);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
});

test('恢复只解除本账号，其他账号的排除保持原样', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ], { preserveMembers: true });
  assert.deepEqual(readLineage(dataDir).excludedUids.sort(), ['uid-a', 'uid-b']);

  lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-b', user_id: 'uid-b' }]);
  assert.deepEqual(readLineage(dataDir).excludedUids, ['uid-a']);
});

test('没有同源关系的会话不写任何排除记录', (t) => {
  const dataDir = temporaryDataDir(t);
  const cleared = lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'unrelated', user_id: 'uid-a' }]);
  assert.equal(cleared, 0);
  assert.equal(readLineage(dataDir).excludedUids, undefined);
});

test('删除是唯一的同步语义：面板删除按当前连接裁范围，官方删除在计划前级联', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  // 计划入口必须先级联：否则同一次切号就会把已删除会话复制回来。
  const wrapper = daemon.match(/async function buildAutoCopyPlan\([^)]*\) \{\n([\s\S]*?)\n\}/);
  assert.ok(wrapper, 'buildAutoCopyPlan 包装函数必须存在');
  assert.match(wrapper[1], /await reconcileOfficialSessionDeletions\(\);/);
  assert.match(wrapper[1], /buildAutoCopyPlanInner/);
  // 官方删除 → 真正删除同源副本（不是只登记排除）。
  const reconcile = daemon.match(/async function reconcileOfficialSessionDeletions\(\) \{[\s\S]*?\n\}/);
  assert.ok(reconcile, 'reconcileOfficialSessionDeletions 必须存在');
  assert.match(reconcile[0], /deleted_at IS NOT NULL/);
  assert.match(reconcile[0], /deleteSessionCopiesTransactional\(/);
  assert.match(reconcile[0], /preserveMembers: true/);
  assert.match(reconcile[0], /lineageWide: true/);
  // 计划循环里按 lineage 跳过已排除的目标账号，不能依赖 worker 兜底。
  assert.match(daemon, /targetExcludedLineages\.has\(String\(lineageId\)\)\) continue;/);
  // 删除接口只按「当前仍连接」算：selected 这类旧范围直接拒绝，lineage 仅作旧面板别名。
  const endpoint = daemon.match(/p === '\/api\/sessions\/delete'[\s\S]*?return json\(res, 200, \{\n          ok: true, deleted/);
  assert.ok(endpoint, '删除接口必须存在');
  assert.match(endpoint[0], /body\.scope !== 'connected' && body\.scope !== 'lineage'/, '只接受 connected，lineage 作兼容别名');
  assert.doesNotMatch(endpoint[0], /'selected'/);
  // 范围按「当前仍连接」算，断联副本保留；删除本身走事务（预检 + 隔离区 + 补偿）。
  assert.match(endpoint[0], /await resolveDeleteScope\(ids\)/);
  assert.match(endpoint[0], /sessionDataPreflight\(\)/);
  assert.match(endpoint[0], /await deleteSessionCopiesTransactional\(scope\.rows\)/);
  assert.match(endpoint[0], /keptDisconnected/);
  // 恢复按 lineage 解除排除，恢复出来的会话重新参与所有账号的同步。
  const restore = daemon.match(/p === '\/api\/sessions\/restore'[\s\S]*?clearAutoCopyDeletionExclusions\(DATA_DIR, before, \{ lineageWide: true \}\)/);
  assert.ok(restore, '恢复接口必须按 lineage 解除同步排除');
});

// 把 /api/sessions/purge-deleted 的处理器原样放进沙箱，配合真实 lib 的 lineage
// 展开与删除登记，验证账号校验、跨账号级联与 allAccounts 显式放行。
function purgeSandbox(dataDir, overrides = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf("if (req.method === 'POST' && p === '/api/sessions/purge-deleted') {");
  const end = source.indexOf("\n  }\n  // 恢复会话", start);
  assert.ok(start > 0 && end > start, 'purge-deleted 处理器必须可定位');
  const block = source.slice(start, end + 4);
  const db = { softDeleted: [], live: [] };
  const runs = [];
  const responses = [];
  const logs = [];
  const sandbox = {
    DATA_DIR: dataDir,
    db,
    runs,
    responses,
    logs,
    log: (line) => logs.push(line),
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,128}$/.test(String(id || '')),
    assertSessionAccountIdentity: (uid) => {
      if (String(uid || '') === 'uid-amb') {
        const error = new Error('无法可靠区分会话归属');
        error.code = 'WBS_AMBIGUOUS_SESSION_ACCOUNT';
        throw error;
      }
      return uid;
    },
    assertAccountSwitchIdle: async () => () => {},
    sqliteQuery: async (sql, params) => {
      const wanted = sql.includes('id IN (') ? new Set(params || []) : null;
      if (sql.includes('deleted_at IS NOT NULL')) {
        let list = db.softDeleted.slice();
        if (sql.includes('user_id = ?')) list = list.filter((row) => row.user_id === params[0]);
        if (wanted) list = list.filter((row) => wanted.has(row.id));
        return list;
      }
      if (sql.includes('id IN (')) {
        return db.softDeleted.concat(db.live).filter((row) => wanted.has(row.id));
      }
      if (/SELECT\s+id\s+FROM\s+sessions;/i.test(sql)) return db.softDeleted.concat(db.live);
      return [];
    },
    sqliteRun: async (sql, params) => {
      runs.push({ sql, params });
      if (sql.includes('DELETE FROM sessions')) {
        const wanted = new Set(params || []);
        db.softDeleted = db.softDeleted.filter((row) => !wanted.has(row.id));
        db.live = db.live.filter((row) => !wanted.has(row.id));
      }
    },
    codeBuddyFiles: null,
    deleteSessionFiles: () => 0,
    invalidateSessionSize: () => {},
    refreshWorkBuddySessionList: async () => {},
    SESSION_SEARCH: { initialize: async () => {}, removeSession: () => {} },
    currentAccount: () => ({ uid: 'uid-a' }),
    collectLineageMembersForDelete: lib.collectLineageMembersForDelete,
    removeAutoCopySessionMember: lib.removeAutoCopySessionMember,
    recordSessionDeletion: lib.recordSessionDeletion,
    pruneAutoCopyStaleEntries: lib.pruneAutoCopyStaleEntries,
    json: (res, code, obj) => { responses.push({ code, obj }); res.code = code; res.body = obj; },
  };
  Object.assign(sandbox, overrides);
  vm.createContext(sandbox);
  vm.runInContext(
    'this.handlePurge = function (req, res, p, readBody) {' + block + '\n};',
    sandbox
  );
  return sandbox;
}

function runPurge(sandbox, body) {
  const res = {};
  return sandbox.handlePurge(
    { method: 'POST' },
    res,
    '/api/sessions/purge-deleted',
    async () => body
  ).then(() => sandbox.responses[sandbox.responses.length - 1]);
}

test('清理已删除：账号未知时默认拒绝，必须显式 allAccounts', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];

  const refused = await runPurge(sandbox, {});
  assert.equal(refused.code, 409);
  assert.match(refused.obj.error, /账号未识别 请先登录或显式选择全部账号/);
  assert.equal(sandbox.runs.length, 0, '拒绝时不能删除任何行');

  const allowed = await runPurge(sandbox, { allAccounts: true });
  assert.equal(allowed.code, 200);
  assert.equal(allowed.obj.purged, 1);
});

test('清理已删除：只使用 lineage 排除，断联/活副本保留并独立', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];
  // 账号 B 的副本仍活着：不能硬删其它账号的活副本，只摘除同源关系使其独立。
  sandbox.db.live = [{ id: 'sess-b', user_id: 'uid-b' }];

  const result = await runPurge(sandbox, { uid: 'uid-a' });
  assert.equal(result.code, 200);
  assert.equal(result.obj.purged, 1);
  assert.equal(result.obj.cascaded, 0);
  assert.deepEqual(sandbox.db.live.map((row) => row.id), ['sess-b'], '其它账号的活副本必须保留');
  assert.equal(sandbox.db.softDeleted.length, 0);

  // 清理后切号不复活：两个账号都在排除名单里；活副本已从 lineage 摘除。
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), true);
  const lineage = readLineage(dataDir);
  // 硬删成功后真实 prune 会把已不存在的成员摘掉；空组靠排除名单保留，墓碑必须补上。
  assert.deepEqual(Array.from(lineage.members, (member) => member.id), [], '已硬删成员由真实 prune 收口');
  assert.deepEqual(Array.from(lineage.deletedMembers || [], (member) => member.id), ['sess-a'], '空组保留时 dropped 成员必须写入墓碑');
  assert.equal(Array.from(lineage.members, (member) => member.id).includes('sess-b'), false, '活副本必须独立');
});

test('purge 后墓碑仍在，恢复入口能按 lineage 解除排除', async (t) => {
  const dataDir = temporaryDataDir(t);
  // 模拟面板/历史清理后 sessionIndex 已丢失的场景：恢复只能靠 delete 时写下的墓碑找 lineage。
  const metaFile = path.join(dataDir, 'meta.json');
  const seed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  seed.autoCopy.sessionIndex = {};
  fs.writeFileSync(metaFile, JSON.stringify(seed, null, 2));
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];

  const result = await runPurge(sandbox, { uid: 'uid-a' });
  assert.equal(result.code, 200);
  assert.equal(result.obj.purged, 1);

  const lineage = readLineage(dataDir);
  assert.deepEqual(Array.from(lineage.members), [], '硬删后成员为空');
  assert.deepEqual(Array.from(lineage.excludedUids).sort(), ['uid-a', 'uid-b'], '全部同源账号仍被排除');
  assert.deepEqual(
    Array.from(lineage.deletedMembers || [], (member) => ({ uid: member.uid, id: member.id })),
    [{ uid: 'uid-a', id: 'sess-a' }],
    '清理保留空组时必须写入 dropped 成员的墓碑'
  );
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), true);

  const released = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  assert.equal(released.released, true, '没有 sessionIndex 时恢复入口仍能靠墓碑找回 lineage');
  assert.equal(released.lineageId, 'lineage-shared');
  assert.deepEqual(released.members, [{ uid: 'uid-a', id: 'sess-a' }]);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), false);
  const after = readLineage(dataDir);
  assert.equal(after.deletedMembers, undefined, '解除后墓碑清理');
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').sessionIds, ['sess-a']);
});

test('清理已删除：账号归属有歧义时返回 409 且不删除', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-amb' }];

  const result = await runPurge(sandbox, { allAccounts: true });
  assert.equal(result.code, 409);
  assert.match(result.obj.error, /无法可靠区分会话归属/);
  assert.equal(sandbox.runs.length, 0);
});

test('清理已删除：空 user_id 行计入 skipped，截断时给出 hasMore', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir, {
    collectLineageMembersForDelete: (dir, ids) => ids.map((id) => ({ uid: '', id })),
    recordSessionDeletion: () => 0,
  });
  sandbox.db.softDeleted = [
    { id: 'sess-empty', user_id: '' },
    { id: 'sess-blank', user_id: '   ' },
    { id: 'sess-ok', user_id: 'uid-a' },
  ];
  const result = await runPurge(sandbox, { allAccounts: true });
  assert.equal(result.code, 200);
  assert.equal(result.obj.skipped, 2, '空 user_id 不能静默丢弃，必须计入 skipped');
  assert.equal(result.obj.hasMore, false);
  assert.equal(result.obj.purged, 1);
  assert.match(sandbox.logs.join('\n'), /skipped=2 hasMore=false/);

  // 超过 5000 行时只处理 5000 行，并明确告知还有剩余。
  const many = purgeSandbox(temporaryDataDir(t), {
    collectLineageMembersForDelete: (dir, ids) => ids.map((id) => ({ uid: '', id })),
    recordSessionDeletion: () => 0,
  });
  many.db.softDeleted = Array.from({ length: 5001 }, (_, index) => ({ id: 'sess-' + index, user_id: 'uid-a' }));
  const truncated = await runPurge(many, { uid: 'uid-a' });
  assert.equal(truncated.code, 200);
  assert.equal(truncated.obj.hasMore, true, 'LIMIT 截断必须让调用方知道还有剩余');
  assert.equal(truncated.obj.skipped, 0);
  assert.equal(truncated.obj.purged, 5000);
  assert.match(many.logs.join('\n'), /hasMore=true/);
});

test('清理已删除：预览只列出已软删副本与同源软删成员，活副本保留不写入', async (t) => {
  const dataDir = temporaryDataDir(t);
  let recorded = 0;
  const sandbox = purgeSandbox(dataDir);
  const originalRecord = sandbox.recordSessionDeletion;
  sandbox.recordSessionDeletion = function () { recorded += 1; return originalRecord.apply(this, arguments); };
  sandbox.db.softDeleted = [
    { id: 'sess-a', user_id: 'uid-a', title: '', custom_title: '旧会话', updated_at: 1700000000000, deleted_at: 1700000001000 },
    { id: 'sess-c', user_id: 'uid-a', title: '标题', custom_title: '', updated_at: 1700000002000, deleted_at: 1700000003000 },
  ];
  sandbox.db.live = [{ id: 'sess-b', user_id: 'uid-b', title: '副本', custom_title: '', updated_at: 1700000004000, deleted_at: null }];

  // 预览也必须遵守「账号未知不能默认全部账号」。
  const refused = await runPurge(sandbox, { preview: true });
  assert.equal(refused.code, 409, '预览同样不能绕过账号校验');

  const result = await runPurge(sandbox, { uid: 'uid-a', preview: true });
  assert.equal(result.code, 200);
  assert.equal(result.obj.preview, true);
  assert.equal(result.obj.total, 2);
  assert.equal(result.obj.purged, 2);
  assert.equal(result.obj.cascaded, 0);
  assert.equal(result.obj.hasMore, false);
  assert.equal(result.obj.filesRemoved, 0);
  assert.equal(result.obj.listTruncated, false);
  assert.equal(result.obj.items.length, 2);
  const byId = Object.fromEntries(result.obj.items.map((item) => [item.id, item]));
  assert.equal(byId['sess-a'].cascade, false, '本账号自己的已删除会话不是级联副本');
  assert.equal(byId['sess-a'].customTitle, '旧会话');
  assert.equal(byId['sess-a'].deletedAt, 1700000001000);
  assert.equal(byId['sess-b'], undefined, '其它账号的活副本不在永久清理范围内');
  assert.ok(byId['sess-c']);
  assert.equal(sandbox.runs.length, 0, '预览不能删除任何行');
  assert.equal(recorded, 0, '预览不能写删除排除');
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
  assert.equal(readLineage(dataDir).excludedUids, undefined, '预览后同步元数据保持原样');
});

test('清理已删除：预览超过 100 条时截断并给出总数', async (t) => {
  const dataDir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dataDir, {
    collectLineageMembersForDelete: (dir, ids) => ids.map((id) => ({ uid: 'uid-a', id })),
    recordSessionDeletion: () => { throw new Error('预览不能登记删除'); },
  });
  sandbox.db.softDeleted = Array.from({ length: 101 }, (_, index) => ({
    id: 'sess-' + String(index).padStart(3, '0'), user_id: 'uid-a', title: '会话' + index, custom_title: '', updated_at: 1, deleted_at: 2,
  }));
  const result = await runPurge(sandbox, { uid: 'uid-a', preview: true });
  assert.equal(result.code, 200);
  assert.equal(result.obj.total, 101);
  assert.equal(result.obj.items.length, 100, '清单最多列出 100 条');
  assert.equal(result.obj.listTruncated, true);
  assert.equal(sandbox.runs.length, 0);

  // 全部缺少账号归属时预览返回空清单，并说明会被跳过。
  const empty = purgeSandbox(temporaryDataDir(t));
  empty.db.softDeleted = [{ id: 'sess-x', user_id: '' }];
  const skipped = await runPurge(empty, { allAccounts: true, preview: true });
  assert.equal(skipped.code, 200);
  assert.equal(skipped.obj.total, 0);
  assert.equal(skipped.obj.items.length, 0);
  assert.equal(skipped.obj.skipped, 1);
  assert.equal(empty.runs.length, 0);
});

test('显式清理选项会把 lineage 全部成员写进排除，其它调用方语义不变', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], {
    preserveMembers: true,
    excludeLineageMembers: true,
  });
  assert.deepEqual(readLineage(dataDir).excludedUids.sort(), ['uid-a', 'uid-b']);

  const otherDir = temporaryDataDir(t);
  lib.recordSessionDeletion(otherDir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.deepEqual(readLineage(otherDir).excludedUids, ['uid-a'], '普通删除仍只排除本行账号');
});

test('恢复可以按 lineage 一次解除全部账号的排除', (t) => {
  const dataDir = temporaryDataDir(t);
  lib.recordSessionDeletion(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ], { preserveMembers: true });
  assert.deepEqual(readLineage(dataDir).excludedUids.sort(), ['uid-a', 'uid-b']);
  const cleared = lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-b', user_id: 'uid-b' }], { lineageWide: true });
  assert.equal(cleared, 1);
  assert.deepEqual(readLineage(dataDir).excludedUids, []);
});

// 面板删除（deleteSessionCopies）会真正删掉会话行，所以登记排除之后还要把成员表与
// sessionIndex 一起摘掉。审查 F1：只要索引被清空，恢复就再也找不到这条 lineage，
// 排除永远解不掉，后续同步也不会再生成副本——恢复变成假成功。删除必须留下墓碑，
// 恢复才能据它按 lineage 解除排除。这里按 daemon 的真实调用顺序复现整条链路。
function panelDelete(dataDir, rows) {
  lib.recordSessionDeletion(dataDir, rows, { preserveMembers: true });
  lib.recordSessionDeletion(dataDir, rows);
}

test('面板删除后恢复仍能按 lineage 解除排除，并重新参与同步', (t) => {
  const dataDir = temporaryDataDir(t);
  panelDelete(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ]);

  // 删除完成：索引与成员都摘掉了，排除仍然有效（挡住下一次全量同步）。
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-a', 'sess-a').lineageId, null);
  assert.deepEqual(readLineage(dataDir).members, []);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), true);
  // 旧的恢复通道在索引清空后确实找不到 lineage：这就是被锁死的根因。
  assert.equal(
    lib.clearAutoCopyDeletionExclusions(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }], { lineageWide: true }),
    0
  );

  const released = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  assert.equal(released.released, true);
  assert.equal(released.lineageId, 'lineage-shared');
  assert.deepEqual(released.members, [{ uid: 'uid-a', id: 'sess-a' }]);
  // 排除解除 + 会话重新挂回 lineage，下一次同步才能为其它账号重新生成副本。
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-b'), false);
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-a', 'sess-a').lineageId, 'lineage-shared');
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').sessionIds, ['sess-a']);
  assert.equal(readLineage(dataDir).enabled, true);
  assert.equal(readLineage(dataDir).deletedMembers, undefined, '解除后墓碑必须清理');
  // 同源展开重新可见：恢复后被删除范围不再丢失。
  assert.deepEqual(
    lib.collectLineageMembersForDelete(dataDir, ['sess-a']).map((member) => member.id),
    ['sess-a']
  );
});

test('恢复解除是幂等的：重复调用不再改写元数据', (t) => {
  const dataDir = temporaryDataDir(t);
  panelDelete(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ]);
  const first = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  const metaFile = path.join(dataDir, 'meta.json');
  const before = fs.readFileSync(metaFile, 'utf8');
  const second = lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-a');
  assert.deepEqual(second, first, '重复调用结果必须稳定');
  assert.equal(fs.readFileSync(metaFile, 'utf8'), before, '已解除时不应再次写盘');
});

test('恢复任一账号的副本都会解除整条 lineage 的排除', (t) => {
  const dataDir = temporaryDataDir(t);
  panelDelete(dataDir, [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ]);
  const released = lib.releaseSessionDeletionLineage(dataDir, 'uid-b', 'sess-b');
  assert.equal(released.released, true);
  assert.deepEqual(released.members, [{ uid: 'uid-b', id: 'sess-b' }]);
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-b', 'sess-b').lineageId, 'lineage-shared');
});

test('没有对应 lineage 或账号不匹配时不释放任何东西', (t) => {
  const dataDir = temporaryDataDir(t);
  assert.deepEqual(lib.releaseSessionDeletionLineage(dataDir, 'uid-a', 'sess-missing'), {
    released: false, lineageId: null, members: [],
  });

  panelDelete(dataDir, [{ id: 'sess-a', user_id: 'uid-a' }]);
  // 归属必须由 uid + id 证明，不能凭 id 猜测（缺 lineage 映射时尤其如此）。
  assert.deepEqual(lib.releaseSessionDeletionLineage(dataDir, 'uid-z', 'sess-a'), {
    released: false, lineageId: null, members: [],
  });
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-a'), true, '不匹配时排除必须原样保留');
  assert.deepEqual(lib.releaseSessionDeletionLineage(dataDir, '', ''), {
    released: false, lineageId: null, members: [],
  });
});

// 把 daemon 里的核对函数原样放进沙箱跑一遍：只替换 SQLite、元数据读写与删除核心，
// 校验「哪些账号的副本会被真正删掉、哪些会被当成恢复而解除排除」的真实判断。
function reconcileSandbox() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('async function reconcileOfficialSessionDeletions() {');
  const end = source.indexOf('\n// Thin wrapper', start);
  assert.ok(start !== -1 && end !== -1, 'reconcileOfficialSessionDeletions 必须可从源码中定位');
  const sandbox = {
    DATA_DIR: 'sandbox-data',
    log: () => {},
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    sharedSessionPoolEnabled: () => false,
    deletedIds: [],
    recorded: [],
    cleared: [],
    ran: [],
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.reconcile = reconcileOfficialSessionDeletions;', sandbox);
  return sandbox;
}

test('官方删除会把其他账号的活副本一起删掉，并给每个账号登记排除', async () => {
  const sandbox = reconcileSandbox();
  const lineage = {
    enabled: true,
    members: [
      { uid: 'uid-a', id: 'sess-a' },
      { uid: 'uid-b', id: 'sess-b' },
      { uid: 'uid-c', id: 'sess-c' },
    ],
    excludedUids: [],
  };
  const config = {
    allSessions: true,
    sessions: { 'lineage-shared': lineage },
    sessionIndex: {
      'uid-a': { 'sess-a': 'lineage-shared' },
      'uid-b': { 'sess-b': 'lineage-shared' },
      'uid-c': { 'sess-c': 'lineage-shared' },
    },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  // uid-c 的副本在官方客户端也被软删过：只删「仍然活着」的两份，软删行留给官方回收。
  sandbox.sqliteQuery = async (sql, params) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [{ id: 'sess-a', user_id: 'uid-a' }];
    if (sql.includes('deleted_at IS NULL')) {
      return (params || []).filter((id) => id === 'sess-b' || id === 'sess-c')
        .map((id) => ({ id, user_id: id === 'sess-b' ? 'uid-b' : 'uid-c' }))
        .filter((row) => row.id !== 'sess-c');
    }
    return [];
  };
  sandbox.deleteSessionCopiesTransactional = async (rows) => {
    const ids = rows.map((row) => String(row.id || ''));
    sandbox.deletedIds.push(...ids);
    sandbox.deletedRows = rows;
    return { deleted: ids.length, filesRemoved: 0, rulesRemoved: 0 };
  };
  sandbox.recordSessionDeletion = (dataDir, rows) => {
    sandbox.recorded.push(...rows);
    for (const row of rows) lineage.excludedUids = Array.from(new Set([...lineage.excludedUids, row.user_id]));
    return rows.length;
  };
  sandbox.clearAutoCopyDeletionExclusions = () => { throw new Error('没有恢复，不应解除'); };

  const result = await sandbox.reconcile();
  assert.deepEqual(sandbox.deletedIds, ['sess-b']);
  assert.equal(result.deleted, 1);
  // 触发删除的账号和另一个账号都要登记排除，否则会被重新复制回来。
  assert.deepEqual(lineage.excludedUids.sort(), ['uid-a', 'uid-b', 'uid-c']);
  assert.equal(result.cleared, 0);
});

test('H1 connected 删除：全 lineage 写排除，仅删连接副本，断联副本摘除并独立', (t) => {
  const dataDir = temporaryDataDir(t);
  const metaFile = path.join(dataDir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  meta.autoCopy.sessions['lineage-shared'].members.push({ uid: 'uid-c', id: 'sess-c' });
  meta.autoCopy.sessionIndex['uid-c'] = { 'sess-c': 'lineage-shared' };
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  const connected = [
    { id: 'sess-a', user_id: 'uid-a' },
    { id: 'sess-b', user_id: 'uid-b' },
  ];
  // daemon 删除事务的调用顺序：全成员排除 → 断联副本摘除 → 删除连接成员。
  lib.recordSessionDeletion(dataDir, connected, { preserveMembers: true, excludeLineageMembers: true });
  const removedMember = lib.removeAutoCopySessionMember(dataDir, 'lineage-shared', 'uid-c', 'sess-c');
  assert.equal(removedMember, true, '断联副本要从 lineage 摘除');
  lib.recordSessionDeletion(dataDir, connected);

  const lineage = readLineage(dataDir);
  assert.deepEqual(Array.from(lineage.excludedUids).sort(), ['uid-a', 'uid-b', 'uid-c'], '全 lineage 账号都必须写排除，防止断联副本后续被同步复活');
  assert.deepEqual(Array.from(lineage.members, (member) => member.id), [], '连接副本已删除，断联副本已独立');
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-c', 'sess-c').lineageId, null, '断联副本不再挂在 lineage 下');
  assert.equal(lib.isAutoCopyTargetExcluded(dataDir, 'lineage-shared', 'uid-c'), true, '断联账号仍在排除名单里');
});

test('H6 恢复时清除软删标记失败：不得解除排除，避免下次核对再次级联删除', async () => {
  const sandbox = reconcileSandbox();
  const logs = [];
  sandbox.log = (line) => logs.push(String(line));
  const config = {
    allSessions: true,
    sessions: {
      'lineage-shared': {
        enabled: true,
        members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
        excludedUids: ['uid-a', 'uid-b'],
      },
    },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  sandbox.sqliteQuery = async (sql) => {
    if (sql.includes('deleted_at IS NOT NULL') && !sql.includes('id IN (')) return [];
    if (sql.includes('deleted_at IS NULL')) return [{ id: 'sess-a', user_id: 'uid-a' }];
    return [];
  };
  sandbox.sqliteRun = async () => { throw new Error('database is locked'); };
  sandbox.deleteSessionCopiesTransactional = async () => { throw new Error('没有新的删除，不应级联'); };
  sandbox.recordSessionDeletion = () => { throw new Error('没有新的删除，不应登记'); };
  sandbox.clearAutoCopyDeletionExclusions = () => { throw new Error('UPDATE 失败时不能解除排除'); };

  const result = await sandbox.reconcile();
  assert.equal(result.cleared, 0, 'UPDATE 失败时不能报告已解除排除');
  assert.equal(logs.some((line) => /已中止解除排除/.test(line)), true, '必须记录跳过解除排除的原因');
});

test('某个账号恢复了会话，按 lineage 解除全部排除', async () => {
  const sandbox = reconcileSandbox();
  const lineage = {
    enabled: true,
    members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
    excludedUids: ['uid-a', 'uid-b'],
  };
  const config = {
    allSessions: true,
    sessions: { 'lineage-shared': lineage },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  sandbox.sqliteQuery = async (sql) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [];
    return [{ id: 'sess-a', user_id: 'uid-a' }];
  };
  sandbox.deleteSessionCopiesTransactional = async () => { throw new Error('没有新的删除，不应级联'); };
  sandbox.recordSessionDeletion = () => { throw new Error('没有新的删除，不应登记'); };
  sandbox.clearAutoCopyDeletionExclusions = (dataDir, rows, options) => {
    sandbox.cleared.push({ rows, options });
    return rows.length;
  };

  const result = await sandbox.reconcile();
  assert.equal(result.cleared, 1);
  // 沙箱是另一个 realm，数组要转换后才能深比较。
  assert.deepEqual(Array.from(sandbox.cleared[0].rows, (row) => row.id), ['sess-a']);
  assert.equal(sandbox.cleared[0].options.lineageWide, true);
});

test('已登记排除的副本重新出现视为手动恢复：不再次级联删除，并解除删除标记', async () => {
  const sandbox = reconcileSandbox();
  const config = {
    allSessions: true,
    sessions: {
      'lineage-shared': {
        enabled: true,
        members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
        excludedUids: ['uid-a', 'uid-b'],
      },
    },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } },
    workspaces: {},
    copies: {},
  };
  sandbox.readAutoCopyConfig = () => config;
  sandbox.sqliteQuery = async (sql) => {
    if (sql.includes('deleted_at IS NOT NULL')) return [{ id: 'sess-a', user_id: 'uid-a' }];
    // uid-b 的副本被用户手动恢复：仍是活行，且账号在排除名单里。
    return [{ id: 'sess-b', user_id: 'uid-b' }];
  };
  sandbox.sqliteRun = async (sql, params) => { sandbox.ran.push({ sql, params }); };
  sandbox.deleteSessionCopiesTransactional = async () => { throw new Error('已恢复的副本不能再被硬删'); };
  sandbox.recordSessionDeletion = () => { throw new Error('已登记过，不应重复写盘'); };
  sandbox.clearAutoCopyDeletionExclusions = (dataDir, rows, options) => {
    sandbox.cleared.push({ rows, options });
    return rows.length;
  };

  const result = await sandbox.reconcile();
  assert.equal(result.deleted, 0, '手动恢复的副本不能被下一次核对再次删除');
  assert.equal(result.cleared, 1);
  assert.deepEqual(Array.from(sandbox.cleared[0].rows, (row) => row.id), ['sess-b']);
  assert.equal(sandbox.cleared[0].options.lineageWide, true);
  // 触发账号的软删行也要同步恢复，否则下一次核对仍会按官方删除级联。
  assert.match(sandbox.ran[0].sql, /UPDATE sessions SET deleted_at = NULL/);
  assert.deepEqual(Array.from(sandbox.ran[0].params.slice(1)).sort(), ['sess-a', 'sess-b']);
});

// 面板侧：删除只作用于「当前仍连接」的副本。断联的账号副本保留并独立，
// 弹窗按当前连接预览，两级确认不变。
test('面板删除只删当前仍连接的副本，断联副本保留且必须两级确认', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(inject, /wbs-sess-delete-all/, '不应再保留「删除所有账号同步副本」按钮');
  assert.doesNotMatch(inject, /删除所有账号同步副本/, '不应再保留该按钮的文案/i18n');
  assert.doesNotMatch(inject, /openDeleteModal\(ids, true\)/, '删除入口不应再区分「所有账号」开关');
  const modal = inject.match(/function openDeleteModal\(ids\) \{[\s\S]*?function selectedSessIds\(\)/);
  assert.ok(modal, '删除弹窗实现必须可定位');
  const source = modal[0];
  // 预览与提交都按当前连接范围，不再按 lineage 级联。
  assert.equal((source.match(/scope: 'connected'/g) || []).length, 2, '预览与提交都要按当前连接');
  assert.doesNotMatch(source, /scope: 'lineage'/, '不能退回 lineage 全删');
  // 第一级：核对范围并写明账号数与大小。
  assert.match(source, /涉及 ' \+ previewAccounts \+ ' 个账号/, '第一级必须显示受影响账号数');
  assert.match(source, /共 ' \+ sessionCopySizeText\(previewBytes\)/, '第一级必须显示要删掉的体积');
  assert.match(source, /另有 ' \+ previewKept \+ ' 份已断联的账号副本会保留/, '第一级要说明断联副本会留下');
  assert.match(source, /okBtn\.textContent = tr\('继续确认'\)/);
  // 第二级：单独的后果说明 + 红色危险按钮 + 冷却，不能连点跳过。
  assert.match(source, /function showFinalWarning\(\)/, '必须有独立的第二级提示');
  assert.match(source, /if \(!confirmed\) \{ showFinalWarning\(\); return; \}/, '第一次点击只能进第二级');
  assert.match(source, /删除后无法恢复/);
  assert.match(source, /当前仍连接账号里的同源会话 消息文件和本地缓存会一起删除/);
  assert.match(source, /已断联账号的副本会保留并独立/);
  assert.match(source, /okBtn\.classList\.add\('wbs-modal-danger'\)/, '第二级必须换成红色危险按钮');
  assert.match(source, /armTimer = setTimeout\(function \(\) \{[\s\S]*?\}, 700\);/, '第二级按钮要有冷却，避免连点跳过');
  // 行尾与组头都能发起删除，提示写明断联副本保留。
  assert.match(inject, /title="删除该会话及当前连接账号的同源副本 已断联的副本保留"/);
  assert.match(inject, /title="删除该工作区下全部会话 已断联的账号副本保留"/);
});

test('删除确认的每条文案都有英文翻译，两级提示都走 t()', () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const table = inject.slice(inject.indexOf('var WBS_I18N_EN = {'), inject.indexOf('\n  };', inject.indexOf('var WBS_I18N_EN = {')));
  const keys = [
    '删除 {n} 个会话',
    '将删除 {n} 个会话 涉及 {m} 个账号 共 {size}',
    '另有 {n} 份已断联的账号副本会保留',
    '已断联账号的副本会保留并独立 不再随源会话更新',
    '包含所选会话和当前仍连接账号的副本 删除无法撤销',
    '再次确认永久删除',
    '删除后无法恢复',
    '当前仍连接账号里的同源会话 消息文件和本地缓存会一起删除 之后的同步也不会重新生成',
    '如果还要保留其中任一会话 请点取消',
    '继续确认',
    '永久删除',
    '删除中',
  ];
  for (const key of keys) {
    assert.ok(table.includes("'" + key + "'"), '缺少 i18n 文案: ' + key);
  }
  const modal = inject.match(/function openDeleteModal\(ids\) \{[\s\S]*?function selectedSessIds\(\)/)[0];
  // 两级提示的正文都要经过 t()，否则英文包（WorkDaddy AI / CodeDaddy）会退回中文。
  assert.match(modal, /tr\('将删除 ' \+ previewTotal \+ ' 个会话 涉及 ' \+ previewAccounts \+ ' 个账号 共 ' \+ sessionCopySizeText\(previewBytes\) \+ ''\)/);
  assert.match(modal, /tr\('删除后无法恢复'\)/);
  assert.match(modal, /tr\('当前仍连接账号里的同源会话 消息文件和本地缓存会一起删除 之后的同步也不会重新生成'\)/);
  assert.match(modal, /tr\('如果还要保留其中任一会话 请点取消'\)/);
});
// 静态断言抓不到作用域错误 openDeleteModal 曾误用 IDE 模式里的 t()，实际点击时
// 直接 ReferenceError，表现就是「点删除毫无反应」。这里把函数原样放进沙箱，用
// 假 DOM 驱动两次点击，确认两级提示、冷却、提交都真的跑得通。
test('删除弹窗在真实作用域里可以打开、进入第二级并提交', async () => {
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const block = inject.slice(
    inject.indexOf('    function openDeleteModal(ids) {'),
    inject.indexOf('    function selectedSessIds() {')
  );
  assert.ok(block, 'openDeleteModal 实现必须可定位');
  // 会话面板作用域没有 t()，误用会点不动；toast 误写成 toastr 同样是运行时错误。
  assert.doesNotMatch(block, /(?<![A-Za-z0-9_$.])t\('/, '不能直接调用 t()');
  assert.doesNotMatch(block, /toastr\(/, 'toast 不能被误改名');
  assert.match(block, /function tr\(value\) \{ return wbsTranslateString\(value, WBS_LANGUAGE\); \}/);

  function fakeEl() {
    const classes = new Set();
    return {
      textContent: '', innerHTML: '', disabled: false, onclick: null,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      setAttribute() {}, removeAttribute() {}, focus() {},
    };
  }
  const els = { title: fakeEl(), body: fakeEl(), ok: fakeEl(), cancel: fakeEl() };
  const calls = [];
  const sandbox = {
    sessionsPane: {
      querySelector: (sel) => ({
        '#wbs-sess-modal-title': els.title,
        '#wbs-sess-modal-body': els.body,
        '#wbs-sess-modal-ok': els.ok,
        '#wbs-sess-modal-cancel': els.cancel,
      }[sel] || fakeEl()),
    },
    api: (apiPath, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ apiPath, body });
      return Promise.resolve(body.preview
        ? { total: 3, accounts: 2, bytes: 2048, keptDisconnected: 1, cascaded: 2, previewToken: 'tok' }
        : { deleted: 3, cascaded: 2 });
    },
    toast: (message) => calls.push({ toast: message }),
    root: {},
    showSessModal: (show) => calls.push({ modal: show }),
    loadSessions: () => calls.push({ reload: true }),
    wbsTranslateString: (value) => value,
    sessionCopySizeText: (bytes) => (Number(bytes) || 0) + ' B',
    WBS_LANGUAGE: 'zh',
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.openDeleteModal = openDeleteModal;', sandbox);

  sandbox.openDeleteModal(['sess-1']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(els.body.textContent, /涉及 2 个账号/, '第一级必须显示账号数');
  assert.equal(els.ok.textContent, '继续确认');
  assert.equal(els.ok.disabled, false);

  // 第一次点击只进入第二级，不能直接删除。
  els.ok.onclick();
  assert.equal(els.title.textContent, '再次确认永久删除');
  assert.match(els.body.innerHTML, /删除后无法恢复/);
  assert.match(els.body.innerHTML, /当前仍连接账号里的同源会话 消息文件和本地缓存会一起删除/);
  assert.match(els.body.innerHTML, /已断联账号的副本会保留并独立/);
  assert.match(els.body.innerHTML, /请点取消/);
  assert.equal(els.ok.classList.contains('wbs-modal-danger'), true, '第二级必须是红色危险按钮');
  assert.equal(els.ok.disabled, true, '进入第二级后要先禁用，防连点');
  assert.equal(calls.filter((call) => call.apiPath === '/api/sessions/delete').length, 1, '第一级只做预览');

  // 冷却结束后才能真的删。
  await new Promise((resolve) => setTimeout(resolve, 760));
  assert.equal(els.ok.disabled, false);
  els.ok.textContent = '';
  els.ok.onclick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const deletes = calls.filter((call) => call.apiPath === '/api/sessions/delete' && !call.body.preview);
  assert.equal(deletes.length, 1, '第二次点击必须提交删除');
  assert.equal(deletes[0].body.previewToken, 'tok');
  assert.equal(calls.some((call) => /^已删除 3 个会话/.test(call.toast || '')), true, '成功后要有提示');
  assert.equal(calls.some((call) => call.modal === false), true, '成功后要关闭弹窗');
  assert.equal(calls.some((call) => call.reload), true, '成功后要刷新列表');
});

// 旧实现：每条已删会话都遍历全部 sessionIndex / lineage 成员 / copies。
// 这里作为语义基准，校验单次反向索引在大量元数据下的命中顺序、去重与最终效果一致。
function legacyLineageIdsForSession(config, uid, id) {
  const lineages = config.sessions || {};
  const key = String(uid || '').trim();
  const physical = String(id || '').trim();
  if (!physical) return [];
  const found = new Set();
  const direct = key && config.sessionIndex && config.sessionIndex[key] && config.sessionIndex[key][physical];
  if (direct && lineages[direct]) found.add(String(direct));
  for (const index of Object.values(config.sessionIndex || {})) {
    const lineageId = index && index[physical];
    if (lineageId && lineages[lineageId]) found.add(String(lineageId));
  }
  for (const [lineageId, lineage] of Object.entries(lineages)) {
    if (!lineage || !Array.isArray(lineage.members)) continue;
    if (lineage.members.some((member) => String(member && member.id || '').trim() === physical)) {
      found.add(String(lineageId));
    }
  }
  for (const [mapKey, mapping] of Object.entries(config.copies || {})) {
    if (!mapping || String(mapping.targetId || '').trim() !== physical) continue;
    try {
      const parts = JSON.parse(mapKey);
      const lineageId = Array.isArray(parts) ? String(parts[0] || '') : '';
      if (lineages[lineageId]) found.add(lineageId);
    } catch (_) {}
  }
  return Array.from(found);
}

function legacyLineageMembers(lineage) {
  return (Array.isArray(lineage && lineage.members) ? lineage.members : [])
    .map((member) => ({ id: String(member && member.id || '').trim(), user_id: String(member && member.uid || '').trim() }))
    .filter((member) => member.id && member.user_id);
}

test('官方删除核对：大量删除行×同步元数据改单次反向索引，命中与旧逐条遍历结果一致', async () => {
  const config = {
    allSessions: true,
    sessions: {},
    sessionIndex: { 'uid-a': {}, 'uid-b': {}, 'uid-legacy': {} },
    workspaces: {},
    copies: {},
  };
  const deleted = [];
  const live = [];
  const addLineage = (lineageId, members, options = {}) => {
    config.sessions[lineageId] = {
      enabled: true,
      members,
      excludedUids: options.excludedUids || [],
    };
  };
  const addIndex = (uid, id, lineageId) => {
    if (!config.sessionIndex[uid]) config.sessionIndex[uid] = {};
    config.sessionIndex[uid][id] = lineageId;
  };

  // 30 组直接 sessionIndex 命中。
  for (let i = 0; i < 30; i += 1) {
    const lineageId = 'L' + i;
    const a = 'l' + i + '-a';
    const b = 'l' + i + '-b';
    addLineage(lineageId, [{ uid: 'uid-a', id: a }, { uid: 'uid-b', id: b }]);
    addIndex('uid-a', a, lineageId);
    addIndex('uid-b', b, lineageId);
    deleted.push({ id: a, user_id: 'uid-a', deleted_at: 1000 - i });
    live.push({ id: b, user_id: 'uid-b', deleted_at: null });
  }
  // 10 组仅其他账号 sessionIndex 登记，需要反向索引命中。
  for (let i = 0; i < 10; i += 1) {
    const lineageId = 'IX' + i;
    const a = 'ix' + i + '-a';
    const b = 'ix' + i + '-b';
    addLineage(lineageId, [{ uid: 'uid-a', id: a }, { uid: 'uid-b', id: b }]);
    addIndex('uid-legacy', a, lineageId);
    deleted.push({ id: a, user_id: 'uid-a', deleted_at: 900 - i });
    live.push({ id: b, user_id: 'uid-b', deleted_at: null });
  }
  // 10 组仅成员表命中。
  for (let i = 0; i < 10; i += 1) {
    const lineageId = 'M' + i;
    const a = 'm' + i + '-a';
    const b = 'm' + i + '-b';
    addLineage(lineageId, [{ uid: 'uid-a', id: a }, { uid: 'uid-b', id: b }]);
    deleted.push({ id: a, user_id: 'uid-a', deleted_at: 800 - i });
    live.push({ id: b, user_id: 'uid-b', deleted_at: null });
  }
  // 10 组仅历史 copies 命中（已删物理会话不在成员表里）。
  for (let i = 0; i < 10; i += 1) {
    const lineageId = 'C' + i;
    const a = 'c' + i + '-a';
    const keep = 'c' + i + '-keep';
    addLineage(lineageId, [{ uid: 'uid-b', id: keep }]);
    config.copies[JSON.stringify([lineageId, 'uid-b'])] = { targetId: a };
    deleted.push({ id: a, user_id: 'uid-x', deleted_at: 700 - i });
    live.push({ id: keep, user_id: 'uid-b', deleted_at: null });
  }
  // 同一个物理会话同时命中直接 sessionIndex、成员表与历史 copies，验证合并与去重。
  addLineage('COMBO-MEMBER', [{ uid: 'uid-b', id: 'combo' }]);
  addLineage('COMBO-INDEX', [{ uid: 'uid-a', id: 'combo' }]);
  addLineage('COMBO-COPIES', [{ uid: 'uid-b', id: 'combo-copy-keep' }]);
  addIndex('uid-a', 'combo', 'COMBO-INDEX');
  addIndex('uid-b', 'combo', 'COMBO-INDEX');
  config.copies[JSON.stringify(['COMBO-COPIES', 'uid-b'])] = { targetId: ' combo ' };
  config.copies[JSON.stringify(['COMBO-COPIES', 'uid-c'])] = { targetId: 'combo' };
  deleted.push({ id: 'combo', user_id: 'uid-a', deleted_at: 600 });
  live.push({ id: 'combo-copy-keep', user_id: 'uid-b', deleted_at: null });
  // 成员表 id 两端带空白，按 trim 后命中。
  addLineage('TRIM', [{ uid: 'uid-w', id: ' trim-member ' }]);
  deleted.push({ id: 'trim-member', user_id: 'uid-w', deleted_at: 550 });
  // 已登记排除的行：仍清理残留活副本，但不重复登记级联排除。
  addLineage('EXCLUDED', [{ uid: 'uid-a', id: 'ex-a' }, { uid: 'uid-b', id: 'ex-b' }], { excludedUids: ['uid-a'] });
  addIndex('uid-a', 'ex-a', 'EXCLUDED');
  addIndex('uid-b', 'ex-b', 'EXCLUDED');
  deleted.push({ id: 'ex-a', user_id: 'uid-a', deleted_at: 540 });
  live.push({ id: 'ex-b', user_id: 'uid-b', deleted_at: null });
  // 已排除账号重新出现活副本：不级联删除，走恢复解排除。
  addLineage('RESTORE', [{ uid: 'uid-a', id: 'r-a' }, { uid: 'uid-b', id: 'r-b' }], { excludedUids: ['uid-a', 'uid-b'] });
  addIndex('uid-a', 'r-a', 'RESTORE');
  addIndex('uid-b', 'r-b', 'RESTORE');
  deleted.push({ id: 'r-a', user_id: 'uid-a', deleted_at: 520 });
  live.push({ id: 'r-b', user_id: 'uid-b', deleted_at: null });
  // 指向不存在 lineage 的索引、损坏与缺失 lineage 的 copies 不应命中任何 lineage。
  addIndex('uid-a', 'bad-index', 'NO-LINEAGE');
  config.copies['not-json'] = { targetId: 'bad-copy' };
  config.copies[JSON.stringify(['MISSING', 'uid-b'])] = { targetId: 'bad-lineage' };
  deleted.push({ id: 'bad-index', user_id: 'uid-a', deleted_at: 500 });
  deleted.push({ id: 'bad-copy', user_id: 'uid-x', deleted_at: 490 });
  deleted.push({ id: 'bad-lineage', user_id: 'uid-x', deleted_at: 480 });

  // 用旧逐条遍历算法推导期望结果。
  const excludedMembers = new Map();
  for (const lineage of Object.values(config.sessions)) {
    if (!lineage || !Array.isArray(lineage.excludedUids) || !lineage.excludedUids.length) continue;
    const uids = new Set(lineage.excludedUids.map((uid) => String(uid || '').trim()).filter(Boolean));
    for (const member of legacyLineageMembers(lineage)) {
      if (!uids.has(member.user_id)) continue;
      if (!excludedMembers.has(member.id)) excludedMembers.set(member.id, new Set());
      excludedMembers.get(member.id).add(member.user_id);
    }
  }
  const cleanupIds = new Set();
  const cascadeLineages = new Set();
  for (const row of deleted) {
    const hits = legacyLineageIdsForSession(config, row.user_id, row.id)
      .map((lineageId) => ({ lineageId, lineage: config.sessions[lineageId] }));
    if (!hits.length) continue;
    for (const hit of hits) {
      for (const member of legacyLineageMembers(hit.lineage)) cleanupIds.add(member.id);
    }
    const uid = String(row.user_id || '').trim();
    const alreadyExcluded = hits.some((hit) => Array.isArray(hit.lineage.excludedUids)
      && hit.lineage.excludedUids.includes(uid));
    if (alreadyExcluded) continue;
    for (const hit of hits) {
      cascadeLineages.add(hit.lineageId);
    }
  }
  const copyKey = (uid, id) => String(uid || '').trim() + '\0' + String(id || '').trim();
  const liveCleanup = live.filter((row) => cleanupIds.has(String(row.id || '').trim()) && row.deleted_at == null);
  const expectedRestoredIds = new Set(liveCleanup
    .filter((row) => {
      const owners = excludedMembers.get(String(row.id || '').trim());
      return owners && owners.has(String(row.user_id || '').trim());
    })
    .map((row) => copyKey(row.user_id, row.id)));
  const expectedDeletable = liveCleanup
    .filter((row) => !expectedRestoredIds.has(copyKey(row.user_id, row.id)))
    .map((row) => ({ id: String(row.id || ''), user_id: String(row.user_id || '') }));
  const expectedExclusions = [];
  for (const lineageId of cascadeLineages) {
    for (const member of legacyLineageMembers(config.sessions[lineageId])) expectedExclusions.push(member);
  }
  const expectedRestoreRows = live
    .filter((row) => {
      if (row.deleted_at != null) return false;
      const owners = excludedMembers.get(String(row.id || '').trim());
      return owners && owners.has(String(row.user_id || '').trim());
    })
    .map((row) => ({ id: String(row.id || '').trim(), user_id: String(row.user_id || '').trim() }));
  const restoreMemberIds = new Set();
  for (const row of expectedRestoreRows) {
    for (const lineageId of legacyLineageIdsForSession(config, row.user_id, row.id)) {
      for (const member of legacyLineageMembers(config.sessions[lineageId])) restoreMemberIds.add(member.id);
    }
  }
  const expectedRestoreIds = Array.from(restoreMemberIds).filter(Boolean);

  const sandbox = reconcileSandbox();
  sandbox.readAutoCopyConfig = () => config;
  const captured = { cleanupQueryParams: null, updateSql: '', updateParams: null, deleted: [], recorded: [], cleared: [] };
  sandbox.sqliteQuery = async (sql, params) => {
    const list = Array.from(params || []);
    if (sql.includes('deleted_at IS NOT NULL') && !sql.includes('id IN (')) return deleted.slice();
    if (sql.includes('deleted_at IS NULL') && sql.includes('COALESCE')) {
      captured.cleanupQueryParams = list;
      return live.filter((row) => list.includes(row.id) && row.deleted_at == null && !row.is_background_automation);
    }
    if (sql.includes('deleted_at IS NULL') && sql.includes('id IN (')) {
      return live.filter((row) => list.includes(row.id) && row.deleted_at == null);
    }
    return [];
  };
  sandbox.sqliteRun = async (sql, params) => {
    captured.updateSql = sql;
    captured.updateParams = Array.from(params || []);
  };
  sandbox.deleteSessionCopiesTransactional = async (rows) => {
    captured.deleted = Array.from(rows || [], (row) => ({ id: String(row.id || ''), user_id: String(row.user_id || '') }));
    return { deleted: captured.deleted.length, filesRemoved: 0, rulesRemoved: 0 };
  };
  sandbox.recordSessionDeletion = (dir, rows, options) => {
    captured.recorded = Array.from(rows || [], (row) => ({ id: String(row.id || ''), user_id: String(row.user_id || '') }));
    captured.recordOptions = options;
    return captured.recorded.length;
  };
  sandbox.clearAutoCopyDeletionExclusions = (dir, rows, options) => {
    captured.cleared = Array.from(rows || [], (row) => ({ id: String(row.id || ''), user_id: String(row.user_id || '') }));
    captured.clearOptions = options;
    return captured.cleared.length;
  };

  const result = await sandbox.reconcile();
  assert.deepEqual(captured.cleanupQueryParams, Array.from(cleanupIds), '清理候选的命中顺序与去重必须与旧逐条遍历一致');
  assert.deepEqual(captured.deleted, expectedDeletable, '实际删除的活副本与旧逻辑一致');
  assert.deepEqual(captured.recorded, expectedExclusions, '级联排除登记顺序与旧逻辑一致');
  assert.equal(captured.recordOptions && captured.recordOptions.preserveMembers, true);
  assert.equal(captured.recordOptions && captured.recordOptions.excludeLineageMembers, true);
  assert.deepEqual(captured.cleared, expectedRestoreRows, '恢复解排除与旧逻辑一致');
  assert.equal(captured.clearOptions && captured.clearOptions.lineageWide, true);
  assert.match(captured.updateSql, /UPDATE sessions SET deleted_at = NULL/);
  assert.deepEqual(captured.updateParams.slice(1), expectedRestoreIds, '恢复清除删除标记的成员与旧逻辑一致');
  assert.equal(result.deleted, expectedDeletable.length);
  assert.equal(result.cleared, expectedRestoreRows.length);

  // 三类命中的代表性结果，防止基准数据写错导致空跑通过。
  assert.ok(captured.cleanupQueryParams.includes('ix0-b'), '跨账号 sessionIndex 反向命中');
  assert.ok(captured.cleanupQueryParams.includes('m0-b'), '仅成员表命中');
  assert.ok(captured.recorded.some((row) => row.id === 'c0-keep'), '仅历史 copies 命中参与级联排除');
  assert.ok(captured.recorded.some((row) => row.id === 'trim-member' && row.user_id === 'uid-w'), '成员表 id 按 trim 命中');
  assert.deepEqual(
    captured.recorded.filter((row) => row.id === 'combo').map((row) => row.user_id),
    ['uid-a', 'uid-b'],
    '直接 sessionIndex 命中排在最前，后续成员表命中按原顺序追加'
  );
  assert.equal(captured.recorded.some((row) => row.id === 'ex-b' && row.user_id === 'uid-b'), false, '已排除行不重复登记级联排除');
  assert.equal(captured.deleted.some((row) => row.id === 'ex-b'), true, '已排除行仍清理残留活副本');
  assert.equal(captured.deleted.some((row) => row.id === 'r-b'), false, '已恢复的活副本不得再次级联删除');
});

test('官方删除核对：反向索引单趟构建，遍历同步元数据次数不随已删会话数量增长', async () => {
  async function runScenario(deletedCount) {
    const lineages = {
      'L-shared': {
        enabled: true,
        members: [{ uid: 'uid-a', id: 'sess-shared' }, { uid: 'uid-b', id: 'sess-other' }],
        excludedUids: [],
      },
    };
    const sessionIndex = { 'uid-a': { 'sess-shared': 'L-shared' }, 'uid-b': {} };
    const copies = {};
    for (let i = 0; i < 20; i += 1) {
      lineages['L' + i] = { enabled: true, members: [{ uid: 'uid-b', id: 'target-' + i }], excludedUids: [] };
      sessionIndex['uid-b']['sess-' + i] = 'L' + i;
      copies[JSON.stringify(['L' + i, 'uid-b'])] = { targetId: 'copy-target-' + i };
    }
    const counts = { sessions: 0, sessionIndex: 0, copies: 0 };
    const counted = (target, name) => new Proxy(target, {
      ownKeys(obj) {
        counts[name] += 1;
        return Reflect.ownKeys(obj);
      },
    });
    const config = {
      allSessions: true,
      sessions: counted(lineages, 'sessions'),
      sessionIndex: counted(sessionIndex, 'sessionIndex'),
      copies: counted(copies, 'copies'),
      workspaces: {},
    };
    const deleted = [{ id: 'sess-shared', user_id: 'uid-a', deleted_at: 2000 }];
    for (let i = 1; i < deletedCount; i += 1) {
      deleted.push({ id: 'sess-' + (i % 20), user_id: 'uid-b', deleted_at: 2000 - i });
    }
    const sandbox = reconcileSandbox();
    sandbox.readAutoCopyConfig = () => config;
    sandbox.sqliteQuery = async (sql) => (sql.includes('deleted_at IS NOT NULL') && !sql.includes('id IN (') ? deleted.slice() : []);
    sandbox.deleteSessionCopiesTransactional = async () => ({ deleted: 0, filesRemoved: 0, rulesRemoved: 0 });
    sandbox.recordSessionDeletion = () => 0;
    sandbox.clearAutoCopyDeletionExclusions = () => 0;
    await sandbox.reconcile();
    return counts;
  }

  const small = await runScenario(8);
  const large = await runScenario(60);
  assert.deepEqual(small, large, '同步元数据的遍历次数必须与已删会话数量无关');
  assert.ok(large.sessions <= 4, 'lineages 只做常数次遍历，实际 ' + large.sessions);
  assert.ok(large.sessionIndex <= 2, 'sessionIndex 只遍历一次，实际 ' + large.sessionIndex);
  assert.ok(large.copies <= 2, 'copies 只遍历一次，实际 ' + large.copies);
});
