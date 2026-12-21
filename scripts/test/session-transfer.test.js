'use strict';

// 二进制会话导入（application/octet-stream）没有 content-length 时，入口预检
// 管不到 chunked 请求，必须在接收路径按累计字节强制 1GB 上限。
// 同时锁定「不含附件」导出：只写会话正文、归档头带标记、导入端原样回传。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const test = require('node:test');
const vm = require('node:vm');

const {
  receiveSessionUpload,
  writeSessionTransfer,
  writeLegacySessionTransfer,
  readSessionTransfer,
  createSessionExportJobs,
  isSessionRecordArchivePath,
  MAX_SESSION_UPLOAD_BYTES,
  MAX_DECOMPRESSED_BYTES,
} = require('../session-transfer.js');
const { remapSessionArchivePath, openEncryptedExport } = require('../secure-transfer.js');

const root = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-session-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function metadataFrame(meta) {
  const data = Buffer.from(JSON.stringify(meta), 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(data.length);
  return Buffer.concat([prefix, data]);
}

function rawArchiveFile(frames, password) {
  const header = Buffer.alloc(52);
  Buffer.from('WDS4\r\n\x1a\n').copy(header);
  crypto.randomFillSync(header, 8, 28);
  const key = crypto.scryptSync(password, header.subarray(8, 24), 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, header.subarray(24, 36));
  cipher.setAAD(header.subarray(0, 36));
  const plain = Buffer.concat(frames.map(metadataFrame));
  const body = Buffer.concat([cipher.update(zlib.gzipSync(plain)), cipher.final()]);
  cipher.getAuthTag().copy(header, 36);
  return Buffer.concat([header, body]);
}

function fakeRequest(chunks) {
  let destroyed = 0;
  return {
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
    destroy() { destroyed++; },
    get destroyedCount() { return destroyed; },
  };
}

function sessionFixture(dir, id, bytes) {
  const source = path.join(dir, id + '.jsonl');
  fs.writeFileSync(source, Buffer.alloc(bytes, 0x61));
  return {
    record: { id, title: '会话', user_id: 'uid-a' },
    files: [{ path: 'projects/p1/' + id + '.jsonl', source, size: bytes }],
  };
}

test('chunked 上传按累计字节拦截 256MB 上限并返回可诊断错误', async (t) => {
  const dir = temporaryDir(t);
  const meta = metadataFrame({ password: 'pw' });
  // 上限设为 metadata 之后的一小段，验证累计字节来自后续数据块。
  const req = fakeRequest([meta, Buffer.alloc(60), Buffer.alloc(60)]);
  await assert.rejects(receiveSessionUpload(req, dir, { maxBytes: 64 }), (error) => {
    assert.equal(error.code, 'SESSION_ARCHIVE_TOO_LARGE');
    assert.equal(error.statusCode, 413, 'daemon 入口要按 413 返回，而不是 400');
    assert.match(error.message, /MB 上限/);
    return true;
  });
  assert.equal(req.destroyedCount, 1, '超限后必须中止上游请求');
  assert.deepEqual(fs.readdirSync(dir), [], '超限不能留下半成品文件');
});

test('metadata 本身就超限时同样中止且不落盘', async (t) => {
  const dir = temporaryDir(t);
  const req = fakeRequest([metadataFrame({ password: 'pw' })]);
  await assert.rejects(receiveSessionUpload(req, dir, { maxBytes: 8 }), { code: 'SESSION_ARCHIVE_TOO_LARGE' });
  assert.equal(req.destroyedCount, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('未超限的 chunked 上传正常落盘', async (t) => {
  const dir = temporaryDir(t);
  const meta = metadataFrame({ password: 'pw', targetUid: 'uid-a' });
  const payload = Buffer.from('archive-bytes');
  const req = fakeRequest([meta, payload]);
  const result = await receiveSessionUpload(req, dir, { maxBytes: 1024 });
  assert.equal(result.password, 'pw');
  assert.equal(result.targetUid, 'uid-a');
  assert.equal(fs.readFileSync(result.file, 'utf8'), 'archive-bytes');
  assert.equal(req.destroyedCount, 0);
});

test('上传与解压上限固定为 256MB 与 512MB', () => {
  assert.equal(MAX_SESSION_UPLOAD_BYTES, 256 * 1024 * 1024);
  assert.equal(MAX_DECOMPRESSED_BYTES, 512 * 1024 * 1024);
});

test('无密码归档上传时元数据可以不带密码，由读端按 magic 识别', async (t) => {
  const dir = temporaryDir(t);
  const session = sessionFixture(dir, 'sess-upload', 24);
  const file = path.join(dir, 'open.wds');
  await writeSessionTransfer(file, [session], '', { passwordless: true });
  const uploadDir = path.join(dir, 'uploads');
  fs.mkdirSync(uploadDir);
  const req = fakeRequest([metadataFrame({ password: '', targetUid: 'uid-a' }), fs.readFileSync(file)]);
  const result = await receiveSessionUpload(req, uploadDir, { maxBytes: 10 * 1024 * 1024 });
  assert.equal(result.password, '');
  assert.equal(result.targetUid, 'uid-a');
  assert.equal(req.destroyedCount, 0);
  const read = await readSessionTransfer(result.file, result.password, path.join(dir, 'staging-upload'));
  assert.equal(read.sessions.length, 1);
  assert.equal(read.sessions[0].files.length, 1);
});

test('元数据帧字节也计入解压上限，不能靠空附件条目绕过', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'sess-meta.jsonl');
  fs.writeFileSync(source, '');
  const session = {
    record: { id: 'sess-meta', title: 'x'.repeat(4096), user_id: 'uid-a' },
    files: [{ path: 'projects/p1/sess-meta.jsonl', source, size: 0 }],
  };
  const file = path.join(dir, 'meta.wds');
  await writeSessionTransfer(file, [session], 'pw');
  await assert.rejects(readSessionTransfer(file, 'pw', path.join(dir, 'staging-meta'), { maxDecompressedBytes: 1024 }),
    (error) => error.code === 'SESSION_ARCHIVE_TOO_LARGE' && error.statusCode === 413);
});

test('不含附件导出在归档头写入标记，导入端原样回传', async (t) => {
  const dir = temporaryDir(t);
  const session = sessionFixture(dir, 'sess-1', 32);

  const recordsFile = path.join(dir, 'records.wds');
  await writeSessionTransfer(recordsFile, [session], 'pw', { withoutAttachments: true });
  const records = await readSessionTransfer(recordsFile, 'pw', path.join(dir, 'staging-a'));
  assert.equal(records.withoutAttachments, true, '导入结果要能说明该备份不含附件');
  assert.equal(records.sessions.length, 1);
  assert.equal(records.sessions[0].files.length, 1, '会话正文仍然随包导入');
  assert.equal(records.sessions[0].files[0].path, 'projects/p1/sess-1.jsonl');
  assert.equal(fs.statSync(records.sessions[0].files[0].source).size, 32);

  const fullFile = path.join(dir, 'full.wds');
  await writeSessionTransfer(fullFile, [session], 'pw');
  const full = await readSessionTransfer(fullFile, 'pw', path.join(dir, 'staging-b'));
  assert.equal(full.withoutAttachments, false, '完整导出不能带该标记');
});

test('解压上限可按参数收紧，错误文案跟随实际上限', async (t) => {
  const dir = temporaryDir(t);
  const session = sessionFixture(dir, 'sess-2', 1536 * 1024);
  const file = path.join(dir, 'big.wds');
  await writeSessionTransfer(file, [session], 'pw');
  const staging = path.join(dir, 'staging');
  await assert.rejects(readSessionTransfer(file, 'pw', staging, { maxDecompressedBytes: 1024 * 1024 }), (error) => {
    assert.equal(error.code, 'SESSION_ARCHIVE_TOO_LARGE');
    assert.equal(error.statusCode, 413);
    assert.match(error.message, /1MB 上限/, '文案必须写实际生效的上限');
    return true;
  });
  assert.equal(fs.existsSync(staging), false, '失败必须清掉暂存目录');
});

test('解压前按归档体积加解压上限预留最坏写出空间，不足即拒绝且不留暂存目录', async (t) => {
  const dir = temporaryDir(t);
  const session = sessionFixture(dir, 'sess-space', 32);
  const file = path.join(dir, 'space.wds');
  await writeSessionTransfer(file, [session], 'pw');
  const originalStatfs = fs.promises.statfs;
  let freeBytes = 100 * 1024 * 1024;
  // 100MB 剩余空间：旧算法只按 2 倍归档体积检查会放行，但高压缩比归档能写到接近 512MB。
  fs.promises.statfs = async () => ({ bsize: 4096, bavail: Math.floor(freeBytes / 4096) });
  try {
    const staging = path.join(dir, 'staging-space');
    await assert.rejects(readSessionTransfer(file, 'pw', staging), (error) => {
      assert.equal(error.code, 'SESSION_ARCHIVE_NO_SPACE');
      assert.equal(error.statusCode, 507);
      return true;
    });
    assert.equal(fs.existsSync(staging), false, '空间不足必须在创建暂存产物前就拒绝');
    // 预留量随调用方收紧的解压上限下降，而不是被模块常量挡住：上限 1KB 时 100MB 够用。
    const small = await readSessionTransfer(file, 'pw', path.join(dir, 'staging-small'), { maxDecompressedBytes: 1024 });
    assert.equal(small.sessions.length, 1);
    // 收紧后仍保留 64MB 下限：32MB 剩余空间必须拒绝。
    freeBytes = 32 * 1024 * 1024;
    await assert.rejects(readSessionTransfer(file, 'pw', path.join(dir, 'staging-floor'), { maxDecompressedBytes: 1024 }),
      { code: 'SESSION_ARCHIVE_NO_SPACE' });
    // 给足 archiveBytes + 512MB 后正常导入。
    freeBytes = 600 * 1024 * 1024;
    const ok = await readSessionTransfer(file, 'pw', path.join(dir, 'staging-ok'));
    assert.equal(ok.sessions.length, 1);
  } finally {
    fs.promises.statfs = originalStatfs;
  }
});

test('会话正文路径判定只认正文文件', () => {
  assert.equal(isSessionRecordArchivePath('projects/p1/sess-1.jsonl', false), true);
  assert.equal(isSessionRecordArchivePath('projects/p1/sess-1/att.bin', false), false, '工作区附件不算正文');
  assert.equal(isSessionRecordArchivePath('workspace/sessions/sess-1/state.json', false), false);
  assert.equal(isSessionRecordArchivePath('tasks/sess-1/task.json', false), false);
  assert.equal(isSessionRecordArchivePath('projects\\p1\\sess-1.jsonl', false), false, '反斜杠路径一律拒绝');
  assert.equal(isSessionRecordArchivePath('projects/p1/../sess-1.jsonl', false), false);

  assert.equal(isSessionRecordArchivePath('projects/p1/s1.jsonl', true), true, 'CodeBuddy 新版正文必须保留');
  assert.equal(isSessionRecordArchivePath('projects/p1/s1/att.bin', true), false, 'CodeBuddy 新版附件不算正文');
  assert.equal(isSessionRecordArchivePath('workspace/sessions/s1/index.json', true), true);
  assert.equal(isSessionRecordArchivePath('workspace/sessions/s1/messages/m1.json', true), true);
  assert.equal(isSessionRecordArchivePath('tasks/s1/task.json', true), false);
  assert.equal(isSessionRecordArchivePath('file-history/s1/x', true), false);
  assert.equal(isSessionRecordArchivePath('codebuddy-file-tree/s1/x', true), false);
  assert.equal(isSessionRecordArchivePath('workspace/sessions/s1', true), false);
});

test('不含附件导出任务把标记传给收集与写入，文件名带 -records', async (t) => {
  const dir = temporaryDir(t);
  const seen = [];
  const jobs = createSessionExportJobs({
    prepare: async (_ids, options) => { seen.push(['prepare', options]); return [sessionFixture(dir, 'sess-3', 4)]; },
    directory: async () => path.join(dir, 'out'),
    brand: 'Test',
    write: async (file, _sessions, _password, options) => {
      seen.push(['write', options]);
      await fs.promises.writeFile(file, 'wds');
    },
  });

  const recordsJob = jobs.start(['sess-3'], 'pw', { withoutAttachments: true });
  assert.equal(recordsJob.withoutAttachments, true);
  await jobs.wait();
  const recordsDone = jobs.get(recordsJob.id);
  assert.equal(recordsDone.status, 'completed');
  assert.match(recordsDone.file, /-records\.wds$/, '不含附件包的扩展名前要带 -records');
  assert.equal(seen[0][1].withoutAttachments, true, '收集阶段必须跳过附件');
  assert.equal(seen[1][1].withoutAttachments, true, '写入阶段必须把标记写进归档头');

  seen.length = 0;
  const fullJob = jobs.start(['sess-3'], 'pw');
  assert.equal(fullJob.withoutAttachments, false);
  await jobs.wait();
  const fullDone = jobs.get(fullJob.id);
  assert.doesNotMatch(fullDone.file, /-records/, '完整导出沿用原文件名');
  assert.equal(seen[0][1].withoutAttachments, false);
});

test('兼容旧版导出是 v2 信封，当前导入端能原样读回正文', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'body.jsonl');
  await fs.promises.writeFile(source, '{"type":"user"}\n');
  const sessions = [{
    record: { id: '11111111-1111-4111-8111-111111111111', title: '旧版' },
    files: [{ path: 'projects/p/11111111-1111-4111-8111-111111111111.jsonl', source, size: 16 }],
  }];
  const file = path.join(dir, 'legacy.json');
  await writeLegacySessionTransfer(file, sessions, 'pw-123456');
  const text = await fs.promises.readFile(file, 'utf8');
  const envelope = JSON.parse(text);
  assert.equal(envelope.version, 2, '旧版客户端只认 v2 信封');
  assert.equal(envelope.compression, undefined, 'v2 不做 gzip，否则旧版解压失败');
  const payload = openEncryptedExport(text, 'sessions', 'pw-123456', 'workbuddy-cn');
  assert.equal(payload.sessions.length, 1);
  const entry = payload.sessions[0].files[0];
  assert.equal(entry.path, 'projects/p/11111111-1111-4111-8111-111111111111.jsonl');
  assert.equal(Buffer.from(entry.data, 'base64').toString('utf8'), '{"type":"user"}\n', '附件按 base64 内嵌，旧版按这个结构还原');
});

