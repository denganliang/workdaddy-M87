'use strict';

// 重复副本面板的三类残留必须分开处理：软删成员可恢复、不算重复（#58）；
// 硬删后的成员与映射只该被清理，不能继续显示成可合并副本（#57/#59）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const audit = require('../auto-copy-audit.js');
const lib = require('../lib.js');

const root = path.join(__dirname, '..', '..');

function temporaryDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auto-copy-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2,
      allSessions: true,
      sessions: {},
      sessionIndex: {},
      workspaces: {},
      targets: { default: null, workspaces: {}, sessions: {} },
      copies: {},
    },
  }, null, 2));
  return dir;
}

function writeAutoCopy(dataDir, autoCopy) {
  const file = path.join(dataDir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  meta.autoCopy = Object.assign({ version: 2, allSessions: true, workspaces: {} }, autoCopy);
  fs.writeFileSync(file, JSON.stringify(meta, null, 2));
}

function readAutoCopy(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')).autoCopy;
}

function configWithLineage(lineage) {
  return {
    sessions: { 'lineage-1': Object.assign({ enabled: true, createdAt: 1 }, lineage) },
    sessionIndex: {},
    copies: {},
  };
}

test('软删成员不算重复组，只作为可恢复成员计数', () => {
  const config = configWithLineage({
    members: [
      { uid: 'uid-a', id: 'sess-live' },
      { uid: 'uid-a', id: 'sess-deleted' },
    ],
  });
  const rows = [
    { id: 'sess-live', user_id: 'uid-a', title: '会话', deleted_at: null },
    { id: 'sess-deleted', user_id: 'uid-a', title: '会话', deleted_at: 1700000000 },
  ];
  const report = audit.auditAutoCopyConfig(config, rows);
  assert.equal(report.counts.duplicateMembers, 0);
  assert.equal(report.counts.softDeletedMembers, 1);
  assert.equal(report.counts.staleMembers, 0);
  assert.deepEqual(report.duplicateMembers, []);
});

test('两条活副本仍然算重复组', () => {
  const config = configWithLineage({
    members: [
      { uid: 'uid-a', id: 'sess-1' },
      { uid: 'uid-a', id: 'sess-2' },
    ],
  });
  const rows = [
    { id: 'sess-1', user_id: 'uid-a', title: '会话一', deleted_at: null },
    { id: 'sess-2', user_id: 'uid-a', title: '会话二', deleted_at: null },
  ];
  const report = audit.auditAutoCopyConfig(config, rows);
  assert.equal(report.counts.duplicateMembers, 1);
  assert.equal(report.duplicateMembers[0].members.length, 2);
  assert.ok(report.duplicateMembers[0].members.every((member) => member.exists === true));
});

test('硬删后的成员归入失效成员，不再混进重复组', () => {
  const config = configWithLineage({
    members: [
      { uid: 'uid-a', id: 'sess-live' },
      { uid: 'uid-a', id: 'sess-gone' },
    ],
  });
  const rows = [{ id: 'sess-live', user_id: 'uid-a', title: '会话', deleted_at: null }];
  const report = audit.auditAutoCopyConfig(config, rows);
  assert.equal(report.counts.staleMembers, 1);
  assert.equal(report.counts.duplicateMembers, 0);
  assert.deepEqual(report.staleMembers, [{ lineageId: 'lineage-1', uid: 'uid-a', id: 'sess-gone' }]);
});

test('复制账本按目标会话状态区分缺失与已软删', () => {
  const config = configWithLineage({ members: [{ uid: 'uid-a', id: 'sess-a' }] });
  config.copies = {
    [JSON.stringify(['lineage-1', 'uid-b'])]: { targetId: 'sess-gone' },
    [JSON.stringify(['lineage-1', 'uid-c'])]: { targetId: 'sess-deleted' },
  };
  config.sessionIndex = { 'uid-a': { 'sess-a': 'lineage-1' } };
  const rows = [
    { id: 'sess-a', user_id: 'uid-a', title: '会话', deleted_at: null },
    { id: 'sess-deleted', user_id: 'uid-c', title: '会话', deleted_at: 1700000000 },
  ];
  const report = audit.auditAutoCopyConfig(config, rows);
  assert.equal(report.counts.missingTargets, 1);
  assert.equal(report.counts.deletedTargets, 1);
  assert.equal(report.missingTargets.length, 1);
  assert.equal(report.missingTargets[0].targetId, 'sess-gone');
});

test('清理只摘除失效成员与映射，软删成员与活副本原样保留', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutoCopy(dataDir, {
    sessions: {
      'lineage-live': {
        enabled: true,
        createdAt: 1,
        members: [
          { uid: 'uid-a', id: 'sess-live' },
          { uid: 'uid-a', id: 'sess-deleted' },
          { uid: 'uid-d', id: 'sess-gone-2' },
        ],
      },
      'lineage-gone': {
        enabled: true,
        createdAt: 1,
        members: [{ uid: 'uid-c', id: 'sess-gone' }],
      },
      'lineage-empty': { enabled: true, createdAt: 1, members: [] },
    },
    sessionIndex: {
      'uid-a': { 'sess-live': 'lineage-live', 'sess-deleted': 'lineage-live' },
      'uid-c': { 'sess-gone': 'lineage-gone' },
    },
    targets: { default: null, workspaces: {}, sessions: { 'lineage-gone': ['uid-a'] } },
    copies: {
      [JSON.stringify(['lineage-live', 'uid-b'])]: { targetId: 'sess-gone' },
      [JSON.stringify(['lineage-live', 'uid-c'])]: { targetId: 'sess-deleted' },
      [JSON.stringify(['lineage-gone', 'uid-a'])]: { targetId: 'sess-gone' },
    },
  });
  const existing = new Set(['sess-live', 'sess-deleted']);
  const result = lib.pruneAutoCopyStaleEntries(dataDir, existing);
  assert.equal(result.removedMembers, 2);
  assert.equal(result.removedLineages, 2);
  assert.equal(result.removedCopies, 2);
  assert.equal(result.changed, true);

  const after = readAutoCopy(dataDir);
  assert.deepEqual(after.sessions['lineage-live'].members.map((member) => member.id).sort(), ['sess-deleted', 'sess-live']);
  assert.equal(after.sessions['lineage-gone'], undefined);
  assert.equal(after.sessions['lineage-empty'], undefined);
  assert.equal(after.sessionIndex['uid-c'], undefined);
  assert.deepEqual(Object.keys(after.copies), [JSON.stringify(['lineage-live', 'uid-c'])]);
  assert.equal(after.targets.sessions['lineage-gone'], undefined);
  // 恢复入口依赖墓碑：被摘掉的成员必须留下 lineage 线索。
  assert.equal(after.sessions['lineage-live'].deletedMembers.length, 1);
  assert.equal(after.sessions['lineage-live'].deletedMembers[0].uid, 'uid-d');
  assert.equal(after.sessions['lineage-live'].deletedMembers[0].id, 'sess-gone-2');
});

