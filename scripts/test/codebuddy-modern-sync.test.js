'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const sessionSync = require('../session-sync');
const tokenStats = require('../token-stats');
const {createCodeBuddyFiles} = require('../codebuddy-files');
const {isSessionRecordArchivePath} = require('../session-transfer');
const {remapSessionArchivePath} = require('../secure-transfer');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-modern-sync-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}

function transcript(sessionId, extra = {}) {
  return JSON.stringify({type: 'message', sessionId, message: {role: 'user', content: 'hello'}, ...extra}) + '\n';
}

function adapter(t) {
  const root = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(root, 'workspace');
  const files = createCodeBuddyFiles({root, dataRoot, sync: sessionSync});
  return {root, dataRoot, cwd, files};
}

test('CodeDaddy 新格式会话快照可比较并同步到目标账号', async (t) => {
  const {root, dataRoot, cwd, files} = adapter(t);
  files.register({id: 'source', user_id: 'uid-a', cwd});
  files.register({id: 'target', user_id: 'uid-b', cwd});
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), transcript('source'));

  const source = await files.sync.readSnapshotAsync(dataRoot, 'source', ['target']);
  const target = await files.sync.readSnapshotAsync(dataRoot, 'target', ['source']);
  assert.equal(source.records.length, 1, '新正文必须产生消息记录');
  assert.equal(source.transcriptKey, 'projects/p1/__session__.jsonl');
  assert.equal(target.records, null, '目标尚未复制时没有正文');

  const result = await sessionSync.applySnapshotAsync(source, target, {
    backupRoot: path.join(root, 'sync-backups'),
  });
  assert.equal(result.copied, 1);
  const targetFile = path.join(dataRoot, 'projects', 'p1', 'target.jsonl');
  assert.equal(JSON.parse(fs.readFileSync(targetFile, 'utf8')).sessionId, 'target', '复制后必须改写运行时会话标识');

  const copied = await files.sync.readSnapshotAsync(dataRoot, 'target', ['source']);
  assert.equal(sessionSync.compareSnapshots(source, copied).kind, 'equal');
});

test('CodeDaddy 新正文可导出、判定为正文并导入后改写标识', async (t) => {
  const {dataRoot, cwd, files} = adapter(t);
  files.register({id: 'source', user_id: 'uid-a', cwd});
  files.register({id: 'imported', user_id: 'uid-b', cwd});
  const body = transcript('source');
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), body);

  const collected = files.collect('source');
  assert.deepEqual(collected.map((entry) => entry.path), ['projects/p1/source.jsonl']);
  assert.equal(isSessionRecordArchivePath(collected[0].path, true), true, '新版 JSONL 必须算会话正文');

  await files.restore({
    record: {id: 'source'},
    files: [{path: 'projects/p1/source.jsonl', data: Buffer.from(body).toString('base64')}],
  }, 'imported', false);
  const imported = path.join(dataRoot, 'projects', 'p1', 'imported.jsonl');
  assert.equal(JSON.parse(fs.readFileSync(imported, 'utf8')).sessionId, 'imported');
});