test('兼容旧版导出任务写 .json 并把 legacy 传到写入端', async (t) => {
  const dir = temporaryDir(t);
  const seen = [];
  const jobs = createSessionExportJobs({
    prepare: async () => [sessionFixture(dir, 'sess-4', 2)],
    directory: async () => path.join(dir, 'out'),
    brand: 'Test',
    write: async () => { throw new Error('不能走 v4 写入'); },
    writeLegacy: async (file, _sessions, _password, options) => {
      seen.push(options);
      await fs.promises.writeFile(file, '{}');
    },
  });
  const job = jobs.start(['sess-4'], 'pw', { legacy: true });
  assert.equal(job.legacy, true, '任务要带上兼容旧版标记');
  await jobs.wait();
  const done = jobs.get(job.id);
  assert.equal(done.status, 'completed');
  assert.match(done.file, /-legacy\.json$/, '旧版兼容包用 .json，文件名带 -legacy');
  assert.equal(seen.length, 1, '必须走旧版写入端');
  assert.equal(seen[0].withoutAttachments, false);
});

// 只在源码切片里执行 daemon 的收集函数：附件目录遍历依赖真实文件系统，
// 用临时目录比断言源码字符串更能锁住「不含附件到底收哪些文件」。
function collectSandbox(codeBuddyFiles) {
  const start = daemonSource.indexOf('function archiveRelativePath(wbHome, target) {');
  const end = daemonSource.indexOf('function ensureArchiveParentNoFollow', start);
  assert.ok(start > 0 && end > start, 'collectSessionArchiveFiles 必须可定位');
  const sandbox = {
    fs, path, codeBuddyFiles, remapSessionArchivePath, isSessionRecordArchivePath, MAX_SESSION_EXPORT_FILES: 20000,
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,200}$/.test(String(id)),
  };
  vm.createContext(sandbox);
  vm.runInContext(
    daemonSource.slice(start, end) + '\nthis.collectSessionArchiveFiles = collectSessionArchiveFiles;',
    sandbox
  );
  return sandbox;
}