test('清理是幂等的，第二次不再写盘', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutoCopy(dataDir, {
    sessions: { 'lineage-1': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-live' }] } },
    sessionIndex: { 'uid-a': { 'sess-live': 'lineage-1' } },
    copies: {},
  });
  const first = lib.pruneAutoCopyStaleEntries(dataDir, new Set(['sess-live']));
  assert.equal(first.changed, false);
  const before = fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8');
  const second = lib.pruneAutoCopyStaleEntries(dataDir, new Set(['sess-live']));
  assert.equal(second.changed, false);
  assert.equal(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8'), before, '没有变化时不得重写 meta.json');
});

test('存活组的索引是恢复线索，不因会话 id 缺失而删除', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutoCopy(dataDir, {
    sessions: { 'lineage-1': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-live' }] } },
    sessionIndex: { 'uid-a': { 'sess-live': 'lineage-1', 'sess-gone': 'lineage-1' } },
    copies: {},
  });
  lib.pruneAutoCopyStaleEntries(dataDir, new Set(['sess-live']));
  const after = readAutoCopy(dataDir);
  assert.equal(after.sessionIndex['uid-a']['sess-gone'], 'lineage-1');
});

test('空组仍带删除排除或墓碑时保留，避免切号把已删会话复制回来', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutoCopy(dataDir, {
    sessions: {
      'lineage-guarded': {
        enabled: true,
        createdAt: 1,
        members: [{ uid: 'uid-a', id: 'sess-gone' }],
        excludedUids: ['uid-a', 'uid-b'],
      },
      'lineage-bare': { enabled: true, createdAt: 1, members: [{ uid: 'uid-c', id: 'sess-gone-3' }] },
    },
    sessionIndex: {},
    copies: {},
  });
  const result = lib.pruneAutoCopyStaleEntries(dataDir, new Set(['sess-live']));
  assert.equal(result.removedLineages, 1);
  const after = readAutoCopy(dataDir);
  assert.deepEqual(after.sessions['lineage-guarded'].members, []);
  assert.deepEqual(after.sessions['lineage-guarded'].excludedUids, ['uid-a', 'uid-b'],
    '排除名单是防止切号重新复制的唯一依据，不能随空组一起删除');
  assert.equal(after.sessions['lineage-bare'], undefined, '完全裸的空组仍然清理');
});

