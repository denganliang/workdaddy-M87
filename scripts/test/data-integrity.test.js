'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const lib = require('../lib.js');
const automation = require('../automation.js');
const secureTransfer = require('../secure-transfer.js');
const { copyTreeSync } = require('../atomic-file-write.js');
const quarantine = require('../session-quarantine.js');
const {
  LOGICAL_CLUSTER_WINDOW_MS,
  planSharedPoolDedupe,
  sessionAutomationIdOf,
  sessionTitleOf,
  sharedPoolFingerprintTargets,
  sessionSnapshotFingerprint,
  assertBackupDbUsable,
  restoreSharedPoolState,
  readRestoreMarker,
  recoverInterruptedRestore,
} = require('../shared-session-pool.js');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-data-integrity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function memberIds(items) {
  return items.map((item) => item.id).sort();
}

function dedupeOptions(messageFingerprintById) {
  return {
    config: {
      sessions: {
        lineage1: {
          members: [
            { id: 'session-a', uid: 'user-1' },
            { id: 'session-b', uid: 'user-2' },
            { id: 'session-c', uid: 'user-3' },
          ],
        },
      },
    },
    rows: [
      { id: 'session-a', user_id: 'user-1', updated_at: 300, deleted_at: null },
      { id: 'session-b', user_id: 'user-2', updated_at: 200, deleted_at: null },
      { id: 'session-c', user_id: 'user-3', updated_at: 100, deleted_at: null },
    ],
    sizeById: new Map([
      ['session-a', 100],
      ['session-b', 100],
      ['session-c', 100],
    ]),
    messageIds: new Set(['session-a', 'session-b', 'session-c']),
    messageFingerprintById,
    currentUid: 'user-1',
    keepSessionId: 'session-a',
  };
}

test('损坏 meta.json 会抛出带路径和恢复提示的错误，且不会被后续写入覆盖', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  const damaged = '{"accounts":';
  fs.writeFileSync(metaPath, damaged);

  const checkError = (error) => {
    assert.equal(error.code, 'EINVALIDMETA');
    assert.equal(error.path, metaPath);
    assert.match(error.message, /修复或恢复/);
    assert.match(error.message, /未覆盖原文件/);
    return true;
  };
  assert.throws(() => lib.readSharedSessionPool(root), checkError);
  assert.throws(() => lib.writeSharedSessionPool(root, { enabled: true }), checkError);
  assert.equal(fs.readFileSync(metaPath, 'utf8'), damaged);
  assert.deepEqual(fs.readdirSync(root), ['meta.json']);
});

test('损坏 meta.json 时自动同步直接写入与同步读改写都拒绝覆盖', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  const damaged = '{"accounts":';
  fs.writeFileSync(metaPath, damaged);

  const checkError = (error) => {
    assert.equal(error.code, 'EINVALIDMETA');
    assert.equal(error.path, metaPath);
    assert.match(error.message, /修复或恢复/);
    assert.match(error.message, /未覆盖原文件/);
    return true;
  };
  assert.throws(() => lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] }), checkError);
  assert.throws(() => lib.setAutoCopySessionMemberAndMapping(
    root, 'lineage-1', 'uid-b', 'copy-x', { targetId: 'copy-x', status: 'copied' }
  ), checkError);
  assert.throws(() => lib.normalizeAutoCopyLineages(root), checkError);
  assert.equal(fs.readFileSync(metaPath, 'utf8'), damaged);
  assert.deepEqual(fs.readdirSync(root), ['meta.json']);
});

test('不可读 meta.json 时自动同步直接写入仍抛错且不覆盖原路径', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  fs.mkdirSync(metaPath);
  assert.throws(() => lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] }), (error) => {
    assert.notEqual(error.code, 'ENOENT');
    assert.equal(error.path, metaPath);
    assert.match(error.message, /修复或恢复/);
    return true;
  });
  assert.equal(fs.statSync(metaPath).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(root), ['meta.json']);
});

test('meta.json 的非 ENOENT 读取错误不会被当作首次运行', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  fs.mkdirSync(metaPath);

  assert.throws(() => lib.readSharedSessionPool(root), (error) => {
    assert.notEqual(error.code, 'ENOENT');
    assert.equal(error.path, metaPath);
    assert.match(error.message, /修复或恢复/);
    return true;
  });
});

test('meta.json 不存在时允许初始化', t => {
  const root = temporaryRoot(t);
  const settings = lib.writeSharedSessionPool(root, { enabled: true });
  assert.equal(settings.enabled, true);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.equal(saved.sharedSessionPool.enabled, true);
  assert.deepEqual(saved.accounts, {});
});

test('损坏 automations.json 会拒绝读取和写入，原文件保持不变', t => {
  const root = temporaryRoot(t);
  const storePath = path.join(root, 'automations.json');
  const damaged = '{"items":[';
  fs.writeFileSync(storePath, damaged);

  const checkError = (error) => {
    assert.equal(error.code, 'EAUTOMATIONINVALID');
    assert.equal(error.path, storePath);
    assert.match(error.message, /修复或恢复/);
    assert.match(error.message, /未覆盖原文件/);
    return true;
  };
  assert.throws(() => automation.readAutomations(root), checkError);
  assert.throws(() => automation.writeAutomations(root, []), checkError);
  assert.equal(fs.readFileSync(storePath, 'utf8'), damaged);
  assert.deepEqual(fs.readdirSync(root), ['automations.json']);
});

test('automations.json 不存在时允许初始化', t => {
  const root = temporaryRoot(t);
  assert.deepEqual(automation.readAutomations(root), []);
  automation.writeAutomations(root, []);
  assert.deepEqual(automation.readAutomations(root), []);
  assert.equal(fs.readFileSync(path.join(root, 'automations.json'), 'utf8'), '[]\n');
});

