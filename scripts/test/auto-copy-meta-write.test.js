'use strict';

// 复制成功时「挂成员 + 写映射」必须一次落盘。原来是两个独立函数各读改写一次
// meta.json：中间被杀会留下「有成员无映射」的持久态，面板把这条会话显示成
// 未同步，直到下一次同步计划重算才自愈。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const lib = require('../lib.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-meta-write-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  lib.ensureDirs(root);
  const lineageId = lib.ensureAutoCopySession(root, 'uid-a', 'session-1', { enabled: true });
  assert.ok(lineageId, 'lineage 必须建出来');
  return { root, lineageId };
}

function countRenames(run) {
  const original = fs.renameSync;
  let renames = 0;
  fs.renameSync = (...args) => { renames++; return original.apply(fs, args); };
  try {
    const value = run();
    if (value && typeof value.then === 'function') {
      return value.finally(() => { fs.renameSync = original; }).then((result) => ({ result, renames }));
    }
    return Promise.resolve({ result: value, renames });
  } finally {
    // 同步路径在 finally 里恢复；异步路径由上面的 finally 恢复。
    if (!(run && run.constructor && run.constructor.name === 'AsyncFunction')) fs.renameSync = original;
  }
}

// meta.json 的读盘次数与写盘次数：直接写入路径与新同步路径都靠它计数。
function countMetaIo(root, run) {
  const metaPath = path.resolve(path.join(root, 'meta.json'));
  const originalRead = fs.readFileSync;
  const originalRename = fs.renameSync;
  let reads = 0;
  let renames = 0;
  fs.readFileSync = function patchedReadFileSync(target, ...args) {
    if (typeof target === 'string' && path.resolve(target) === metaPath) reads++;
    return originalRead.call(fs, target, ...args);
  };
  fs.renameSync = (...args) => { renames++; return originalRename.apply(fs, args); };
  try {
    return { result: run(), reads, renames };
  } finally {
    fs.readFileSync = originalRead;
    fs.renameSync = originalRename;
  }
}

function autoCopyFixture(t, members, duplicates) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-meta-normalize-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const autoCopy = {
    version: 2,
    allSessions: true,
    mode: 'session',
    modeChosen: true,
    targets: { default: null, workspaces: {}, sessions: {} },
    sessions: {
      'lineage-dup': { enabled: true, createdAt: 1, members },
    },
    sessionIndex: { 'uid-a': { 'sess-1': 'lineage-dup', 'sess-2': 'lineage-dup' } },
    workspaces: {},
    copies: {},
  };
  if (duplicates !== undefined) autoCopy.duplicates = duplicates;
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy }, null, 2));
  return root;
}

test('挂成员与写映射只落一次盘', async (t) => {
  const { root, lineageId } = fixture(t);
  const { renames, result } = await countRenames(() => lib.setAutoCopySessionMemberAndMapping(
    root, lineageId, 'uid-b', 'copy-1',
    { targetId: 'copy-1', status: 'copied', failedFiles: 0 }
  ));
  assert.equal(renames, 1, '一次调用只能替换 meta.json 一次');
  assert.equal(result.memberAdded, true);
  assert.ok(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b').includes('copy-1'), '成员要挂上');
  const mapping = lib.getAutoCopyMapping(root, lineageId, 'uid-b');
  assert.equal(mapping && mapping.status, 'copied', '映射要一起写进去');
  assert.equal(mapping.targetId, 'copy-1');
});

test('写盘失败时成员与映射都不落盘，重试一次同时出现', async (t) => {
  const { root, lineageId } = fixture(t);
  const original = fs.renameSync;
  fs.renameSync = () => { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; };
  try {
    assert.throws(() => lib.setAutoCopySessionMemberAndMapping(
      root, lineageId, 'uid-b', 'copy-2', { targetId: 'copy-2', status: 'copied' }
    ), /EACCES/);
  } finally {
    fs.renameSync = original;
  }
  // 磁盘停在上一份完整快照：不能出现「成员在、映射不在」的半套。
  assert.deepEqual(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b'), []);
  assert.equal(lib.getAutoCopyMapping(root, lineageId, 'uid-b'), null);
  lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-2', { targetId: 'copy-2', status: 'copied' });
  assert.ok(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b').includes('copy-2'));
  assert.equal(lib.getAutoCopyMapping(root, lineageId, 'uid-b').status, 'copied');
});

test('重复写同一条会话不产生重复成员', async (t) => {
  const { root, lineageId } = fixture(t);
  for (let index = 0; index < 3; index++) {
    lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-3', { targetId: 'copy-3', status: 'copied' });
  }
  const members = lib.getAutoCopySessionMembers(root, lineageId, 'uid-b');
  assert.deepEqual(members, ['copy-3'], '同一账号同一条会话只能有一个成员');
});

test('lineage 不存在时仍然写映射，与原两个函数串联的行为一致', async (t) => {
  const { root } = fixture(t);
  const result = lib.setAutoCopySessionMemberAndMapping(
    root, 'missing-lineage', 'uid-b', 'copy-4', { targetId: 'copy-4', status: 'copied' }
  );
  assert.equal(result.memberAdded, false, '没有 lineage 就挂不上成员');
  const mapping = lib.getAutoCopyMapping(root, 'missing-lineage', 'uid-b');
  assert.equal(mapping && mapping.targetId, 'copy-4', '映射照写，否则面板永远显示未同步');
});

test('同步读改写只读盘解析一次，writeMeta 不再二次 readMeta', (t) => {
  const { root, lineageId } = fixture(t);
  const { result, reads, renames } = countMetaIo(root, () => lib.setAutoCopySessionMemberAndMapping(
    root, lineageId, 'uid-b', 'copy-single-parse',
    { targetId: 'copy-single-parse', status: 'copied' }
  ));
  assert.equal(reads, 1, 'mutateAutoCopyConfig 只解析一次 meta.json');
  assert.equal(renames, 1, '仍然只做一次原子替换');
  assert.equal(result.memberAdded, true);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.ok(saved.autoCopy.sessions[lineageId].members.some((member) => member.uid === 'uid-b' && member.id === 'copy-single-parse'));
  assert.equal(saved.autoCopy.copies[JSON.stringify([lineageId, 'uid-b'])].status, 'copied');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'meta.json.last-good'), 'utf8')).autoCopy.copies,
    saved.autoCopy.copies, 'last-good 维护保持不变');
});