test('不含附件只收集 WorkBuddy 会话正文，附件目录不再遍历', (t) => {
  const home = temporaryDir(t);
  const id = 'sess-records';
  fs.mkdirSync(path.join(home, 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'p1', id + '.jsonl'), '{}');
  fs.mkdirSync(path.join(home, 'projects', 'p1', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'p1', id, 'att.bin'), 'x');
  fs.mkdirSync(path.join(home, 'workspace', 'sessions', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'workspace', 'sessions', id, 'state.json'), '{}');
  fs.mkdirSync(path.join(home, 'tasks', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'tasks', id, 'task.json'), '{}');

  const sandbox = collectSandbox(null);
  const full = sandbox.collectSessionArchiveFiles(home, id);
  const records = sandbox.collectSessionArchiveFiles(home, id, { withoutAttachments: true });
  assert.equal(full.length, 4, '完整导出仍包含附件与历史目录');
  // 沙箱里的数组来自另一个 realm，展开成本地数组才能做 deepEqual。
  assert.deepEqual([...records.map((entry) => entry.path)], ['projects/p1/' + id + '.jsonl']);
});

test('不含附件在 CodeBuddy 只保留 workspace/sessions 正文', () => {
  const calls = [];
  const sandbox = collectSandbox({
    collect: (id, options) => {
      calls.push({ id, options });
      const all = [
        { path: 'workspace/sessions/s1/index.json', source: 'a', size: 1 },
        { path: 'workspace/sessions/s1/messages/m1.json', source: 'b', size: 1 },
        { path: 'tasks/s1/task.json', source: 'c', size: 1 },
        { path: 'file-history/s1/x', source: 'd', size: 1 },
        { path: 'codebuddy-file-tree/s1/y', source: 'e', size: 1 },
      ];
      return options && options.recordsOnly ? all.slice(0, 2) : all;
    },
  });
  const records = sandbox.collectSessionArchiveFiles('C:/home', 's1', { withoutAttachments: true });
  assert.deepEqual([...records.map((entry) => entry.path)], [
    'workspace/sessions/s1/index.json',
    'workspace/sessions/s1/messages/m1.json',
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 's1');
  assert.equal(calls[0].options.recordsOnly, true, '不含附件要走轻量定位，不调用整份 snapshot');
});

// 导出弹窗的开关接线：直接执行 inject.js 里的真实函数，避免只断言源码字符串。
// DOM 替身只实现弹窗用到的查询、事件与勾选状态。
function transferModalSandbox() {
  const source = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = source.indexOf('function closeSecureTransferModal(mask) {');
  const end = source.indexOf('function downloadTransfer(result, fallbackName) {', start);
  assert.ok(start > 0 && end > start, '安全传输弹窗实现必须可定位');
  const block = source.slice(start, end);

  function makeNode() {
    const node = {
      className: '', id: '', textContent: '', disabled: false, checked: false, value: '',
      hidden: false, style: {}, children: [], listeners: {},
      set innerHTML(html) {
        this._html = String(html);
        const switches = [];
        const pattern = /data-transfer-switch="([^"]+)"/g;
        let match;
        while ((match = pattern.exec(this._html)) !== null) {
          const input = makeNode();
          input.switchId = match[1];
          input.checked = new RegExp('data-transfer-switch="' + match[1] + '" checked').test(this._html);
          switches.push(input);
        }
        const choices = [];
        const choicePattern = /data-transfer-choice="([^"]+)" value="([^"]*)"( checked)?/g;
        while ((match = choicePattern.exec(this._html)) !== null) {
          const radio = makeNode();
          radio.choiceId = match[1];
          radio.value = match[2];
          radio.checked = !!match[3];
          choices.push(radio);
        }
        this._switches = switches;
        this._choices = choices;
      },
      get innerHTML() { return this._html || ''; },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      removeChild(child) { this.children = this.children.filter((item) => item !== child); child.parentNode = null; },
      addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); },
      getAttribute(name) {
        if (name === 'data-transfer-switch') return this.switchId || null;
        if (name === 'data-transfer-choice') return this.choiceId || null;
        return null;
      },
      closest() { return { classList: { toggle() {} } }; },
      focus() {},
      querySelectorAll(selector) {
        if (selector === '[data-transfer-switch]') return this._switches || [];
        if (selector === '[data-transfer-choice]') return this._choices || [];
        return [];
      },
      querySelector(selector) {
        if (!this._named) this._named = {};
        if (!this._named[selector]) this._named[selector] = makeNode();
        return this._named[selector];
      },
    };
    return node;
  }

  const sandbox = {
    document: { createElement: () => makeNode() },
    panel: makeNode(), root: makeNode(), setBuildTimeout: () => {}, Promise, Object, Array, String, JSON,
    esc: (value) => String(value), escAttr: (value) => String(value),
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.openSecureTransferModal = openSecureTransferModal;', sandbox);
  return sandbox;
}