test('会话快照指纹覆盖正文与附件，缺失内容时拒绝生成可删除凭据', () => {
  const snapshot = (entries) => ({ files: new Map(entries.map(([relative, semantic]) => [relative, { relative, semantic }])) });
  const left = snapshot([['projects/p/__session__.jsonl', 'transcript-a'], ['tasks/__session__/file.bin', 'attachment-a']]);
  const reordered = { files: new Map([
    ['projects/p/__session__.jsonl', { relative: 'projects/p/b.jsonl', semantic: 'transcript-a' }],
    ['tasks/__session__/file.bin', { relative: 'tasks/b/file.bin', semantic: 'attachment-a' }],
  ]) };
  const changed = snapshot([['projects/p/__session__.jsonl', 'transcript-b'], ['tasks/__session__/file.bin', 'attachment-a']]);
  assert.equal(sessionSnapshotFingerprint(left), sessionSnapshotFingerprint(reordered));
  assert.notEqual(sessionSnapshotFingerprint(left), sessionSnapshotFingerprint(changed));
  assert.equal(sessionSnapshotFingerprint({ files: new Map() }), null);
  assert.equal(sessionSnapshotFingerprint({ files: new Map([['x', { relative: 'x' }]]) }), null);
});

test('共享池去重遇到不同消息指纹时保留整个组分叉，不产生删除', () => {
  const plan = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'fingerprint-a'],
    ['session-b', 'fingerprint-b'],
    ['session-c', 'fingerprint-a'],
  ])));

  assert.deepEqual(plan.remove, []);
  assert.deepEqual(memberIds(plan.branches), ['session-a', 'session-b', 'session-c']);
  assert.deepEqual(memberIds(plan.detach), ['session-a', 'session-b', 'session-c']);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].reason, 'different-message-content');
  assert.equal(plan.lineages, 0);
});

test('共享池去重缺少消息指纹时保守保留整个组，旧调用方忽略 conflicts 也不会删除', () => {
  const plan = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'fingerprint-a'],
    ['session-c', 'fingerprint-a'],
  ])));

  assert.deepEqual(plan.remove, []);
  assert.deepEqual(memberIds(plan.branches), ['session-a', 'session-b', 'session-c']);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].reason, 'missing-message-fingerprint');
});

test('共享池去重仅在全部消息指纹一致时删除冗余副本', () => {
  const plan = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'same-content'],
    ['session-b', 'same-content'],
    ['session-c', 'same-content'],
  ])));

  assert.deepEqual(memberIds(plan.keep), ['session-a']);
  assert.deepEqual(memberIds(plan.remove), ['session-b', 'session-c']);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(memberIds(plan.detach), ['session-b', 'session-c']);
});

test('共享池指纹候选：全部 lineage 只有单副本时不读任何正文', () => {
  const config = {
    sessions: {
      lineage1: { members: [{ id: 'only-a', uid: 'user-1' }] },
      lineage2: { members: [{ id: 'only-b', uid: 'user-2' }] },
      lineage3: { members: [{ id: 'only-c', uid: 'user-3' }] },
    },
  };
  const rows = ['only-a', 'only-b', 'only-c'].map((id) => ({ id, deleted_at: null }));
  const targets = sharedPoolFingerprintTargets(config, rows);
  assert.deepEqual(targets.candidateIds, []);
  assert.equal(targets.membersById.size, 0);
});

test('共享池指纹候选：双副本与三分支都纳入，branchCopy 保留在候选里', () => {
  const config = {
    sessions: {
      soloLineage: { members: [{ id: 'solo-a', uid: 'user-1' }] },
      pairLineage: { members: [
        { id: 'pair-a', uid: 'user-1' },
        { id: 'pair-b', uid: 'user-2' },
      ] },
      branchLineage: { members: [
        { id: 'tri-a', uid: 'user-1' },
        { id: 'tri-b', uid: 'user-2', branchCopy: true },
        { id: 'tri-c', uid: 'user-3', branchCopy: true },
      ] },
    },
  };
  const rows = ['solo-a', 'pair-a', 'pair-b', 'tri-a', 'tri-b', 'tri-c'].map((id) => ({ id, deleted_at: null }));
  const targets = sharedPoolFingerprintTargets(config, rows);
  // 单副本的 solo-a 被 plan 跳过，不需要读正文；branchCopy 多读一份不改变判定。
  assert.deepEqual(targets.candidateIds.slice().sort(), ['pair-a', 'pair-b', 'tri-a', 'tri-b', 'tri-c']);
  assert.equal(targets.candidateIds.length, 5);
  assert.deepEqual(targets.membersById.get('pair-a').slice().sort(), ['pair-a', 'pair-b']);
  assert.deepEqual(targets.membersById.get('pair-b').slice().sort(), ['pair-a', 'pair-b']);
  assert.deepEqual(targets.membersById.get('tri-b').slice().sort(), ['tri-a', 'tri-b', 'tri-c']);
  assert.equal(targets.membersById.has('solo-a'), false);
});

