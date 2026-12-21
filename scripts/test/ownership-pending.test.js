'use strict';

// CodeDaddy 共享池归属迁移的记账时序：改了 user_id 就必须立刻记这一段，
// 中途失败也只能漏掉「确实没提交」的批。原来所有批改完才记一次账，
// 任何一批失败都会让前几批永久缺段 —— 缺段时统计层会退回当前归属，
// 等于把历史用量静默算给新账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createCreditUsageStore } = require('../credit-usage-store.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return daemonSource.slice(start, end);
}

const pendingSource = extract('function ownershipAccountingDir()', '// CodeDaddy 的共享池迁移：会话行在 catalog 的 conversations 表');
const migrationSource = extract('async function migrateCodeBuddyPoolOwnership(target, reason = \'shared-pool\') {', '// 归属迁移必须串行');
const recordSource = extract('async function recordSessionOwnershipTransfer(rows, targetUid, at, reason, options = {}) {', '// 旧版本的共享池迁移直接改写');

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-pending-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId: 'codedaddy-cn' });
  let failLedgerOnce = options.failLedgerOnce === true;
  const ledger = {
    recordOwnershipTransfer: (...args) => {
      if (failLedgerOnce) { failLedgerOnce = false; throw new Error('ledger write failed'); }
      return store.recordOwnershipTransfer(...args);
    },
    listOwnerPeriods: (...args) => store.listOwnerPeriods(...args),
  };
  const state = new Map((options.rows || []).map((row) => [row.id, { ...row }]));
  const adopted = [];
  const indexed = [];
  let runs = 0;
  const context = {
    path, fs, crypto,
    DATA_DIR: root,
    PROFILE: { name: 'CodeDaddy', kind: 'codebuddy' },
    CREDIT_USAGE_STORE: ledger,
    log: () => {},
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    id: (value) => String(value || ''),
    sqliteQuery: async (sql, params) => {
      const values = [...state.values()].map((row) => ({ id: row.id, user_id: row.user_id }));
      if (/WHERE deleted_at IS NULL;\s*$/.test(sql) && !params) return values;
      const ids = new Set((params || []).map(String));
      return values.filter((row) => ids.has(String(row.id)));
    },
    sqliteRun: async (_sql, params) => {
      runs++;
      const target = params[0];
      const apply = () => {
        let changes = 0;
        for (const id of params.slice(1)) {
          const row = state.get(String(id));
          if (!row) continue;
          row.user_id = target;
          changes++;
        }
        return changes;
      };
      if (options.commitThenThrowAt === runs || options.unknownThenThrowAt === runs) {
        apply();
        const error = new Error('commit failed after write');
        if (options.unknownThenThrowAt === runs) {
          error.code = 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED';
        } else {
          error.code = 'CODEBUDDY_MIGRATION_FAILED';
          error.outcomes = params.slice(1).map((id) => ({ id: String(id), status: 'committed' }));
        }
        throw error;
      }
      if (options.failAt === runs) throw new Error('rename failed');
      return { changes: apply() };
    },
    codeBuddyFiles: { inspectMigration: () => ({ recoveryRequired: false }), recoverMigrations: async () => {} },
    adoptAutoCopySessions: (_dir, _target, ids) => adopted.push([...ids]),
    SESSION_SEARCH: { initialize: async () => {}, adoptOwner: (ids) => indexed.push([...ids]) },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext([pendingSource, migrationSource, recordSource].join('\n'), context);
  return { root, state, store, adopted, indexed, context };
}

function pendingFiles(root) {
  try { return fs.readdirSync(path.join(root, 'ownership-accounting')).filter((name) => name.endsWith('.json')); }
  catch (_) { return []; }
}