test('导出弹窗默认不勾选不含附件，勾选后把状态交给 onConfirm', async () => {
  const sandbox = transferModalSandbox();
  const calls = [];
  sandbox.openSecureTransferModal({
    title: '导出会话',
    requirePassword: true,
    confirmText: '导出',
    switches: [{ id: 'withoutAttachments', label: '不含附件', sub: '只导出会话记录 不含工作区文件与历史附件' }],
    onConfirm: (password, ids, extras) => { calls.push([password, ids, extras]); return Promise.resolve({}); },
  });
  const mask = sandbox.panel.children[0];
  assert.ok(mask, '弹窗必须挂到面板上');
  assert.match(mask.innerHTML, /data-transfer-switch="withoutAttachments"/, '导出弹窗必须有不含附件开关');
  const confirm = mask.querySelector('#wbs-transfer-confirm');
  mask.querySelector('#wbs-transfer-password').value = 'pw';

  confirm.listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0][0], 'pw');
  assert.deepEqual([...calls[0][1]], []);
  assert.equal(calls[0][2].withoutAttachments, false, '默认不勾选，不能悄悄改成只导出记录');

  sandbox.openSecureTransferModal({
    title: '导出会话',
    requirePassword: true,
    switches: [{ id: 'withoutAttachments', label: '不含附件', sub: '只导出会话记录 不含工作区文件与历史附件' }],
    onConfirm: (password, ids, extras) => { calls.push([password, ids, extras]); return Promise.resolve({}); },
  });
  const checkedMask = sandbox.panel.children[sandbox.panel.children.length - 1];
  checkedMask.querySelector('#wbs-transfer-password').value = 'pw';
  checkedMask.querySelectorAll('[data-transfer-switch]')[0].checked = true;
  checkedMask.querySelector('#wbs-transfer-confirm').listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[1][2].withoutAttachments, true, '勾选后 onConfirm 必须拿到 true');
});