test('共享池指纹候选：已删除与非法 id 被排除，跨 lineage 的 id 取成员并集', () => {
  const longId = 'x'.repeat(201);
  const config = {
    sessions: {
      // 同一个 id 出现在两条 lineage：并集必须同时包含 v2 与 v3，否则别名不对称。
      leftLineage: { members: [{ id: 'shared', uid: 'user-1' }, { id: 'v2', uid: 'user-2' }] },
      rightLineage: { members: [{ id: 'shared', uid: 'user-1' }, { id: 'v3', uid: 'user-3' }] },
      deletedLineage: { members: [{ id: 'gone', uid: 'user-1' }, { id: 'gone-2', uid: 'user-2' }] },
      slashLineage: { members: [{ id: 'bad/1', uid: 'user-1' }, { id: 'ok-1', uid: 'user-2' }] },
      longLineage: { members: [{ id: longId, uid: 'user-1' }, { id: 'ok-2', uid: 'user-2' }] },
      emptyLineage: { members: [{ id: '   ', uid: 'user-1' }, { id: 'ok-3', uid: 'user-2' }] },
    },
  };
  const rows = [
    { id: 'shared', deleted_at: null },
    { id: 'v2', deleted_at: null },
    { id: 'v3', deleted_at: null },
    // 数据库里已删除：deleted_at 有值即排除，哪怕 lineage 里仍是双副本。
    { id: 'gone', deleted_at: 1700000000 },
    { id: 'gone-2', deleted_at: 1700000001 },
    // 合法但只剩一个有效成员：lineage 退化，不参与判定。
    { id: 'bad/1', deleted_at: null },
    { id: 'ok-1', deleted_at: null },
    { id: longId, deleted_at: null },
    { id: 'ok-2', deleted_at: null },
    { id: '    ', deleted_at: null },
    { id: 'ok-3', deleted_at: null },
  ];
  const targets = sharedPoolFingerprintTargets(config, rows);
  assert.deepEqual(targets.candidateIds.slice().sort(), ['shared', 'v2', 'v3']);
  assert.deepEqual(targets.membersById.get('shared').slice().sort(), ['shared', 'v2', 'v3']);
  for (const excluded of ['gone', 'gone-2', 'bad/1', longId, 'ok-1', 'ok-2', 'ok-3', '']) {
    assert.equal(targets.membersById.has(excluded), false, '不应作为候选: ' + excluded);
  }
});

test('清理已删除后 lineage 元数据仍可恢复，排除覆盖全部账号', t => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2,
      allSessions: true,
      sessions: {
        lineage1: {
          enabled: true,
          createdAt: 1,
          members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }],
        },
      },
      sessionIndex: { 'uid-a': { 'sess-a': 'lineage1' }, 'uid-b': { 'sess-b': 'lineage1' } },
      workspaces: {},
      copies: {},
    },
  }, null, 2));

  lib.recordSessionDeletion(root, [{ id: 'sess-a', user_id: 'uid-a' }], {
    preserveMembers: true,
    excludeLineageMembers: true,
  });
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  const lineage = meta.autoCopy.sessions.lineage1;
  assert.deepEqual(lineage.excludedUids.sort(), ['uid-a', 'uid-b'], '清理必须挡住两个账号的重新复制');
  assert.deepEqual(lineage.members.map((member) => member.id).sort(), ['sess-a', 'sess-b'], '成员关系要留给恢复入口');

  // 恢复时按 lineage 解除全部排除，会话重新参与同步。
  assert.equal(lib.clearAutoCopyDeletionExclusions(root, [{ id: 'sess-b', user_id: 'uid-b' }], { lineageWide: true }), 1);
  const restored = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8')).autoCopy.sessions.lineage1;
  assert.deepEqual(restored.excludedUids, []);
});

test('缺少 SQLite 文件头的备份同样拒绝恢复', t => {
  const root = temporaryRoot(t);
  const backupDir = path.join(root, 'shared-pool-backup');
  const backupDbPath = path.join(backupDir, 'workbuddy.db');
  fs.mkdirSync(backupDir);
  fs.writeFileSync(backupDbPath, 'not-a-database');
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  assert.throws(() => assertBackupDbUsable(backupDbPath), { code: 'EBADBACKUP' });
});

test('带 SQLite 头但损坏或不可用的备份抛 EBADBACKUP，恢复不会覆盖当前库', t => {
  const root = temporaryRoot(t);
  const backupDir = path.join(root, 'shared-pool-backup');
  const backupDbPath = path.join(backupDir, 'workbuddy.db');
  const liveDbPath = path.join(root, 'live.db');
  fs.mkdirSync(backupDir);
  fs.writeFileSync(backupDbPath, Buffer.concat([
    Buffer.from('SQLite format 3\u0000', 'binary'),
    Buffer.alloc(4096, 0x5a),
  ]));
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  fs.writeFileSync(liveDbPath, 'live-data-must-survive');

  const checkError = (error) => {
    assert.equal(error.code, 'EBADBACKUP');
    assert.equal(error.backupDbPath, backupDbPath);
    assert.equal(error.backupDir, backupDir);
    return true;
  };
  assert.throws(() => assertBackupDbUsable(backupDbPath), checkError);
  assert.throws(() => restoreSharedPoolState({
    appDataDir: root,
    sessionDbPath: liveDbPath,
    backupDir,
  }), checkError);
  assert.equal(fs.readFileSync(liveDbPath, 'utf8'), 'live-data-must-survive');
});

// ---- 恢复中断标记 ----

const { DatabaseSync } = require('node:sqlite');

function writeSqliteDb(file, value) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function readSqliteValue(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT v FROM t ORDER BY rowid').get();
    return row ? String(row.v) : '';
  } finally {
    db.close();
  }
}

function markerFixture(root, undoDir) {
  const markerPath = path.join(root, '.shared-pool-restore-inflight.json');
  fs.writeFileSync(markerPath, JSON.stringify({
    undoDir,
    dbFileName: 'workbuddy.db',
    sessionDbPath: path.join(root, 'workbuddy.db'),
    startedAt: new Date().toISOString(),
    pid: 0,
  }, null, 2));
  return markerPath;
}