test('meta.json 损坏时同步读改写仍抛错且不覆盖原文件', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-meta-corrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metaPath = path.join(root, 'meta.json');
  const damaged = '{"accounts":';
  fs.writeFileSync(metaPath, damaged);
  assert.throws(() => lib.setAutoCopySessionMemberAndMapping(
    root, 'lineage-1', 'uid-b', 'copy-x', { targetId: 'copy-x', status: 'copied' }
  ), (error) => {
    assert.equal(error.code, 'EINVALIDMETA');
    assert.equal(error.path, metaPath);
    return true;
  });
  assert.equal(fs.readFileSync(metaPath, 'utf8'), damaged);
  assert.deepEqual(fs.readdirSync(root), ['meta.json']);
});

test('normalizeAutoCopyLineages 无重复变化时不额外解析或写盘', (t) => {
  const members = [
    { uid: 'uid-a', id: 'sess-1' },
    { uid: 'uid-a', id: 'sess-2' },
  ];
  const expected = [{ lineageId: 'lineage-dup', uid: 'uid-a', id: 'sess-2' }];
  const root = autoCopyFixture(t, members, expected);
  const warm = lib.readAutoCopyConfig(root);
  assert.deepEqual(warm.duplicates, expected, '缓存值带上 duplicates 供 normalize 判断');
  const warmIo = countMetaIo(root, () => lib.normalizeAutoCopyLineages(root));
  assert.equal(warmIo.result, false, '重复项无变化返回 false');
  assert.equal(warmIo.reads, 0, '命中缓存时不再读盘解析');
  assert.equal(warmIo.renames, 0, '无变化不写盘');

  lib.invalidateAutoCopyConfigCache(root);
  const coldIo = countMetaIo(root, () => lib.normalizeAutoCopyLineages(root));
  assert.equal(coldIo.result, false);
  assert.equal(coldIo.reads, 1, '冷缓存只允许 readAutoCopyConfig 自己解析一次');
  assert.equal(coldIo.renames, 0, '冷缓存无变化同样不写盘');
});

test('normalizeAutoCopyLineages 无重复 lineage 时不重写', (t) => {
  const root = autoCopyFixture(t, [{ uid: 'uid-a', id: 'sess-1' }]);
  lib.readAutoCopyConfig(root);
  const io = countMetaIo(root, () => lib.normalizeAutoCopyLineages(root));
  assert.equal(io.result, false);
  assert.equal(io.reads, 0);
  assert.equal(io.renames, 0);
});

test('normalizeAutoCopyLineages 发现重复项变化时写盘并失效缓存', (t) => {
  const members = [
    { uid: 'uid-a', id: 'sess-1' },
    { uid: 'uid-a', id: 'sess-2' },
  ];
  const root = autoCopyFixture(t, members, []);
  const io = countMetaIo(root, () => lib.normalizeAutoCopyLineages(root));
  assert.equal(io.result, true, '重复项变化必须报告已修正');
  assert.equal(io.renames, 1, '有变化走既有原子写入');
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.deepEqual(saved.autoCopy.duplicates, [{ lineageId: 'lineage-dup', uid: 'uid-a', id: 'sess-2' }]);
  assert.deepEqual(lib.readAutoCopyConfig(root).duplicates, saved.autoCopy.duplicates,
    '写入后缓存失效并能读到新的 duplicates');
  assert.equal(lib.normalizeAutoCopyLineages(root), false, '再次正常化无变化');
});