// 密码可选：默认免密码直接导出；开启开关才必填；旧版格式不允许免密码。
test('导出弹窗密码可选，旧版格式强制设密码', async () => {
  const sandbox = transferModalSandbox();
  const calls = [];
  const open = (value) => sandbox.openSecureTransferModal({
    title: '导出会话',
    requirePassword: true,
    passwordOptional: true,
    confirmText: '导出',
    choices: {
      id: 'format',
      value,
      options: [
        { value: 'new', label: '加密备份', sub: '任意大小 导入更快' },
        { value: 'legacy', label: '兼容旧版', sub: '旧客户端可导入', forcePassword: true },
      ],
    },
    onConfirm: (password, _ids, extras) => { calls.push({ password, extras }); return Promise.resolve({}); },
  });

  open('new');
  const mask = sandbox.panel.children[sandbox.panel.children.length - 1];
  const wrap = mask.querySelector('#wbs-transfer-password-wrap');
  assert.equal(wrap.hidden, true, '默认不设密码时密码框收起');
  mask.querySelector('#wbs-transfer-confirm').listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[0].password, '', '不设密码时不能把空值当密码传下去');
  assert.equal(calls[0].extras.format, 'new');

  open('new');
  const typed = sandbox.panel.children[sandbox.panel.children.length - 1];
  const toggle = typed.querySelector('#wbs-transfer-password-toggle');
  toggle.checked = true;
  toggle.listeners.change[0]();
  assert.equal(typed.querySelector('#wbs-transfer-password-wrap').hidden, false, '打开开关后密码框展开');
  typed.querySelector('#wbs-transfer-confirm').listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, '密码为空时不能提交');
  typed.querySelector('#wbs-transfer-password').value = 'pw';
  typed.querySelector('#wbs-transfer-confirm').listeners.click[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[1].password, 'pw', '开启密码后必须把密码交给导出接口');

  // 选旧版：密码开关被锁定为开，且不能免密码。
  open('legacy');
  const legacyMask = sandbox.panel.children[sandbox.panel.children.length - 1];
  const legacyToggle = legacyMask.querySelector('#wbs-transfer-password-toggle');
  assert.equal(legacyToggle.checked, true, '旧版格式必须带密码');
  assert.equal(legacyToggle.disabled, true, '旧版格式不允许关掉密码');
  assert.equal(legacyMask.querySelector('#wbs-transfer-password-wrap').hidden, false);
});