test('恢复中断：主库损坏时用 undo 快照写回，并清理标记与残留 sidecar', t => {
  const root = temporaryRoot(t);
  const liveDb = path.join(root, 'workbuddy.db');
  const undoDir = path.join(root, '.shared-restore-undo-4242-1000');
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, 'workbuddy.db'), 'old-data');
  // 主库被覆盖到一半：既没有有效文件头，还残留一份旧 WAL。
  fs.writeFileSync(liveDb, 'half-overwritten');
  fs.writeFileSync(liveDb + '-wal', 'stale-wal');
  const markerPath = markerFixture(root, undoDir);
  assert.ok(readRestoreMarker(root), '标记必须可被读取');

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, true);
  assert.equal(readSqliteValue(liveDb), 'old-data', '必须恢复 undo 快照里的旧库');
  assert.equal(fs.existsSync(liveDb + '-wal'), false, 'undo 快照里没有的 sidecar 必须移除');
  assert.equal(fs.existsSync(markerPath), false, '恢复成功后必须删除标记');
  assert.equal(fs.existsSync(undoDir), false, '恢复成功后清理 undo 快照');
});

test('恢复中断：主库仍有效时只清标记，不覆盖当前数据', t => {
  const root = temporaryRoot(t);
  const liveDb = path.join(root, 'workbuddy.db');
  const undoDir = path.join(root, '.shared-restore-undo-4242-2000');
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, 'workbuddy.db'), 'old-data');
  writeSqliteDb(liveDb, 'current-data');
  const markerPath = markerFixture(root, undoDir);

  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'db-valid');
  assert.equal(readSqliteValue(liveDb), 'current-data', '有效主库不能被旧快照覆盖');
  assert.equal(fs.existsSync(markerPath), false, '标记必须清除');
});

test('恢复中断：没有标记时不做任何操作', t => {
  const root = temporaryRoot(t);
  const liveDb = path.join(root, 'workbuddy.db');
  fs.writeFileSync(liveDb, 'untouched');
  assert.equal(readRestoreMarker(root), null);
  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'no-marker');
  assert.equal(fs.readFileSync(liveDb, 'utf8'), 'untouched');
  assert.deepEqual(fs.readdirSync(root), ['workbuddy.db']);
});

test('恢复中断：undo 目录缺失时保留标记且不报错', t => {
  const root = temporaryRoot(t);
  const markerPath = markerFixture(root, path.join(root, '.shared-restore-undo-4242-3000'));
  const result = recoverInterruptedRestore(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'undo-missing');
  assert.ok(fs.existsSync(markerPath), '无法处理时标记必须保留');
});

test('meta.json 损坏时从共享池备份自动恢复并保留损坏文件', t => {
  const root = temporaryRoot(t);
  const backupDir = path.join(root, 'shared-pool-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, 'meta.json'), JSON.stringify({
    accounts: { u1: { uid: 'u1', nickname: '账号一' } },
    sharedSessionPool: { enabled: false },
  }, null, 2));
  fs.writeFileSync(path.join(root, 'meta.json'), Buffer.alloc(4096));

  const result = lib.recoverCorruptMetaFromBackup(root);
  assert.equal(result.recovered, true, '损坏文件应能用备份恢复');
  assert.ok(fs.existsSync(result.corruptCopy), '损坏的原文件要留存');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8')).accounts.u1.nickname, '账号一');
  assert.equal(lib.readSharedSessionPool(root).enabled, false);
  assert.equal(lib.recoverCorruptMetaFromBackup(root).recovered, false, '有效文件不会再次恢复');
});

test('meta.json 损坏且没有可用备份时不覆盖原文件', t => {
  const root = temporaryRoot(t);
  const damaged = Buffer.alloc(64);
  fs.writeFileSync(path.join(root, 'meta.json'), damaged);
  const result = lib.recoverCorruptMetaFromBackup(root);
  assert.equal(result.recovered, false);
  assert.deepEqual(fs.readFileSync(path.join(root, 'meta.json')), damaged);
});

test('目录树复制支持中文路径且保留层级', t => {
  const root = temporaryRoot(t);
  const src = path.join(root, 'projects', 'e-课程学习', '会话目录');
  fs.mkdirSync(path.join(src, 'tool-results'), { recursive: true });
  fs.writeFileSync(path.join(src, 'tool-results', '结果.txt'), '内容');
  const dst = path.join(root, '复制目标', '会话目录');
  copyTreeSync(src, dst);
  assert.equal(fs.readFileSync(path.join(dst, 'tool-results', '结果.txt'), 'utf8'), '内容');
});

// 公开口令派生的无密码信封可被任意构造：只能对会话归档放行，账号/快捷短语必须仍要密码。
function forgePasswordlessEnvelope(kind, payload) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(secureTransfer.PUBLIC_EXPORT_PASSWORD, salt, 32);
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  return JSON.stringify({
    wbsExport: 'WorkDaddy',
    version: 3,
    exportType: kind,
    createdAt: new Date().toISOString(),
    kdf: 'aes-256-gcm+scrypt',
    compression: 'gzip',
    protected: false,
    salt: salt.toString('base64'),
    data: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'),
  });
}