test('CodeDaddy Token 统计同时读取新 JSONL 与旧请求索引', async (t) => {
  const {root, dataRoot, cwd, files} = adapter(t);
  files.register({id: 'modern', user_id: 'uid-a', cwd});
  const now = Date.now();
  const modern = path.join(dataRoot, 'projects', 'p1', 'modern.jsonl');
  write(modern, JSON.stringify({
    type: 'message', sessionId: 'modern', timestamp: now,
    message: {usage: {input_tokens: 10, output_tokens: 5}},
  }) + '\n');
  const legacyDir = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', 'w1', 'legacy');
  const legacy = path.join(legacyDir, 'index.json');
  write(legacy, JSON.stringify({requests: [{
    timestamp: now, model: 'm1', message: {usage: {input_tokens: 20, output_tokens: 7}},
  }]}));

  const options = files.tokenOptions({refresh: true});
  assert.ok(options.files.includes(modern), '新正文必须进入 Token 文件列表');
  assert.ok(options.files.includes(legacy), '旧请求索引仍需保留');
  assert.equal(options.sourceSession(modern), 'modern');
  assert.equal(options.sessionAccounts.modern, 'uid-a');
  const modernRecords = options.readRecords(fs.readFileSync(modern, 'utf8'));
  assert.equal(modernRecords.length, 1);
  assert.equal(typeof modernRecords[0], 'object', 'JSONL 行必须解析成对象，否则 token-stats 会整体跳过');
  assert.equal(JSON.parse(JSON.stringify(modernRecords[0])).message.usage.input_tokens, 10);
  const legacyRecords = options.readRecords(fs.readFileSync(legacy, 'utf8'));
  assert.equal(legacyRecords.length, 1);
  assert.equal(typeof legacyRecords[0], 'object', '旧 index.json 的 requests 仍返回对象数组');
  // 按 token-stats 的真实消费路径解析，确认新版 JSONL 的 usage 与时间能计入统计。
  const stats = tokenStats.scanTokenStats(dataRoot, {files: [modern], readRecords: options.readRecords, now});
  assert.equal(stats.parsedLines, 1, '新版 JSONL 记录必须进入统计');
  assert.equal(stats.totals.input, 10);
  assert.equal(stats.totals.output, 5);
  assert.equal(stats.totals.calls, 1);
});

test('CodeDaddy 损坏的 JSONL 行被跳过且不影响同文件其它记录统计', async (t) => {
  const {dataRoot, cwd, files} = adapter(t);
  files.register({id: 'modern', user_id: 'uid-a', cwd});
  const now = Date.now();
  const modern = path.join(dataRoot, 'projects', 'p1', 'modern.jsonl');
  write(modern, [
    JSON.stringify({type: 'message', sessionId: 'modern', timestamp: now, message: {usage: {input_tokens: 3, output_tokens: 2}}}),
    '{"type":"message","truncated":',
    JSON.stringify({type: 'message', sessionId: 'modern', timestamp: now, message: {usage: {input_tokens: 4, output_tokens: 1}}}),
  ].join('\n') + '\n');
  const options = files.tokenOptions({refresh: true});
  const records = options.readRecords(fs.readFileSync(modern, 'utf8'));
  assert.equal(records.length, 2, '损坏行必须被跳过而不是拖垮整份统计');
  assert.ok(records.every((record) => record && typeof record === 'object'));
  const stats = tokenStats.scanTokenStats(dataRoot, {files: [modern], readRecords: options.readRecords, now});
  assert.equal(stats.parsedLines, 2);
  assert.equal(stats.totals.input, 7);
  assert.equal(stats.totals.output, 3);
});

test('CodeDaddy 空消息索引错误文案与 daemon 自动切号忽略名单一致', async (t) => {
  const {root, cwd, files} = adapter(t);
  files.register({id: 'legacy-empty', user_id: 'uid-a', cwd});
  const workspace = crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');
  const base = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'legacy-empty');
  write(path.join(base, 'index.json'), JSON.stringify({messages: []}));
  let error = null;
  try { files.snapshot(null, 'legacy-empty'); } catch (caught) { error = caught; }
  assert.ok(error, '空消息索引必须抛错');
  assert.equal(error.message, '会话消息文件没有消息 未同步');
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const ignored = new Set([...daemon.matchAll(/'([^'\n]*未同步)'/g)].map((match) => match[1]));
  assert.ok(ignored.has(error.message), '生产错误文案必须命中 daemon 忽略名单，否则 CodeDaddy 自动切号被阻断');
});

