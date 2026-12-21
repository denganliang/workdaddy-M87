'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const sessionSync = require('../session-sync');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-incremental-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function record(sessionId, role, content) {
  return JSON.stringify({ type: 'message', sessionId, message: { role, content } }) + '\n';
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function snap(root, id) {
  return sessionSync.readSnapshotAsync(root, id, ['source', 'target'], null);
}

async function initialCopy(t) {
  const root = tempRoot(t);
  const transcriptFile = path.join(root, 'projects', 'p1', 'source.jsonl');
  writeFile(transcriptFile, record('source', 'user', 'hello') + record('source', 'assistant', 'hi there'));
  const backupRoot = path.join(root, 'backups');
  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  const result = await sessionSync.applySnapshotAsync(source, target, { backupRoot });
  assert.equal(result.copied, 1);
  const targetFile = path.join(root, 'projects', 'p1', 'target.jsonl');
  assert.equal(fs.existsSync(targetFile), true);
  return { root, transcriptFile, targetFile, backupRoot };
}

test('长会话追加记录时只写增量字节且不复制整份备份', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  const beforeSize = fs.statSync(targetFile).size;
  const appended = record('source', 'user', 'x'.repeat(200 * 1024));
  fs.appendFileSync(transcriptFile, appended);

  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  const progress = [];
  let journalSnapshot = null;
  const result = await sessionSync.applySnapshotAsync(source, target, {
    backupRoot,
    onProgress: (event) => progress.push(event),
    commit: async () => {
      const dirs = fs.readdirSync(backupRoot).filter((name) => name.startsWith('sync-'));
      assert.equal(dirs.length, 1);
      const backup = path.join(backupRoot, dirs[0]);
      assert.equal(fs.existsSync(path.join(backup, 'files')), false, '追加同步不应复制旧文件整份备份');
      journalSnapshot = JSON.parse(fs.readFileSync(path.join(backup, 'journal.json'), 'utf8'));
    },
  });

  const afterSize = fs.statSync(targetFile).size;
  const delta = Buffer.byteLength(appended);
  assert.equal(afterSize, beforeSize + delta);
  assert.equal(result.copiedBytes, delta, '实际复制字节应为追加的增量');
  assert.equal(progress.length, 1);
  assert.equal(progress[0].bytes, delta, '进度事件也只应报告增量字节');
  assert.ok(journalSnapshot);
  assert.equal(journalSnapshot.changes.length, 1);
  assert.equal(journalSnapshot.changes[0].appendFrom, beforeSize);
  assert.equal(journalSnapshot.files.length, 0, '追加变更不需要整份备份条目');
  assert.equal(fs.readdirSync(backupRoot).length, 0, '提交后备份目录应清理');

  const lines = fs.readFileSync(targetFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].sessionId, 'target');
  assert.equal(lines[2].sessionId, 'target', '追加的记录同样要改绑为目标账号标识');
  assert.equal(lines[2].message.content, 'x'.repeat(200 * 1024));
  const sourceNow = await snap(root, 'source');
  const targetNow = await snap(root, 'target');
  assert.equal(sessionSync.compareSnapshots(sourceNow, targetNow).kind, 'equal');
});

test('旧目标不是新内容前缀时回退整文件重写', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  // 源追加一行，同时目标文件被插入空白导致字节前缀不匹配；语义记录仍是前缀。
  const appended = record('source', 'assistant', 'next');
  fs.appendFileSync(transcriptFile, appended);
  fs.appendFileSync(targetFile, '\n');

  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  const progress = [];
  let fullRewriteBackupFiles = 0;
  const result = await sessionSync.applySnapshotAsync(source, target, {
    backupRoot,
    onProgress: (event) => progress.push(event),
    commit: async () => {
      const dirs = fs.readdirSync(backupRoot).filter((name) => name.startsWith('sync-'));
      const backup = path.join(backupRoot, dirs[0]);
      if (fs.existsSync(path.join(backup, 'files'))) {
        fullRewriteBackupFiles = fs.readdirSync(path.join(backup, 'files'), { recursive: true }).length;
      }
    },
  });
  const expected = record('target', 'user', 'hello') +
    record('target', 'assistant', 'hi there') + record('target', 'assistant', 'next');
  assert.equal(fs.readFileSync(targetFile, 'utf8'), expected);
  assert.equal(result.copiedBytes, Buffer.byteLength(expected), '回退整文件重写时按整份大小计数');
  assert.equal(progress[0].bytes, Buffer.byteLength(expected));
  assert.ok(fullRewriteBackupFiles > 0, '回退路径需要保留旧文件的整份备份');
});