// 前端必须把「没设密码」翻译成 passwordless，旧版一律不带这个标记。
test('会话导出对话框把无密码导出标记为 passwordless', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = source.indexOf('function openSessionExportDialog(ids, label) {');
  assert.ok(start > 0, '导出对话框实现必须可定位');
  const block = source.slice(start, start + 2200);
  assert.match(block, /passwordOptional: true/, '会话导出必须允许不设密码');
  assert.match(block, /forcePassword: true/, '旧版格式必须锁定密码');
  assert.match(block, /passwordless: !legacy && !password/, '无密码导出要标记 passwordless，旧版不得标记');
});

// 无密码新版包（WDSU）导入时不该再让人对着空密码框：密码区整块收起。
test('导入无密码备份直接显示导入，密码区收起', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(source, /magic === 'WDSU\\r\\n\\x1a\\n'/, '导入端必须识别无密码 magic');
  assert.match(source, /passwordHidden: probe\.noPassword/, '无密码包必须收起密码区');
  assert.match(source, /if \(passwordHidden\) return false;/, '收起后不能把隐藏输入框当成必填');
});

// 不设密码的导出：magic 换成 WDSU，密钥来自公开口令，读端识别后不再要密码。
test('无密码新版包自动识别，导入不需要密码', async (t) => {
  const dir = temporaryDir(t);
  const session = sessionFixture(dir, 'sess-open', 24);
  const file = path.join(dir, 'open.wds');
  await writeSessionTransfer(file, [session], '', { passwordless: true });
  const head = Buffer.alloc(8);
  const handle = fs.openSync(file, 'r');
  try { fs.readSync(handle, head, 0, 8, 0); } finally { fs.closeSync(handle); }
  assert.equal(head.toString('latin1'), 'WDSU\r\n\x1a\n', '无密码包要自己的 magic，导入端才能自动判断');
  const read = await readSessionTransfer(file, '', path.join(dir, 'staging-open'));
  assert.equal(read.sessions.length, 1);
  assert.equal(read.sessions[0].files.length, 1);
  // 有密码包仍必须给密码：不能因为支持无密码就放宽老包。
  const locked = path.join(dir, 'locked.wds');
  await writeSessionTransfer(locked, [session], 'pw');
  await assert.rejects(readSessionTransfer(locked, '', path.join(dir, 'staging-locked')), /密码不能为空/);
});