test('CodeDaddy 指纹与删除覆盖新正文及其附件目录', async (t) => {
  const {dataRoot, cwd, files} = adapter(t);
  files.register({id: 'modern', user_id: 'uid-a', cwd});
  const body = path.join(dataRoot, 'projects', 'p1', 'modern.jsonl');
  const attachment = path.join(dataRoot, 'projects', 'p1', 'modern', 'artifact.bin');
  write(body, transcript('modern'));
  write(attachment, 'artifact');

  const before = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  fs.appendFileSync(body, transcript('modern', {message: {role: 'assistant', content: 'second'}}));
  const after = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  assert.notEqual(before, after, '新正文变化必须改变同步指纹');

  let committed = false;
  await files.deleteSessions(['modern'], async () => { committed = true; });
  assert.equal(committed, true);
  assert.equal(fs.existsSync(body), false, '删除必须清理新正文');
  assert.equal(fs.existsSync(attachment), false, '删除必须清理新附件目录');
});

test('CodeDaddy 工作区 JSONL 文件（commit.json）可导出并导入改写标识', async (t) => {
  const {root, dataRoot, cwd, files} = adapter(t);
  files.register({id: 'source', user_id: 'uid-a', cwd});
  files.register({id: 'imported', user_id: 'uid-b', cwd});
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), transcript('source'));
  const workspace = crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');
  const legacyBase = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'source');
  const commitJson = [
    JSON.stringify({ type: 'header', version: 1, sessionId: 'source' }),
    JSON.stringify(['1.a.deadbeef', 0]),
    JSON.stringify({ type: 'commit', version: 1, commitMsg: 'x', sessionId: 'source' }),
  ].join('\n') + '\n';
  write(path.join(legacyBase, 'modify_backup_v2', 'commits', '1', 'commit.json'), commitJson);
  write(path.join(legacyBase, 'backup_settings.json'), JSON.stringify({ enabled: true, sessionId: 'source' }));

  const collected = files.collect('source');
  const commitEntry = collected.find((entry) => entry.path.endsWith('/commit.json'));
  assert.ok(commitEntry, '导出必须收集 modify_backup_v2 的 commit.json');
  const archive = {
    record: { id: 'source' },
    files: collected.map((entry) => ({ path: entry.path, data: fs.readFileSync(entry.source).toString('base64') })),
  };
  await files.restore(archive, 'imported', false);

  const importedBase = path.join(root, 'uid-b', 'CodeBuddyIDE', 'uid-b', 'history', workspace, 'imported');
  const commitText = fs.readFileSync(path.join(importedBase, 'modify_backup_v2', 'commits', '1', 'commit.json'), 'utf8');
  const lines = commitText.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3, 'JSONL 行数与结构必须保持');
  assert.equal(lines[0].sessionId, 'imported', 'JSONL 中的会话标识必须改写');
  assert.deepEqual(lines[1], ['1.a.deadbeef', 0], '数组行必须原样保留');
  assert.equal(JSON.parse(fs.readFileSync(path.join(importedBase, 'backup_settings.json'), 'utf8')).sessionId, 'imported');
  const snapshot = files.snapshot(null, 'imported');
  assert.ok([...snapshot.files.keys()].some((key) => key.endsWith('/commit.json')), '快照必须能读取 JSONL 文件');
});