test('账号与快捷短语导出拒绝 protected:false 免密信封，仍强制密码', () => {
  const accounts = forgePasswordlessEnvelope('accounts', {
    exportType: 'WorkDaddy-accounts',
    accounts: [{ uid: 'uid-a', info: '{}' }],
  });
  assert.throws(
    () => secureTransfer.openEncryptedExport(accounts, 'accounts', '', 'workbuddy-cn'),
    /不支持无密码|需要密码/
  );
  assert.throws(
    () => secureTransfer.openEncryptedExport(accounts, 'accounts', 'anything', 'workbuddy-cn'),
    /不支持无密码|需要密码/,
    '带密码也不能把伪造的无密码账号包当成合法输入'
  );

  const phrases = forgePasswordlessEnvelope('quick-phrases', {
    exportType: 'WorkDaddy-quick-phrases',
    phrases: [{ text: '随便' }],
  });
  assert.throws(
    () => secureTransfer.openEncryptedExport(phrases, 'quick-phrases', '', 'workbuddy-cn'),
    /不支持无密码|需要密码/
  );

  // 正常有密码账号包仍按原逻辑校验密码。
  const locked = secureTransfer.createEncryptedExport('accounts', {
    exportType: 'WorkDaddy-accounts',
    accounts: [{ uid: 'uid-a', info: '{}' }],
  }, 'pw-123456');
  assert.throws(
    () => secureTransfer.openEncryptedExport(locked, 'accounts', '', 'workbuddy-cn'),
    /密码不能为空/
  );
  assert.equal(
    secureTransfer.openEncryptedExport(locked, 'accounts', 'pw-123456', 'workbuddy-cn').accounts.length,
    1
  );
});

test('会话导入保留无密码能力，旧版兼容导出与其它类型禁止无密码', () => {
  const payload = { exportType: 'WorkDaddy-sessions', sessions: [] };
  const text = secureTransfer.createEncryptedExport('sessions', payload, '', undefined, { passwordless: true });
  assert.equal(JSON.parse(text).protected, false);
  assert.equal(secureTransfer.openEncryptedExport(text, 'sessions', '', 'workbuddy-cn').sessions.length, 0);

  assert.throws(
    () => secureTransfer.createLegacyEncryptedExport('sessions', payload, '', undefined, { passwordless: true }),
    /不允许无密码/
  );
  assert.throws(
    () => secureTransfer.createEncryptedExport('accounts', {
      exportType: 'WorkDaddy-accounts',
      accounts: [],
    }, '', undefined, { passwordless: true }),
    /不允许无密码/
  );
});

test('自动同步工作区目标与规则匹配忽略 Windows 路径大小写', t => {
  const root = temporaryRoot(t);
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-default'] });
  lib.setAutoCopyTargets(root, { scope: 'workspace', key: 'D:\\Proj\\', uids: ['uid-b'] });
  let config = lib.readAutoCopyConfig(root);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { workspace: 'd:/proj' }), ['uid-b'],
    '大小写不同的工作区必须命中显式规则，不能回落 targets.default');
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'd:/PROJ' }), true);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-default', { workspace: 'd:/proj' }), false);

  // 再写另一份大小写拼写只更新同一条规则，不产生重复键。
  lib.setAutoCopyTargets(root, { scope: 'workspace', key: 'd:/proj', uids: ['uid-c'] });
  config = lib.readAutoCopyConfig(root);
  assert.deepEqual(Object.keys(config.targets.workspaces), ['D:/Proj']);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { workspace: 'D:\\PROJ' }), ['uid-c']);

  lib.setAutoCopyTargets(root, { scope: 'workspace', key: 'D:\\PROJ', clear: true });
  config = lib.readAutoCopyConfig(root);
  assert.deepEqual(Object.keys(config.targets.workspaces), []);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { workspace: 'd:/proj' }), ['uid-default']);

  lib.setAutoCopyRule(root, { uid: 'uid-a', kind: 'workspace', key: 'D:\\Work\\Proj', enabled: true });
  let rules = lib.getAutoCopyRules(root, 'uid-a');
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-1', cwd: 'd:/work/proj' }), true);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-2', cwd: 'd:/other' }), false);
  lib.setAutoCopyRule(root, { uid: 'uid-a', kind: 'workspace', key: 'd:/WORK/proj', enabled: false });
  rules = lib.getAutoCopyRules(root, 'uid-a');
  assert.deepEqual(rules.workspaces, []);
});

test('writeMeta 成功后维护 last-good，恢复按 mtime 选最新候选并失效配置缓存', t => {
  const root = temporaryRoot(t);
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] });
  const metaPath = path.join(root, 'meta.json');
  const lastGood = path.join(root, 'meta.json.last-good');
  assert.ok(fs.existsSync(lastGood), '成功写入后要维护 meta.json.last-good');
  assert.deepEqual(JSON.parse(fs.readFileSync(lastGood, 'utf8')).autoCopy.targets.default, ['uid-a']);
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-b'] });
  assert.deepEqual(JSON.parse(fs.readFileSync(lastGood, 'utf8')).autoCopy.targets.default, ['uid-b'],
    'last-good 随最新成功写入更新');

  // 让共享池备份更旧：恢复必须选 mtime 更新的 last-good。
  const backupDir = path.join(root, 'shared-pool-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupMeta = path.join(backupDir, 'meta.json');
  fs.writeFileSync(backupMeta, JSON.stringify({ accounts: {}, autoCopy: { targets: { default: ['uid-old'] } } }, null, 2));
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(backupMeta, oldTime, oldTime);
  fs.utimesSync(lastGood, new Date(), new Date());

  const cachedStat = fs.statSync(metaPath);
  assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-b'], '先建立旧配置缓存');
  fs.writeFileSync(metaPath, Buffer.alloc(256));
  const recovered = lib.recoverCorruptMetaFromBackup(root);
  assert.equal(recovered.recovered, true);
  assert.equal(path.resolve(String(recovered.from)), path.resolve(lastGood), '按 mtime 取最新候选');
  assert.deepEqual(JSON.parse(fs.readFileSync(metaPath, 'utf8')).autoCopy.targets.default, ['uid-b']);

  // 模拟粗粒度文件系统：恢复后 mtime/size 仍命中旧缓存指纹，也必须读到恢复后的值。
  const originalStatSync = fs.statSync;
  fs.statSync = function patchedStatSync(target, ...args) {
    if (path.resolve(String(target)) === path.resolve(metaPath)) {
      return { mtimeMs: cachedStat.mtimeMs, size: cachedStat.size };
    }
    return originalStatSync.call(fs, target, ...args);
  };
  try {
    assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-b'], '恢复后必须失效自动同步配置缓存');
  } finally {
    fs.statSync = originalStatSync;
  }
});