test('旧版兼容导出禁止无密码，带密码信封仍按用户密码校验', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'sess-open.jsonl');
  fs.writeFileSync(source, '{"type":"user"}\n');
  const sessions = [{
    record: { id: '22222222-2222-4222-8222-222222222222', title: '旧版' },
    files: [{ path: 'projects/p/22222222-2222-4222-8222-222222222222.jsonl', source, size: 16 }],
  }];
  const file = path.join(dir, 'open-legacy.json');
  await assert.rejects(
    writeLegacySessionTransfer(file, sessions, '', { passwordless: true }),
    /不允许无密码/
  );
  // 正常带密码的旧版信封：仍按用户密码校验，不能被无密码路径顺带放宽。
  const lockedFile = path.join(dir, 'locked-legacy.json');
  await writeLegacySessionTransfer(lockedFile, sessions, 'pw');
  const lockedText = await fs.promises.readFile(lockedFile, 'utf8');
  assert.equal(JSON.parse(lockedText).protected, true);
  assert.throws(() => openEncryptedExport(lockedText, 'sessions', '', 'workbuddy-cn'), /密码不能为空/);
  const payload = openEncryptedExport(lockedText, 'sessions', 'pw', 'workbuddy-cn');
  assert.equal(payload.sessions.length, 1);
});