test('CodeDaddy 新版 file-history 与 artifact-index 导出导入往返且不写回旧历史根', async (t) => {
  const {root, dataRoot, cwd, files} = adapter(t);
  files.register({id: 'source', user_id: 'uid-a', cwd});
  files.register({id: 'imported', user_id: 'uid-b', cwd});
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), transcript('source'));
  write(path.join(dataRoot, 'file-history', 'source', 'checkpoint.json'), JSON.stringify({snapshot: 1, sessionId: 'source'}));
  write(path.join(dataRoot, 'artifact-index', 'source.json'), JSON.stringify({artifacts: [{id: 'a1', _meta: {ownerConversationId: 'source'}}]}));

  const snapshot = files.snapshot(null, 'source');
  const keys = [...snapshot.files.keys()];
  assert.ok(keys.includes('store/file-history/__session__/checkpoint.json'), '新版 file-history 必须进入现代命名空间');
  assert.ok(keys.includes('artifact-index/__session__.json'), '新版 artifact-index 必须进入快照');
  const collected = files.collect('source');
  assert.deepEqual(collected.map((entry) => entry.path).sort(), [
    'artifact-index/source.json',
    'file-history/source/checkpoint.json',
    'projects/p1/source.jsonl',
  ]);
  for (const entry of collected) {
    assert.doesNotThrow(() => remapSessionArchivePath(entry.path, 'source', 'source'), '归档路径必须通过统一路径校验: ' + entry.path);
  }
  const archive = {
    record: {id: 'source'},
    files: collected.map((entry) => ({path: entry.path, data: fs.readFileSync(entry.source).toString('base64')})),
  };
  await files.restore(archive, 'imported', false);

  assert.equal(
    fs.readFileSync(path.join(dataRoot, 'file-history', 'imported', 'checkpoint.json'), 'utf8'),
    JSON.stringify({snapshot: 1, sessionId: 'source'}),
    '新版 file-history 必须恢复到 dataRoot/file-history/<新 id>'
  );
  const importedIndex = JSON.parse(fs.readFileSync(path.join(dataRoot, 'artifact-index', 'imported.json'), 'utf8'));
  assert.equal(importedIndex.artifacts[0]._meta.ownerConversationId, 'imported', '产物索引归属必须改写为新 id');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'imported.jsonl'), 'utf8')).sessionId, 'imported');
  assert.equal(fs.existsSync(path.join(root, 'uid-b')), false, '新版恢复不得回写旧历史根');

  const restored = files.snapshot(null, 'imported');
  const restoredKeys = [...restored.files.keys()];
  assert.ok(restoredKeys.includes('store/file-history/__session__/checkpoint.json'));
  assert.ok(restoredKeys.includes('artifact-index/__session__.json'));
});

test('CodeDaddy 新版 file-history 与 artifact-index 计入指纹并随删除清理', async (t) => {
  const {dataRoot, cwd, files} = adapter(t);
  files.register({id: 'modern', user_id: 'uid-a', cwd});
  const body = path.join(dataRoot, 'projects', 'p1', 'modern.jsonl');
  const history = path.join(dataRoot, 'file-history', 'modern', 'checkpoint.json');
  const index = path.join(dataRoot, 'artifact-index', 'modern.json');
  write(body, transcript('modern'));
  write(history, JSON.stringify({v: 1}));
  write(index, JSON.stringify({artifacts: []}));

  const before = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  write(history, JSON.stringify({v: 2, changed: true}));
  const afterHistory = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  assert.notEqual(before, afterHistory, '新版 file-history 变化必须改变同步指纹');
  write(index, JSON.stringify({artifacts: [{id: 'x'}]}));
  const afterIndex = await files.sync.readSessionFingerprintAsync(dataRoot, 'modern');
  assert.notEqual(afterHistory, afterIndex, '新版 artifact-index 变化必须改变同步指纹');

  let committed = false;
  await files.deleteSessions(['modern'], async () => { committed = true; });
  assert.equal(committed, true);
  assert.equal(fs.existsSync(body), false, '删除必须清理新正文');
  assert.equal(fs.existsSync(history), false, '删除必须清理新版 file-history');
  assert.equal(fs.existsSync(index), false, '删除必须清理新版 artifact-index');

  write(body, transcript('modern'));
  write(history, JSON.stringify({v: 3}));
  write(index, JSON.stringify({artifacts: []}));
  const removed = files.remove('modern');
  assert.ok(removed >= 3, '直接删除必须覆盖新正文与两个新版目录');
  assert.equal(fs.existsSync(body), false);
  assert.equal(fs.existsSync(history), false, 'remove 必须清理新版 file-history');
  assert.equal(fs.existsSync(index), false, 'remove 必须清理新版 artifact-index');
});