test('meta.json 读取权限/I-O 错误不当成损坏，也不覆盖原文件', t => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  fs.mkdirSync(metaPath);
  const lastGood = path.join(root, 'meta.json.last-good');
  fs.writeFileSync(lastGood, JSON.stringify({ accounts: { u1: { uid: 'u1' } } }, null, 2));
  const result = lib.recoverCorruptMetaFromBackup(root);
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'unreadable');
  assert.equal(fs.statSync(metaPath).isDirectory(), true, '读不了的路径不能被备份覆盖');
  assert.equal(fs.existsSync(lastGood), true);
});

test('自动同步目标/规则拒绝原型链保留键且普通会话 id 行为不变', t => {
  const root = temporaryRoot(t);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(
      () => lib.setAutoCopyRule(root, { uid: 'uid-a', kind: 'session', key, enabled: true }),
      /无效的自动复制规则标识/
    );
    assert.throws(
      () => lib.setAutoCopyTargets(root, { scope: 'session', key, uids: ['uid-b'] }),
      /无效的会话同步规则标识/
    );
  }
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.throws(
    () => lib.setAutoCopyTargets(root, { scope: 'workspace', key: '__proto__', uids: ['uid-b'] }),
    /无效的工作区路径/
  );

  lib.setAutoCopyRule(root, { uid: 'uid-a', kind: 'session', key: 'session-normal', enabled: true });
  const rule = lib.getAutoCopySession(root, 'uid-a', 'session-normal');
  assert.ok(rule.lineageId);
  assert.equal(rule.enabled, true);
  assert.deepEqual(lib.getAutoCopyRules(root, 'uid-a').sessionIds, ['session-normal']);

  const config = { targets: { default: ['uid-default'], sessions: {}, workspaces: {} } };
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { lineageId: 'constructor' }), ['uid-default']);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { workspace: 'constructor' }), ['uid-default']);
  assert.deepEqual(lib.getAutoCopySession(root, '__proto__', 'constructor'), { lineageId: null, enabled: false });
});

test('中文项目目录跨目录隔离搬移成功且重试幂等', t => {
  const root = temporaryRoot(t);
  const dataRoot = path.join(root, 'data');
  const id = '77789cda-6b5d-4949-8772-93999a0815f3';
  const projectDir = path.join(dataRoot, 'projects', 'e-课程学习');
  fs.mkdirSync(path.join(projectDir, id, 'tool-results'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, id, 'tool-results', '结果.txt'), '附件');
  fs.writeFileSync(path.join(projectDir, id + '.jsonl'), '{"type":"message"}\n');
  const dest = path.join(root, 'quarantine', 'op1', id);

  const moved = quarantine.quarantineSessionFiles(dataRoot, id, dest);
  assert.ok(moved.some((relative) => relative.includes('e-课程学习')), '隔离路径要保留中文项目目录');
  assert.equal(fs.existsSync(path.join(projectDir, id + '.jsonl')), false);
  assert.equal(fs.readFileSync(path.join(dest, 'projects', 'e-课程学习', id + '.jsonl'), 'utf8'), '{"type":"message"}\n');

  // 模拟上次搬移后源文件残留：再次调用不应因目标已存在而失败。
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, id + '.jsonl'), '{"type":"message"}\n');
  const again = quarantine.quarantineSessionFiles(dataRoot, id, dest);
  assert.ok(again.length >= 1);
  assert.equal(fs.existsSync(path.join(projectDir, id + '.jsonl')), false);
});

// —— 共享池第二层：跨 lineage 的逻辑同一性 ——
// 共享池把多个账号的会话并到同一个账号后，同一次执行的三份副本会一起显示。
// 它们来自三条互不相干的 lineage，第一层永远比不到一起，只能靠
// 「同空间 + 同标题 + 同定时任务 + 创建时间相距不超过一分钟」把副本认出来。
function logicalRow(id, options = {}) {
  return {
    id,
    user_id: options.uid || 'user-1',
    updated_at: options.updatedAt || 100,
    created_at: options.createdAt || 0,
    deleted_at: null,
    space_id: options.spaceId === undefined ? 'space-1' : options.spaceId,
    title: options.title === undefined ? '希音违规预警定时巡查' : options.title,
    custom_title: options.customTitle || null,
    session_settings: options.sessionSettings || null,
  };
}

function logicalPlan(rows, fingerprints, extra = {}) {
  const fingerprintById = new Map(fingerprints);
  return planSharedPoolDedupe(Object.assign({
    config: { sessions: {} },
    rows,
    messageIds: new Set(rows.map((row) => row.id)),
    sizeById: new Map(rows.map((row) => [row.id, 10])),
    messageFingerprintById: fingerprintById,
    currentUid: 'user-1',
  }, extra));
}