test('旧版导出在读取前按 stat 大小拦截单文件超限', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'big.jsonl');
  fs.writeFileSync(source, 'x');
  const sessions = [{
    record: { id: '33333333-3333-4333-8333-333333333333', title: '旧版' },
    files: [{ path: 'projects/p/33333333-3333-4333-8333-333333333333.jsonl', source, size: 1 }],
  }];
  const originalStat = fs.promises.stat;
  const originalReadFile = fs.promises.readFile;
  let readCount = 0;
  fs.promises.stat = async function patchedStat(file, ...rest) {
    if (path.resolve(String(file)) === path.resolve(source)) return { isFile: () => true, size: 161 * 1024 * 1024 };
    return originalStat.call(fs.promises, file, ...rest);
  };
  fs.promises.readFile = async function patchedReadFile(...args) {
    readCount += 1;
    return originalReadFile.apply(fs.promises, args);
  };
  try {
    await assert.rejects(
      writeLegacySessionTransfer(path.join(dir, 'legacy.json'), sessions, 'pw-123456'),
      /160MB/
    );
    assert.equal(readCount, 0, '超限必须在 readFile 之前拒绝，不能先读进内存');
  } finally {
    fs.promises.stat = originalStat;
    fs.promises.readFile = originalReadFile;
  }
});

test('旧版导出读取失败返回固定中文错误且不泄露本机路径', async (t) => {
  const dir = temporaryDir(t);
  const source = path.join(dir, 'missing', 'secret', 'file.jsonl');
  const sessions = [{
    record: { id: '44444444-4444-4444-8444-444444444444', title: '旧版' },
    files: [{ path: 'projects/p/44444444-4444-4444-8444-444444444444.jsonl', source, size: 1 }],
  }];
  await assert.rejects(
    writeLegacySessionTransfer(path.join(dir, 'legacy.json'), sessions, 'pw-123456'),
    (error) => {
      assert.equal(String(error.message).includes(dir), false, '错误信息不能带本机路径');
      assert.match(error.message, /读取会话文件失败/);
      return true;
    }
  );
});

test('导入对 null/畸形归档元数据抛固定中文校验错误而非 TypeError', async (t) => {
  const dir = temporaryDir(t);
  const cases = [
    ['root-null', [null]],
    ['root-array', [[]]],
    ['meta-null', [{ type: 'archive', version: 4, count: 1 }, null]],
    ['record-null', [{ type: 'archive', version: 4, count: 1 }, { type: 'session', record: null, count: 0 }]],
    ['record-array', [{ type: 'archive', version: 4, count: 1 }, { type: 'session', record: [], count: 0 }]],
  ];
  for (const [name, frames] of cases) {
    const file = path.join(dir, name + '.wds');
    fs.writeFileSync(file, rawArchiveFile(frames, 'pw-123456'));
    await assert.rejects(
      readSessionTransfer(file, 'pw-123456', path.join(dir, 'staging-' + name)),
      (error) => {
        assert.equal(error instanceof TypeError, false, name + ' 不能抛裸 TypeError');
        assert.match(error.message, /会话归档元数据无效/);
        return true;
      }
    );
  }
});

test('导出接口把 passwordless 传给任务，旧版仍强制密码', () => {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/sessions/export')");
  assert.ok(start > 0);
  const body = daemonSource.slice(start, start + 1200);
  assert.match(body, /const passwordless = !!\(body && body\.passwordless === true\) && !legacy;/, '旧版一律不认无密码');
  assert.match(body, /sessionExportJobs\.start\(ids, body\.password, \{ withoutAttachments, legacy, passwordless \}\)/);
  assert.match(body, /exportSessions\(body && body\.ids, body && body\.password, \{ withoutAttachments, legacy, passwordless \}\)/);
});