test('CodeDaddy 新旧 file-history 命名空间不冲突且归档保留深层同名片段', async (t) => {
  const {root, dataRoot, cwd, files} = adapter(t);
  files.register({id: 'source', user_id: 'uid-a', cwd});
  files.register({id: 'imported', user_id: 'uid-b', cwd});
  write(path.join(dataRoot, 'projects', 'p1', 'source.jsonl'), transcript('source'));
  write(path.join(dataRoot, 'projects', 'p1', 'source', '__session__', '__session__.jsonl'), 'nested');
  write(path.join(dataRoot, 'file-history', 'source', 'modern.json'), '{"where":"new"}');
  const workspace = crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');
  const legacyBase = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'check-point', workspace, 'source');
  write(path.join(legacyBase, 'legacy.json'), '{"where":"old"}');
  const legacyHistory = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'source');
  write(path.join(legacyHistory, '__session__', '__session__.json'), JSON.stringify({sessionId: 'source'}));

  const snapshot = files.snapshot(null, 'source');
  const keys = [...snapshot.files.keys()];
  assert.ok(keys.includes('store/file-history/__session__/modern.json'));
  assert.ok(keys.includes('file-history/__session__/legacy.json'));
  const collected = files.collect('source');
  const nested = collected.find((entry) => entry.path.endsWith('/__session__.jsonl'));
  assert.equal(nested.path, 'projects/p1/source/__session__/__session__.jsonl', '深层同名片段不能被改名');
  const legacyNested = collected.find((entry) => entry.path.endsWith('workspace/sessions/source/__session__/__session__.json'));
  assert.ok(legacyNested, '旧历史树的深层同名 JSON 必须保留原路径');
  const archive = {
    record: {id: 'source'},
    files: collected.map((entry) => ({path: entry.path, data: fs.readFileSync(entry.source).toString('base64')})),
  };
  await files.restore(archive, 'imported', false);
  assert.equal(
    fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'imported', '__session__', '__session__.jsonl'), 'utf8'),
    'nested'
  );
  const importedLegacy = path.join(root, 'uid-b', 'CodeBuddyIDE', 'uid-b', 'history', workspace, 'imported');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(importedLegacy, '__session__', '__session__.json'), 'utf8')).sessionId,
    'imported',
    '旧历史树深层同名 JSON 往返后必须保留结构并改写标识'
  );
  assert.equal(fs.readFileSync(path.join(dataRoot, 'file-history', 'imported', 'modern.json'), 'utf8'), '{"where":"new"}');
  assert.equal(fs.existsSync(path.join(root, 'uid-b', 'CodeBuddyIDE', 'uid-b', 'check-point', workspace, 'imported', 'legacy.json')), false,
    '旧 file-history 归档路径统一落到新版，不得回写旧 check-point 根');
});