test('共享池跨 lineage：同空间同标题同任务且创建时间相近的副本合并成一条', () => {
  const rows = [
    logicalRow('copy-a', { createdAt: 1000, updatedAt: 300 }),
    logicalRow('copy-b', { createdAt: 1000, updatedAt: 200 }),
    logicalRow('copy-c', { createdAt: 30000, updatedAt: 100 }),
  ];
  const plan = logicalPlan(rows, [['copy-a', 'same'], ['copy-b', 'same'], ['copy-c', 'same']]);
  assert.deepEqual(memberIds(plan.keep), ['copy-a']);
  assert.deepEqual(memberIds(plan.remove), ['copy-b', 'copy-c']);
  assert.deepEqual(plan.conflicts, []);
});

test('共享池跨 lineage：创建时间超过一分钟窗口的两次执行不会合并', () => {
  const rows = [
    logicalRow('run-1', { createdAt: 1000 }),
    logicalRow('run-2', { createdAt: 1000 + LOGICAL_CLUSTER_WINDOW_MS + 1 }),
  ];
  const plan = logicalPlan(rows, [['run-1', 'same'], ['run-2', 'same']]);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.keep, []);
});

test('共享池跨 lineage：内容指纹不同或缺失时整组保留并记为冲突', () => {
  const different = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000 }),
    logicalRow('copy-b', { createdAt: 1000 }),
  ], [['copy-a', 'fp-1'], ['copy-b', 'fp-2']]);
  assert.deepEqual(different.remove, []);
  assert.equal(different.conflicts.length, 1);
  assert.equal(different.conflicts[0].reason, 'different-message-content');

  const missing = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000 }),
    logicalRow('copy-b', { createdAt: 1000 }),
  ], [['copy-a', 'fp-1']]);
  assert.deepEqual(missing.remove, []);
  assert.equal(missing.conflicts[0].reason, 'missing-message-fingerprint');
});

test('共享池跨 lineage：不同空间、不同定时任务或空标题都不合并', () => {
  const otherSpace = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000, spaceId: 'space-1' }),
    logicalRow('copy-b', { createdAt: 1000, spaceId: 'space-2' }),
  ], [['copy-a', 'same'], ['copy-b', 'same']]);
  assert.deepEqual(otherSpace.remove, []);

  const otherAutomation = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000, sessionSettings: { conversationTags: { automationId: 'auto-1' } } }),
    logicalRow('copy-b', { createdAt: 1000, sessionSettings: { conversationTags: { automationId: 'auto-2' } } }),
  ], [['copy-a', 'same'], ['copy-b', 'same']]);
  assert.deepEqual(otherAutomation.remove, []);

  const untitled = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000, title: '' }),
    logicalRow('copy-b', { createdAt: 1000, title: '' }),
  ], [['copy-a', 'same'], ['copy-b', 'same']]);
  assert.deepEqual(untitled.remove, []);
});

test('共享池分叉副本只在内容与同源副本不同时豁免合并', () => {
  const config = {
    sessions: {
      lineage1: {
        members: [
          { id: 'session-a', uid: 'user-1' },
          { id: 'session-b', uid: 'user-1', branchCopy: true },
        ],
      },
    },
  };
  const rows = [
    logicalRow('session-a', { createdAt: 1000, updatedAt: 300 }),
    logicalRow('session-b', { createdAt: 1000, updatedAt: 100 }),
  ];
  const sameContent = logicalPlan(rows, [['session-a', 'same'], ['session-b', 'same']], { config });
  assert.deepEqual(memberIds(sameContent.remove), ['session-b']);
  assert.deepEqual(sameContent.branches, []);

  const forkContent = logicalPlan(rows, [['session-a', 'same'], ['session-b', 'fork']], { config });
  assert.deepEqual(forkContent.remove, []);
  assert.deepEqual(memberIds(forkContent.branches), ['session-b']);
  assert.deepEqual(memberIds(forkContent.detach), ['session-b']);
});

test('共享池指纹候选包含跨 lineage 的逻辑副本', () => {
  const rows = [
    logicalRow('copy-a', { createdAt: 1000 }),
    logicalRow('copy-b', { createdAt: 1000 }),
    logicalRow('single', { createdAt: 1000 + LOGICAL_CLUSTER_WINDOW_MS + 1 }),
  ];
  const targets = sharedPoolFingerprintTargets({ sessions: {} }, rows);
  assert.deepEqual(targets.candidateIds.slice().sort(), ['copy-a', 'copy-b']);
  assert.deepEqual(targets.membersById.get('copy-a'), []);
});

test('共享池读取标题与定时任务 id：空标题回退到 title，session_settings 允许缺省', () => {
  assert.equal(sessionTitleOf({ custom_title: '自定义', title: '原标题' }), '自定义');
  assert.equal(sessionTitleOf({ custom_title: '', title: '原标题' }), '原标题');
  assert.equal(sessionTitleOf({}), '');
  assert.equal(sessionAutomationIdOf({ session_settings: { conversationTags: { automationId: 'auto-1' } } }), 'auto-1');
  assert.equal(sessionAutomationIdOf({ session_settings: '{"conversationTags":{"automationId":"auto-2"}}' }), 'auto-2');
  assert.equal(sessionAutomationIdOf({ session_settings: 'not json' }), '');
  assert.equal(sessionAutomationIdOf({}), '');
});

test('共享池跨 lineage：老库缺 space_id / session_settings 列时第二层自动跳过', () => {
  const rows = ['copy-a', 'copy-b'].map((id) => Object.assign(logicalRow(id, { createdAt: 1000 }), {
    space_id: undefined,
    session_settings: undefined,
  }));
  const plan = logicalPlan(rows, [['copy-a', 'same'], ['copy-b', 'same']]);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.keep, []);
  // 缺列时也不能把它们当逻辑副本，否则会白读正文
  assert.deepEqual(sharedPoolFingerprintTargets({ sessions: {} }, rows).candidateIds, []);
});