test('源中段内容变化使记录前缀失效时回退整文件重写', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  fs.writeFileSync(transcriptFile, record('source', 'user', 'edited') + record('source', 'assistant', 'hi there'));
  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  const result = await sessionSync.applySnapshotAsync(source, target, { backupRoot });
  const expected = record('target', 'user', 'edited') + record('target', 'assistant', 'hi there');
  assert.equal(fs.readFileSync(targetFile, 'utf8'), expected);
  assert.equal(result.copiedBytes, Buffer.byteLength(expected));
});

test('提交失败时追加变更按旧内容前缀截断回滚', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  const original = fs.readFileSync(targetFile);
  fs.appendFileSync(transcriptFile, record('source', 'assistant', 'appended before failure'));

  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  await assert.rejects(
    () => sessionSync.applySnapshotAsync(source, target, {
      backupRoot,
      commit: async () => { throw new Error('commit boom'); },
    }),
    /commit boom/
  );
  assert.deepEqual(fs.readFileSync(targetFile), original, '回滚后目标文件必须恢复为追加前内容');
  assert.equal(fs.readdirSync(backupRoot).length, 0, '成功回滚后备份目录应清理');
  const targetNow = await snap(root, 'target');
  assert.equal(targetNow.files.get(targetNow.transcriptKey).hash, sha256(original));
});

test('启动恢复会把崩溃残留的半截追加截断回旧长度', async (t) => {
  const { root, targetFile, backupRoot } = await initialCopy(t);
  const original = fs.readFileSync(targetFile);
  fs.appendFileSync(targetFile, '{"type":"message","partial":true');
  const oldStat = fs.statSync(targetFile);
  const backup = path.join(backupRoot, 'sync-crashed');
  fs.mkdirSync(backup, { recursive: true });
  fs.writeFileSync(path.join(backup, 'journal.json'), JSON.stringify({
    version: 1, sourceId: 'source', targetId: 'target', status: 'prepared',
    files: [],
    changes: [{
      relative: 'projects/p1/target.jsonl',
      hash: 'deadbeef',
      appendFrom: original.length,
      oldHash: sha256(original),
      oldMode: oldStat.mode & 0o777,
      oldMtimeMs: oldStat.mtimeMs,
    }],
  }));

  const result = sessionSync.recoverSyncBackups(backupRoot, { targetRoot: root });
  assert.deepEqual(result, { recovered: 1, retained: 0, failed: 0 });
  assert.deepEqual(fs.readFileSync(targetFile), original);
  assert.equal(fs.readdirSync(backupRoot).length, 0, '恢复完成后清理备份目录');
});

test('发布后官方客户端再追加内容时回滚不截断并保留备份', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  const original = fs.readFileSync(targetFile);
  fs.appendFileSync(transcriptFile, record('source', 'assistant', 'from sync'));
  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  const official = record('target', 'assistant', 'official later');
  await assert.rejects(
    () => sessionSync.applySnapshotAsync(source, target, {
      backupRoot,
      commit: async () => {
        fs.appendFileSync(targetFile, official);
        throw new Error('commit failed after official append');
      },
    }),
    /commit failed after official append/
  );
  const expected = Buffer.concat([
    original,
    Buffer.from(record('target', 'assistant', 'from sync')),
    Buffer.from(official),
  ]);
  assert.deepEqual(fs.readFileSync(targetFile), expected, '官方追加的字节不能被截断');
  const backups = fs.readdirSync(backupRoot);
  assert.equal(backups.length, 1, '不能删除仍在恢复窗口的备份');
  const journal = JSON.parse(fs.readFileSync(path.join(backupRoot, backups[0], 'journal.json'), 'utf8'));
  assert.equal(journal.status, 'recovery-needed');
});