test('每批改完立刻记账，失败批不记账也不留下待记账文件', async (t) => {
  const rows = Array.from({ length: 5 }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
  // 40 条一批：5 条只有一批，所以让第一批成功、第二批失败需要 45 条。
  const many = Array.from({ length: 45 }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
  const { root, store, context } = fixture(t, { rows: many, failAt: 2 });
  await assert.rejects(() => context.migrateCodeBuddyPoolOwnership('new', 'test'), /rename failed/);
  const periods = await store.listOwnerPeriods(many.slice(0, 40).map((row) => row.id));
  assert.equal(periods.size, 40, '第一批已经提交，必须有 40 条归属段');
  for (const row of many.slice(0, 40)) {
    assert.deepEqual(periods.get(row.id).map((item) => [item.uid, item.toAt]), [['new', null]], row.id);
  }
  const failed = await store.listOwnerPeriods(many.slice(40).map((row) => row.id));
  assert.equal(failed.size, 0, '失败批整批回滚，不能留下归属段');
  assert.deepEqual(pendingFiles(root), [], '失败批的待记账意图要清掉，否则下次结算会补出一条没发生的转移');
  assert.ok(rows.length === 5);
});

test('每批用自己的时刻记账，整次迁移不再共用一个时间点', async (t) => {
  const many = Array.from({ length: 45 }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
  const { store, context } = fixture(t, { rows: many });
  const before = Date.now();
  await context.migrateCodeBuddyPoolOwnership('new', 'test');
  const periods = await store.listOwnerPeriods(many.map((row) => row.id));
  const starts = new Set([...periods.values()].map((list) => list[0].fromAt));
  assert.ok(starts.size >= 1, '至少有一批');
  for (const value of starts) assert.ok(value >= before, '归属段的起点不能早于本次迁移');
});

test('只把真正迁移成功的会话交给 lineage 与检索索引', async (t) => {
  const many = Array.from({ length: 45 }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
  const { adopted, indexed, context } = fixture(t, { rows: many, failAt: 2 });
  await assert.rejects(() => context.migrateCodeBuddyPoolOwnership('new', 'test'), /rename failed/);
  assert.deepEqual(adopted, [many.slice(0, 40).map((row) => row.id)], '已提交批必须同步 lineage，仅失败批不 adopt');
  assert.deepEqual(indexed, [many.slice(0, 40).map((row) => row.id)], '已提交批必须同步检索归属，仅失败批不 adopt');

  const ok = fixture(t, { rows: many });
  await ok.context.migrateCodeBuddyPoolOwnership('new', 'test');
  assert.equal(ok.adopted.length, 1);
  assert.equal(ok.adopted[0].length, 45, '全部成功时 45 条都要换归属');
  assert.equal(ok.indexed[0].length, 45);
});

test('账本失败不阻断已提交批次的 lineage 与检索归属更新，并保留待记账意图', async (t) => {
  const rows = Array.from({ length: 3 }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
  const { root, adopted, indexed, context } = fixture(t, { rows, failLedgerOnce: true });
  await assert.rejects(() => context.migrateCodeBuddyPoolOwnership('new', 'test'), /ledger write failed/);
  assert.deepEqual(adopted, [['s0', 's1', 's2']], '账本失败也必须同步已提交批的 lineage');
  assert.deepEqual(indexed, [['s0', 's1', 's2']]);
  assert.equal(pendingFiles(root).length, 1, '账本失败必须保留 pending 供下次结算');
});

test('提交后抛错且携带 committed outcomes：已提交行直接记账并同步归属；未知结果保留 pending', async (t) => {
  const rows = Array.from({ length: 2 }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
  const committed = fixture(t, { rows, commitThenThrowAt: 1 });
  await assert.rejects(() => committed.context.migrateCodeBuddyPoolOwnership('new', 'test'), /commit failed after write/);
  const periods = await committed.store.listOwnerPeriods(['s0', 's1']);
  assert.equal(periods.size, 2, '已提交行必须记账');
  assert.deepEqual(committed.adopted, [['s0', 's1']]);
  assert.deepEqual(committed.indexed, [['s0', 's1']]);
  assert.deepEqual(pendingFiles(committed.root), [], '整批都已确认提交并记账后清掉 pending');

  const unknown = fixture(t, { rows, unknownThenThrowAt: 1 });
  await assert.rejects(() => unknown.context.migrateCodeBuddyPoolOwnership('new', 'test'), /commit failed after write/);
  assert.equal(pendingFiles(unknown.root).length, 1, '未知结果必须保留 pending 等后续核对');
});

test('重试时补偿 user_id 已是目标账号但 lineage/检索仍停在旧账号的会话', async (t) => {
  const rows = [
    { id: 'already', user_id: 'new', deleted_at: null },
    { id: 'fresh', user_id: 'old', deleted_at: null },
  ];
  const { adopted, indexed, context } = fixture(t, { rows });
  const result = await context.migrateCodeBuddyPoolOwnership('new', 'test');
  assert.equal(result.sessions, 1);
  assert.deepEqual(adopted, [['fresh', 'already']], '补偿已提交但未同步归属的会话');
  assert.deepEqual(indexed, [['fresh', 'already']]);
});

test('没有归属账号的会话不迁移：改了也记不出归属段', async (t) => {
  const rows = [{ id: 'keep', user_id: 'old', deleted_at: null }, { id: 'ghost', user_id: '', deleted_at: null }];
  const { state, store, adopted, context } = fixture(t, { rows });
  const result = await context.migrateCodeBuddyPoolOwnership('new', 'test');
  assert.equal(state.get('keep').user_id, 'new');
  assert.equal(state.get('ghost').user_id, '', '没有旧 uid 的行保持原样');
  assert.equal(result.sessions, 1);
  assert.deepEqual(adopted[0], ['keep'], '只把能记账的会话换标签');
  const periods = await store.listOwnerPeriods(['keep']);
  assert.equal(periods.get('keep').length, 1);
});

test('崩溃留下的待记账意图可以补记，但证据不足时丢弃', async (t) => {
  const { root, state, store, context } = fixture(t, {
    rows: [{ id: 'a', user_id: 'new', deleted_at: null }, { id: 'b', user_id: 'old', deleted_at: null }],
  });
  // 模拟：改完 user_id、还没记账就被杀。a 的归属真的换成了 new，b 没换成。
  fs.mkdirSync(path.join(root, 'ownership-accounting'), { recursive: true });
  const at = Date.now() - 60 * 1000;
  fs.writeFileSync(path.join(root, 'ownership-accounting', at + '-x.json'), JSON.stringify({
    targetUid: 'new', at, reason: 'test', rows: [{ id: 'a', uid: 'old' }, { id: 'b', uid: 'old' }],
  }));
  const result = await context.settlePendingOwnershipAccounting('startup');
  assert.equal(result.settled, 1, '当前归属已是目标账号的那条可以补记');
  assert.equal(result.dropped, 1, '当前归属没变的那条证据不足，必须丢弃');
  const periods = await store.listOwnerPeriods(['a']);
  assert.deepEqual(periods.get('a').map((item) => [item.uid, item.fromAt, item.toAt]), [['new', at, null]],
    '补记必须用当时记下的 at，不能用结算时刻');
  assert.equal((await store.listOwnerPeriods(['b'])).size, 0);
  assert.deepEqual(pendingFiles(root), [], '结算完的文件要删掉');
  assert.equal(state.get('b').user_id, 'old');
});

test('WorkBuddy 归属提交失败不留下待记账意图', async (t) => {
  const { root, state, context } = fixture(t, { rows: [{ id: 'a', user_id: 'old', deleted_at: null }] });
  await assert.rejects(() => context.commitSessionOwnershipTransfer(
    [{ id: 'a', uid: 'old' }], 'new', Date.now(), 'test',
    async () => { throw new Error('db commit failed'); },
  ), /db commit failed/);
  assert.equal(state.get('a').user_id, 'old');
  assert.deepEqual(pendingFiles(root), [], '数据库未提交时意图必须清掉');
});

test('WorkBuddy 账本失败保留意图并可在下次结算补记', async (t) => {
  const rows = [{ id: 'a', user_id: 'old', deleted_at: null }];
  const { root, state, store, context } = fixture(t, { rows, failLedgerOnce: true });
  const at = Date.now() - 1000;
  await assert.rejects(() => context.commitSessionOwnershipTransfer(
    [{ id: 'a', uid: 'old' }], 'new', at, 'test',
    async () => { state.get('a').user_id = 'new'; },
  ), /ledger write failed/);
  assert.equal(state.get('a').user_id, 'new', '数据库已经提交，不能假装整次迁移回滚');
  assert.equal(pendingFiles(root).length, 1, '账本失败必须留下可补记证据');
  const result = await context.settlePendingOwnershipAccounting('startup');
  assert.equal(result.settled, 1);
  assert.deepEqual(pendingFiles(root), []);
  const periods = await store.listOwnerPeriods(['a']);
  assert.deepEqual(periods.get('a').map((item) => [item.uid, item.fromAt]), [['new', at]]);
});

test('WorkBuddy 共享池与手动迁移都走 pending 加 strict 记账', () => {
  const shared = extract('async function migrateSharedPoolOwnershipExclusive', '// CodeDaddy 的开启流程比 WorkBuddy 短');
  assert.match(shared, /commitSessionOwnershipTransfer\(before, target, transferAt, reason/);
  assert.ok(!shared.includes('recordSessionOwnershipTransfer(before, target, transferAt, reason);'),
    'WorkBuddy 共享池不能再吞掉记账失败');
  const manual = extract("if (req.method === 'POST' && p === '/api/sessions/migrate')", '// 删除会话：删除即同步。');
  assert.match(manual, /settlePendingOwnershipAccounting\('sessions-migrate'\)/);
  assert.match(manual, /commitSessionOwnershipTransfer\(rows, targetUid, transferAt, 'sessions-migrate'/);
});

test('补记遇到更晚的段或已被别的账号覆盖时一律丢弃', async (t) => {
  const { root, store, context } = fixture(t, { rows: [{ id: 'a', user_id: 'new', deleted_at: null }] });
  const at = Date.now() - 60 * 1000;
  // 账本里已经有一个更晚开始的段：补记会插到它前面，产生永不收尾的开口段。
  await store.recordOwnershipTransfer({ rows: [{ id: 'a', uid: 'x' }], targetUid: 'other', at: at + 1000 });
  fs.mkdirSync(path.join(root, 'ownership-accounting'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ownership-accounting', at + '-y.json'), JSON.stringify({
    targetUid: 'new', at, reason: 'test', rows: [{ id: 'a', uid: 'old' }],
  }));
  const result = await context.settlePendingOwnershipAccounting('startup');
  assert.equal(result.settled, 0, 'at 之后已有转移，补记会写错位置');
  assert.equal(result.dropped, 1);
  const periods = await store.listOwnerPeriods(['a']);
  assert.deepEqual(periods.get('a').map((item) => [item.uid, item.fromAt]), [['other', at + 1000]],
    '账本保持原样，不能被这份意图改写');
});