test('共享池跨 lineage：空 space_id 与 created_at 为 0 的行不进第二层', () => {
  const emptySpace = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000, spaceId: '' }),
    logicalRow('copy-b', { createdAt: 1000, spaceId: '' }),
  ], [['copy-a', 'same'], ['copy-b', 'same']]);
  assert.deepEqual(emptySpace.remove, []);

  const zeroCreated = logicalPlan([
    logicalRow('copy-a', { createdAt: 0 }),
    logicalRow('copy-b', { createdAt: 0 }),
  ], [['copy-a', 'same'], ['copy-b', 'same']]);
  assert.deepEqual(zeroCreated.remove, []);
});

test('共享池跨 lineage：按簇首时间差切簇，50 秒一条的执行不会无限串联', () => {
  const offsets = [0, 50, 100, 150];
  const rows = offsets.map((seconds, index) => logicalRow('step-' + index, {
    createdAt: 1000 + seconds * 1000,
    updatedAt: 400 - index * 100,
  }));
  const plan = logicalPlan(rows, rows.map((row) => [row.id, 'same']));
  assert.deepEqual(memberIds(plan.keep), ['step-0', 'step-2']);
  assert.deepEqual(memberIds(plan.remove), ['step-1', 'step-3']);
});

test('共享池跨 lineage：第一层保留项作为第二层锚点，只清同簇孤行且 keep 与 remove 互斥', () => {
  const config = {
    sessions: {
      lineage1: {
        members: [
          { id: 'session-a', uid: 'user-1' },
          { id: 'session-b', uid: 'user-1' },
        ],
      },
      // 同一次执行的第三份落在另一条独立 lineage 里，第一层比不到
      lineage2: { members: [{ id: 'session-d', uid: 'user-2' }] },
    },
  };
  const rows = [
    logicalRow('session-a', { createdAt: 1000, updatedAt: 300 }),
    logicalRow('session-b', { createdAt: 1000, updatedAt: 100 }),
    // 更新时间更高：不能把第一层的保留项挤进 remove
    logicalRow('session-d', { createdAt: 1000, updatedAt: 400, uid: 'user-2' }),
  ];
  const plan = logicalPlan(rows, [['session-a', 'same'], ['session-b', 'same'], ['session-d', 'same']], { config });
  assert.deepEqual(memberIds(plan.keep), ['session-a'], '锚点原样保留，不被更新时间更高的孤行替换');
  assert.deepEqual(memberIds(plan.remove).sort(), ['session-b', 'session-d'], '孤行也能被同簇锚点识别并删除');
  assert.deepEqual(plan.detach.filter((item) => item.id === 'session-d').map((item) => item.lineageId), ['lineage2']);
  const keepIds = plan.keep.map((item) => item.id);
  const removeIds = plan.remove.map((item) => item.id);
  assert.deepEqual(keepIds.filter((id) => removeIds.indexOf(id) >= 0), []);

  // 孤行内容与锚点不一致时整组保留，不能删
  const mismatch = logicalPlan(rows, [['session-a', 'same'], ['session-b', 'same'], ['session-d', 'fork']], { config });
  assert.deepEqual(memberIds(mismatch.keep), ['session-a']);
  assert.deepEqual(memberIds(mismatch.remove), ['session-b']);
  assert.equal(mismatch.conflicts.length, 1);
});

test('共享池跨 lineage：同一会话挂在多条 lineage 上时逐一 detach', () => {
  const members = [
    { id: 'shared-a', uid: 'user-1' },
    { id: 'shared-b', uid: 'user-1' },
  ];
  const config = { sessions: { lineage1: { members }, lineage2: { members } } };
  const rows = [
    logicalRow('shared-a', { createdAt: 1000, updatedAt: 300 }),
    logicalRow('shared-b', { createdAt: 1000, updatedAt: 100 }),
  ];
  const plan = logicalPlan(rows, [['shared-a', 'same'], ['shared-b', 'same']], { config });
  assert.deepEqual(memberIds(plan.remove), ['shared-b']);
  const lineages = plan.detach.filter((item) => item.id === 'shared-b').map((item) => item.lineageId).sort();
  assert.deepEqual(lineages, ['lineage1', 'lineage2']);
});

test('共享池分叉副本：刚分叉、还没有新消息时不会被当成冗余删除', () => {
  const config = {
    sessions: {
      lineage1: {
        members: [
          { id: 'origin', uid: 'user-1' },
          { id: 'fork', uid: 'user-1', branchCopy: true },
        ],
      },
    },
  };
  const rows = [
    logicalRow('origin', { createdAt: 1000 }),
    // 一小时后从原会话分叉，此时正文与原文一致
    logicalRow('fork', { createdAt: 1000 + 60 * 60 * 1000 }),
  ];
  const plan = logicalPlan(rows, [['origin', 'same'], ['fork', 'same']], { config });
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(memberIds(plan.branches), ['fork']);
  assert.deepEqual(memberIds(plan.detach), ['fork']);
});

test('共享池跨 lineage：第二层冲突只记录，不脱离 lineage', () => {
  const plan = logicalPlan([
    logicalRow('copy-a', { createdAt: 1000 }),
    logicalRow('copy-b', { createdAt: 1000 }),
  ], [['copy-a', 'fp-1'], ['copy-b', 'fp-2']]);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.branches, []);
  assert.deepEqual(plan.detach, []);
});