test('提交后落盘前崩溃：启动恢复不得截断已提交追加', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  const original = fs.readFileSync(targetFile);
  fs.appendFileSync(transcriptFile, record('source', 'assistant', 'committed before crash'));
  const script = path.join(root, 'crash-sync.js');
  fs.writeFileSync(script, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const sync = require(process.argv[2]);",
    "const root = process.argv[3];",
    "const backupRoot = process.argv[4];",
    "(async () => {",
    "  const source = await sync.readSnapshotAsync(root, 'source', ['source', 'target'], null);",
    "  const target = await sync.readSnapshotAsync(root, 'target', ['source', 'target'], null);",
    "  await sync.applySnapshotAsync(source, target, { backupRoot, commit: async () => {",
    "    fs.writeFileSync(path.join(root, 'db-committed.marker'), '1');",
    "    process.exit(0);",
    "  } });",
    "})().catch((error) => { console.error(error); process.exit(1); });",
  ].join('\n'));
  const child = spawnSync(process.execPath, [
    script, path.join(__dirname, '..', 'session-sync.js'), root, backupRoot,
  ], { encoding: 'utf8', timeout: 60000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal(fs.existsSync(path.join(root, 'db-committed.marker')), true, '数据库提交已完成');
  const expected = Buffer.concat([original, Buffer.from(record('target', 'assistant', 'committed before crash'))]);
  assert.deepEqual(fs.readFileSync(targetFile), expected);
  const backups = fs.readdirSync(backupRoot);
  assert.equal(backups.length, 1);
  const journalFile = path.join(backupRoot, backups[0], 'journal.json');
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'committing');
  const recovered = sessionSync.recoverSyncBackups(backupRoot, { targetRoot: root });
  assert.equal(recovered.recovered, 0);
  assert.equal(recovered.retained, 1);
  assert.deepEqual(fs.readFileSync(targetFile), expected, '已提交的追加不能被截断');
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'recovery-needed');
  assert.equal(fs.existsSync(path.join(backupRoot, backups[0])), true);
});

test('提交后日志落盘失败时保留备份等待启动恢复', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  fs.appendFileSync(transcriptFile, record('source', 'assistant', 'journal pending append'));
  const source = await snap(root, 'source');
  const target = await snap(root, 'target');
  const originalWriteFile = fs.promises.writeFile;
  let journalFile = null;
  fs.promises.writeFile = async function patchedWriteFile(file, data, options) {
    if (journalFile && path.resolve(String(file)) === path.resolve(journalFile)
      && typeof data === 'string' && data.includes('"status":"committed"')) {
      const error = new Error('simulated journal write failure');
      error.code = 'EIO';
      throw error;
    }
    return originalWriteFile.call(this, file, data, options);
  };
  let result;
  try {
    result = await sessionSync.applySnapshotAsync(source, target, {
      backupRoot,
      commit: async () => {
        const dirs = fs.readdirSync(backupRoot).filter((name) => name.startsWith('sync-'));
        assert.equal(dirs.length, 1);
        journalFile = path.join(backupRoot, dirs[0], 'journal.json');
      },
    });
  } finally {
    fs.promises.writeFile = originalWriteFile;
  }
  assert.equal(result.journalPending, true);
  assert.equal(fs.readdirSync(backupRoot).length, 1, 'journalPending 时不得删除备份');
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'committing');
  assert.equal(fs.readFileSync(targetFile, 'utf8').includes('journal pending append'), true);
});

test('启动恢复发现旧前缀已被改写时不截断并保留为 recovery-needed', async (t) => {
  const { root, targetFile, backupRoot } = await initialCopy(t);
  const original = fs.readFileSync(targetFile);
  const tampered = Buffer.concat([Buffer.from('{"type":"message","tampered":true}\n'), original]);
  fs.writeFileSync(targetFile, tampered);
  const backup = path.join(backupRoot, 'sync-crashed');
  fs.mkdirSync(backup, { recursive: true });
  const journalFile = path.join(backup, 'journal.json');
  fs.writeFileSync(journalFile, JSON.stringify({
    version: 1, sourceId: 'source', targetId: 'target', status: 'prepared',
    files: [],
    changes: [{
      relative: 'projects/p1/target.jsonl', hash: 'deadbeef',
      appendFrom: original.length, oldHash: sha256(original), oldMode: 0o600, oldMtimeMs: Date.now(),
    }],
  }));

  const result = sessionSync.recoverSyncBackups(backupRoot, { targetRoot: root });
  assert.deepEqual(result, { recovered: 0, retained: 1, failed: 1 });
  assert.deepEqual(fs.readFileSync(targetFile), tampered, '前缀不一致时不能截断用户数据');
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'recovery-needed');
  assert.equal(fs.existsSync(backup), true);
});