test('CodeDaddy 主记录轻量定位不读取也不遍历大附件目录', (t) => {
  const {root, dataRoot, cwd, files} = adapter(t);
  files.register({id: 'modern', user_id: 'uid-a', cwd});
  write(path.join(dataRoot, 'projects', 'p1', 'modern.jsonl'), transcript('modern'));
  const attachmentDir = path.join(dataRoot, 'projects', 'p1', 'modern');
  write(path.join(attachmentDir, 'huge.bin'), Buffer.alloc(1024 * 1024, 9));
  write(path.join(attachmentDir, '__session__', 'nested.txt'), 'nested');
  const workspace = crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');
  const legacyBase = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'modern');
  write(path.join(legacyBase, 'index.json'), JSON.stringify({messages: [{id: 'm1'}]}));
  write(path.join(legacyBase, 'messages', 'm1.json'), JSON.stringify({id: 'm1'}));
  write(path.join(legacyBase, 'huge.bin'), Buffer.alloc(1024 * 1024, 8));

  const originalReadFileSync = fs.readFileSync;
  const originalReaddirSync = fs.readdirSync;
  const readFiles = [];
  const listedDirs = [];
  fs.readFileSync = function (file, ...rest) {
    readFiles.push(String(file));
    return originalReadFileSync.call(this, file, ...rest);
  };
  fs.readdirSync = function (dir, ...rest) {
    listedDirs.push(String(dir));
    return originalReaddirSync.call(this, dir, ...rest);
  };
  let located;
  try {
    located = files.locateSessionRecordFiles('modern');
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.readdirSync = originalReaddirSync;
  }
  assert.equal(readFiles.length, 0, '定位主记录不能读取任何文件内容');
  assert.ok(!listedDirs.some((dir) => dir === attachmentDir || dir.startsWith(attachmentDir + path.sep)),
    '不能遍历附件目录');
  const expected = [
    'projects/p1/modern.jsonl',
    'workspace/sessions/modern/index.json',
    'workspace/sessions/modern/messages/m1.json',
  ];
  assert.deepEqual(located.files.map((entry) => entry.path).sort(), expected);
  assert.deepEqual(located.transcripts.map((entry) => entry.path), ['projects/p1/modern.jsonl']);
  assert.ok(located.files.every((entry) => !entry.path.includes('huge.bin')));
  const recordsOnly = files.collect('modern', {recordsOnly: true});
  assert.deepEqual(recordsOnly.map((entry) => entry.path).sort(), expected, '不含附件导出只收主记录');
  assert.ok(recordsOnly.every((entry) => entry.size < 1024 * 1024), '导出列表不含大附件');

  // 旧版仅有 workspace/sessions 主记录（没有 projects 正文）时也必须能轻量定位。
  files.register({id: 'legacy-only', user_id: 'uid-a', cwd});
  const legacyOnlyBase = path.join(root, 'uid-a', 'CodeBuddyIDE', 'uid-a', 'history', workspace, 'legacy-only');
  write(path.join(legacyOnlyBase, 'index.json'), JSON.stringify({messages: [{id: 'm2'}]}));
  write(path.join(legacyOnlyBase, 'messages', 'm2.json'), JSON.stringify({id: 'm2'}));
  write(path.join(legacyOnlyBase, 'attachments', 'huge.bin'), Buffer.alloc(1024 * 1024, 7));
  const legacyOnly = files.locateSessionRecordFiles('legacy-only');
  assert.deepEqual(legacyOnly.files.map((entry) => entry.path).sort(), [
    'workspace/sessions/legacy-only/index.json',
    'workspace/sessions/legacy-only/messages/m2.json',
  ], '旧版仅有 workspace/sessions 记录时也必须定位到主记录');
  assert.deepEqual(legacyOnly.transcripts, [], '旧版没有新版正文');
  assert.ok(
    files.collect('legacy-only', {recordsOnly: true}).every((entry) => !entry.path.includes('huge.bin')),
    '旧版不含附件导出同样不能带出附件'
  );
});

test('CodeDaddy 正文存在性检查：删除清理文件后不能再被当成可恢复会话', async (t) => {
  const {dataRoot, cwd, files} = adapter(t);
  const row = {id: 'modern', user_id: 'uid-a', cwd};
  files.register(row);
  write(path.join(dataRoot, 'projects', 'p1', 'modern.jsonl'), transcript('modern'));
  assert.equal(files.hasContent(row), true, '正文在时判定为可恢复');
  assert.equal(files.hasContent({...row, id: 'missing'}), false, '没有正文的会话判定为不可恢复');
  assert.equal(files.hasContent({...row, cwd: 'relative/path'}), false, '非法工作区不能误判为有正文');
  await files.deleteSessions(['modern'], async () => {});
  assert.equal(files.hasContent(row), false, '删除清理文件后必须判定为不可恢复');
});