test('只读预览：dryRun 返回将清理的清单且不改盘，真实清理结果一致', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutoCopy(dataDir, {
    sessions: {
      'lineage-live': {
        enabled: true,
        createdAt: 1,
        members: [
          { uid: 'uid-a', id: 'sess-live' },
          { uid: 'uid-d', id: 'sess-gone-2' },
        ],
      },
      'lineage-gone': {
        enabled: true,
        createdAt: 1,
        members: [{ uid: 'uid-c', id: 'sess-gone' }],
      },
      'lineage-empty': { enabled: true, createdAt: 1, members: [] },
    },
    sessionIndex: {
      'uid-a': { 'sess-live': 'lineage-live' },
      'uid-c': { 'sess-gone': 'lineage-gone' },
    },
    targets: { default: null, workspaces: {}, sessions: { 'lineage-gone': ['uid-a'] } },
    copies: {
      [JSON.stringify(['lineage-live', 'uid-b'])]: { targetId: 'sess-gone' },
      [JSON.stringify(['lineage-live', 'uid-c'])]: { targetId: 'sess-live' },
      [JSON.stringify(['lineage-gone', 'uid-a'])]: { targetId: 'sess-gone' },
    },
  });
  const metaPath = path.join(dataDir, 'meta.json');
  const before = fs.readFileSync(metaPath, 'utf8');
  const existing = new Set(['sess-live']);

  const preview = lib.pruneAutoCopyStaleEntries(dataDir, existing, { dryRun: true });
  assert.equal(preview.changed, true);
  assert.equal(preview.removedMembers, 2);
  assert.equal(preview.removedLineages, 2);
  assert.equal(preview.removedCopies, 2);
  assert.equal(preview.removedIndexes, 1);
  assert.ok(preview.plan && Array.isArray(preview.plan.members), '预览必须返回将清理的明细');
  assert.deepEqual(
    preview.plan.members.map((item) => [item.lineageId, item.uid, item.id]).sort(),
    [['lineage-gone', 'uid-c', 'sess-gone'], ['lineage-live', 'uid-d', 'sess-gone-2']]
  );
  assert.deepEqual(preview.plan.lineages.slice().sort(), ['lineage-empty', 'lineage-gone']);
  assert.deepEqual(preview.plan.indexes, [{ uid: 'uid-c', id: 'sess-gone', lineageId: 'lineage-gone' }]);
  assert.ok(preview.plan.copies.some((item) => item.lineageId === 'lineage-live' && item.targetUid === 'uid-b' && item.targetId === 'sess-gone'), '副本条目要带账号与组');
  assert.equal(fs.readFileSync(metaPath, 'utf8'), before, '只读预览不得改写 meta.json');

  const real = lib.pruneAutoCopyStaleEntries(dataDir, existing);
  assert.equal(real.changed, true);
  assert.equal(real.removedMembers, preview.removedMembers, '预览与真实清理口径必须一致');
  assert.equal(real.removedLineages, preview.removedLineages);
  assert.equal(real.removedCopies, preview.removedCopies);
  assert.equal(real.removedIndexes, preview.removedIndexes);
  const after = readAutoCopy(dataDir);
  assert.equal(after.sessions['lineage-gone'], undefined);
  assert.deepEqual(Object.keys(after.copies), [JSON.stringify(['lineage-live', 'uid-c'])]);

  // 没有失效项时预览为空清单，也不写盘。
  const emptyBefore = fs.readFileSync(metaPath, 'utf8');
  const empty = lib.pruneAutoCopyStaleEntries(dataDir, new Set(['sess-live']), { dryRun: true });
  assert.equal(empty.changed, false);
  assert.deepEqual(empty.plan, { lineages: [], members: [], indexes: [], copies: [] });
  assert.equal(fs.readFileSync(metaPath, 'utf8'), emptyBefore);
});

test('daemon 审计读取软删行，并暴露清理接口与清理后的自愈', () => {
  const source = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  assert.match(source, /SELECT id,user_id,title,custom_title,updated_at,deleted_at FROM sessions;/,
    '审计必须查询软删行，否则可恢复副本会被误报为目标不存在');
  // 取清理接口所在的处理块再断言，避免跨路由的范围匹配误通过。
  const routeAt = source.indexOf("'/api/sessions/duplicates/prune'");
  assert.ok(routeAt > 0, '必须提供失效记录清理入口');
  const routeBlock = source.slice(routeAt, routeAt + 2400);
  assert.match(routeBlock, /assertAccountSwitchIdle\(\)/,
    '清理接口必须与切号、复制互斥');
  assert.match(routeBlock, /pruneAutoCopyStaleEntries\(DATA_DIR, existingIds\)/,
    '硬删清理后必须收敛同步元数据');
  assert.match(routeBlock, /body\.preview === true[\s\S]{0,800}?pruneAutoCopyStaleEntries\(DATA_DIR, existingIds, \{ dryRun: true \}\)/,
    '预览必须走同一个清理函数的 dryRun，不能另写一套判断');
  assert.ok(
    routeBlock.indexOf('pruneAutoCopyStaleEntries(DATA_DIR, existingIds, { dryRun: true })') <
    routeBlock.indexOf('pruneAutoCopyStaleEntries(DATA_DIR, existingIds)'),
    '预览分支必须在真实写盘清理之前返回'
  );
});
