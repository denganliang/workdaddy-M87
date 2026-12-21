'use strict';

// 客户端临时文件清理的只读预览：返回可清理数量、字节数与逐项清单，
// 但文件名与内容仍留在模块内，不随接口下发到渲染进程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clientTemp = require('../client-temp.js');
const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function sliceInject(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, '找不到源码片段: ' + from);
  return injectSource.slice(start, end);
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeElement() {
  const handlers = {};
  return {
    tagName: 'DIV',
    isConnected: true,
    attrs: {},
    children: [],
    handlers: handlers,
    className: '',
    textContent: '',
    innerHTML: '',
    style: {},
    disabled: false,
    focused: false,
    removed: false,
    onclick: null,
    classList: {
      _set: {},
      add: function (name) { this._set[name] = true; },
      remove: function (name) { delete this._set[name]; },
      contains: function (name) { return !!this._set[name]; },
    },
    setAttribute: function (k, v) { this.attrs[k] = String(v); },
    getAttribute: function (k) { return k in this.attrs ? this.attrs[k] : null; },
    removeAttribute: function (k) { delete this.attrs[k]; },
    addEventListener: function (type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    removeEventListener: function (type, fn) { handlers[type] = (handlers[type] || []).filter((f) => f !== fn); },
    appendChild: function (child) { this.children.push(child); return child; },
    querySelector: function (sel) { return (this._q && this._q[sel]) || null; },
    querySelectorAll: function (sel) { return (this._qa && this._qa[sel]) || []; },
    focus: function () { this.focused = true; },
    remove: function () { this.removed = true; this.isConnected = false; },
  };
}

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-client-temp-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('客户端临时文件预览返回匿名清单，不回传文件名', async (t) => {
  const dataDir = tempDataDir(t);
  const systemTemp = tempDataDir(t);
  const root = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  fs.mkdirSync(root, { recursive: true });
  const old = new Date(Date.now() - 10 * 86400000);
  fs.writeFileSync(path.join(root, 'secret-temp-upload.txt'), Buffer.alloc(1536, 1));
  fs.utimesSync(path.join(root, 'secret-temp-upload.txt'), old, old);
  fs.writeFileSync(path.join(root, 'fresh.txt'), 'new');
  fs.mkdirSync(path.join(root, 'old-cache-dir'));
  fs.writeFileSync(path.join(root, 'old-cache-dir', 'data.bin'), Buffer.alloc(2048, 2));
  fs.utimesSync(path.join(root, 'old-cache-dir', 'data.bin'), old, old);
  fs.utimesSync(path.join(root, 'old-cache-dir'), old, old);
  fs.mkdirSync(path.join(root, 'workbuddy-update-123'));
  fs.writeFileSync(path.join(root, 'workbuddy-update-123', 'Setup.exe'), Buffer.alloc(4096, 3));
  fs.utimesSync(path.join(root, 'workbuddy-update-123', 'Setup.exe'), old, old);
  fs.utimesSync(path.join(root, 'workbuddy-update-123'), old, old);

  const data = await clientTemp.inspectClientTemp(dataDir, { id: 'workbuddy-cn' }, 'win32', { systemTempDir: systemTemp });
  assert.equal(data.supported, true);
  assert.equal(data.pending, false);
  assert.equal(data.cleanableCount, 2, '只有超过 7 天未修改的项目可清理');
  assert.equal(data.listTruncated, false);
  assert.equal(data.cleanableItems.length, 2);
  assert.ok(data.cleanableBytes > 0);
  for (const item of data.cleanableItems) {
    assert.equal(typeof item.bytes, 'number');
    assert.ok(item.modifiedAt > 0, '每条要带修改时间供确认框展示');
    assert.equal(item.name, undefined, '临时项目文件名不能离开模块');
  }
  const serialized = JSON.stringify(data);
  assert.doesNotMatch(serialized, /secret-temp-upload|old-cache-dir|workbuddy-update-123/, '接口响应不能泄露临时项目名称');
  assert.doesNotMatch(serialized, /fresh\.txt/, '近期文件不在清理范围，也不应出现在清单里');
});

test('CodeDaddy 使用独立临时目录与系统临时目录里的产品前缀目录，清理范围与匿名清单与 WorkDaddy 一致', async (t) => {
  const dataDir = tempDataDir(t);
  const systemTemp = tempDataDir(t);
  const root = path.join(dataDir, 'client-tmp', 'codebuddy-cn');
  fs.mkdirSync(root, { recursive: true });
  const old = new Date(Date.now() - 10 * 86400000);
  fs.writeFileSync(path.join(root, 'secret-code-artifact.bin'), Buffer.alloc(4096, 4));
  fs.utimesSync(path.join(root, 'secret-code-artifact.bin'), old, old);
  fs.mkdirSync(path.join(root, 'codebuddy-update-42'));
  fs.writeFileSync(path.join(root, 'codebuddy-update-42', 'Setup.exe'), Buffer.alloc(2048, 5));
  fs.utimesSync(path.join(root, 'codebuddy-update-42', 'Setup.exe'), old, old);
  fs.utimesSync(path.join(root, 'codebuddy-update-42'), old, old);
  fs.writeFileSync(path.join(root, 'fresh.tmp'), 'new');
  // 未通过启动器隔离时 CodeDaddy 会把临时文件写进系统临时目录的 codebuddy-* 目录。
  fs.mkdirSync(path.join(systemTemp, 'codebuddy-system-cache'));
  fs.writeFileSync(path.join(systemTemp, 'codebuddy-system-cache', 'secret-system.bin'), Buffer.alloc(1024, 6));
  fs.utimesSync(path.join(systemTemp, 'codebuddy-system-cache', 'secret-system.bin'), old, old);
  fs.utimesSync(path.join(systemTemp, 'codebuddy-system-cache'), old, old);
  fs.mkdirSync(path.join(systemTemp, 'workbuddy-other'));
  fs.writeFileSync(path.join(systemTemp, 'workbuddy-other', 'other.bin'), Buffer.alloc(512, 7));
  fs.utimesSync(path.join(systemTemp, 'workbuddy-other', 'other.bin'), old, old);
  fs.utimesSync(path.join(systemTemp, 'workbuddy-other'), old, old);

  const data = await clientTemp.inspectClientTemp(dataDir, { id: 'codebuddy-cn' }, 'win32', { systemTempDir: systemTemp });
  assert.equal(data.supported, true);
  assert.equal(data.cleanableCount, 2, 'CodeDaddy 也按 7 天清理过期项目并保留更新缓存');
  assert.equal(data.cleanableBytes, 4096 + 1024);
  assert.equal(data.cleanableItems.length, 2);
  assert.equal(data.files, 4, '只统计隔离目录与 codebuddy- 前缀，不混入 workbuddy- 与更新缓存外内容');
  assert.deepEqual(Object.keys(data.cleanableItems[0]).sort(), ['bytes', 'modifiedAt']);
  const serialized = JSON.stringify(data);
  assert.doesNotMatch(serialized, /secret-code-artifact|codebuddy-update-42|fresh\.tmp|secret-system|workbuddy-other/,
    '接口响应不能泄露 CodeDaddy 临时项目名称');
});

test('不支持的平台或自定义目标不扫描目录也不给清单', async (t) => {
  const dataDir = tempDataDir(t);
  for (const [profile, platform] of [
    [{ id: 'codebuddy-cn' }, 'darwin'],
    [{ id: 'codebuddy-cn', customTarget: true }, 'win32'],
    [{ id: 'unknown-client' }, 'win32'],
  ]) {
    const data = await clientTemp.inspectClientTemp(dataDir, profile, platform);
    assert.equal(data.supported, false);
    assert.equal(data.cleanableItems, undefined);
  }
});

function cleanupEmptyHarness(options = {}) {
  const calls = { api: [], toasts: [], confirms: [] };
  const cleanEmptyButton = makeElement();
  cleanEmptyButton.textContent = '清理空壳会话';
  const retentionSelect = makeElement();
  retentionSelect.value = 'off';
  const sandbox = {
    cleanEmptyButton: cleanEmptyButton,
    retentionSelect: retentionSelect,
    retentionBusy: false,
    retentionIsCodeDaddy: options.retentionIsCodeDaddy === true,
    automationState: { retentionValue: options.retentionValue || 'off' },
    wbsCleanupTr: function (value) { return value; },
    api: function (url, opts) {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url: url, body: body });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (url === '/api/automations/session-retention') {
        if (body && body.preview) return Promise.resolve(options.retentionPreview || {});
        return Promise.resolve(options.retentionConfirm || { ok: true });
      }
      if (body && body.preview) return Promise.resolve(options.preview || {});
      return Promise.resolve(options.confirm || { deleted: 2 });
    },
    toast: function (msg, isError) { calls.toasts.push({ msg: msg, isError: isError }); },
    root: {},
    previewEnsureAccounts: function () { return Promise.resolve([{ uid: 'U1', nickname: '甲' }]); },
    previewAccountLabel: function (uid, accounts) {
      const hit = accounts.find((item) => item.uid === uid);
      return hit ? hit.nickname : '未知账号';
    },
    wbsFormatListTime: function (ms) { return ms ? '2026/12/01 10:00' : ''; },
    wbsConfirm: function (opts) { calls.confirms.push(opts); },
    refreshSessionsSilently: function () {},
    Promise: Promise, JSON: JSON, Number: Number, String: String, Array: Array, Object: Object, Error: Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject(
    'function applyRetentionState() {',
    "if (retentionSelect) retentionSelect.addEventListener('change', saveAutomationRetention);"
  ), sandbox, { filename: 'inject-cleanup-empty.js' });
  return { sandbox: sandbox, calls: calls, cleanEmptyButton: cleanEmptyButton, retentionSelect: retentionSelect };
}

test('空壳会话清理先预览再列清单，截断说明与确认请求一致', async () => {
  const h = cleanupEmptyHarness({
    preview: { items: [{ id: 's1', userId: 'U1', createdAt: 1764554400000 }], total: 12, hasMore: true },
    confirm: { deleted: 3, hasMore: false },
  });
  h.sandbox.cleanupEmptySessions();
  await flush();
  assert.deepEqual(h.calls.api[0], { url: '/api/sessions/cleanup-empty', body: { preview: true } }, '必须先请求只读预览');
  assert.equal(h.calls.confirms.length, 1, '有可清理项才弹确认框');
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理空壳会话');
  assert.equal(confirm.okText, '清理');
  assert.ok(confirm.lines.includes('只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后先进入回收站 7 天后永久删除'));
  assert.ok(confirm.lines.includes('将清理 12 个空壳会话'));
  assert.equal(confirm.list.length, 1);
  assert.equal(confirm.list[0].title, '空壳会话 s1');
  assert.match(confirm.list[0].sub, /所属账号 甲 创建于 2026\/12\/01 10:00/);
  assert.equal(confirm.listMore, '仅列出前 1 个 共 12 个');
  assert.equal(h.calls.api.length, 1, '确认前不能发起清理请求');
  assert.equal(h.sandbox.retentionBusy, false, '弹出确认后按钮状态复位');
  assert.equal(h.cleanEmptyButton.textContent, '清理空壳会话');

  confirm.onConfirm();
  await flush();
  assert.deepEqual(h.calls.api[1], { url: '/api/sessions/cleanup-empty', body: { confirm: true } });
  assert.equal(h.calls.toasts[0].msg, '已清理 3 个空壳会话');
});

test('空壳会话为空时不弹确认框，读取失败只提示不降级清理', async () => {
  const empty = cleanupEmptyHarness({ preview: { items: [], total: 0 } });
  empty.sandbox.cleanupEmptySessions();
  await flush();
  assert.equal(empty.calls.confirms.length, 0, '空清单不弹确认');
  assert.equal(empty.calls.api.length, 1, '空清单不发起清理');
  assert.equal(empty.calls.toasts[0].msg, '没有可清理的空壳会话');
  assert.equal(empty.sandbox.retentionBusy, false);
  assert.equal(empty.cleanEmptyButton.textContent, '清理空壳会话');
  assert.equal(empty.cleanEmptyButton.disabled, false, '空清单后按钮恢复可用');

  const failed = cleanupEmptyHarness({ fail: true });
  failed.sandbox.cleanupEmptySessions();
  await flush();
  assert.equal(failed.calls.confirms.length, 0, '预览失败不弹确认');
  assert.equal(failed.calls.api.length, 1, '预览失败不能降级成确认清理');
  assert.equal(failed.calls.toasts.length, 1);
  assert.equal(failed.calls.toasts[0].isError, true);
  assert.match(failed.calls.toasts[0].msg, /^读取空壳会话失败/);
  assert.equal(failed.sandbox.retentionBusy, false, '失败后按钮状态复位');
  assert.equal(failed.cleanEmptyButton.disabled, false, '失败后按钮恢复可点');
});

test('空壳会话清理在 CodeDaddy 文案与本批还有更多分支下给出正确说明', async () => {
  // 本批条数与总数相等时仍要按 hasMore 提示还有下一批，不能被 total>rows.length 分支抢先覆盖。
  const h = cleanupEmptyHarness({
    retentionIsCodeDaddy: true,
    preview: { items: [{ id: 's1', userId: 'U1', createdAt: 1764554400000 }], total: 1, hasMore: true },
  });
  h.sandbox.cleanupEmptySessions();
  await flush();
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.ok(confirm.lines.includes('只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后无法恢复'), 'CodeDaddy 没有回收站，提示无法恢复');
  assert.ok(!confirm.lines.includes('只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后先进入回收站 7 天后永久删除'), '不能误用带回收站的文案');
  assert.equal(confirm.listMore, '本批之后还有更多空壳会话', '总数与清单条数相同但 hasMore 时给下一批说明');
  assert.equal(h.cleanEmptyButton.disabled, false, '弹确认后按钮恢复可用');
});

test('自动化保留调整取消时不提交清理并恢复档位与按钮', async () => {
  const h = cleanupEmptyHarness({
    retentionIsCodeDaddy: true,
    retentionValue: 'off',
    retentionPreview: { ok: true, items: [{ id: 's1', userId: 'U1', updatedAt: 1764554400000 }], total: 1 },
  });
  h.retentionSelect.value = '2';
  h.sandbox.saveAutomationRetention();
  await flush();
  assert.equal(h.calls.api.length, 1, '只发出只读预览请求');
  assert.equal(h.calls.api[0].url, '/api/automations/session-retention');
  assert.equal(h.calls.api[0].body.preview, true);
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '调整自动化会话保留');
  assert.ok(confirm.lines.includes('自动化任务新建的会话只保留最近几次 更早的直接删除 最近一次与运行中的会话不自动清理 失败会话最多保留最近 5 条 该客户端没有回收站'));
  assert.equal(h.cleanEmptyButton.disabled, true, '等待确认期间清理按钮禁用');
  assert.equal(h.retentionSelect.disabled, true, '等待确认期间档位下拉禁用');
  assert.equal(typeof confirm.onCancel, 'function', '确认框必须提供取消回调');
  confirm.onCancel();
  assert.equal(h.calls.api.length, 1, '取消不能发出 confirm 清理请求');
  assert.equal(h.sandbox.retentionBusy, false, '取消后释放忙碌状态');
  assert.equal(h.retentionSelect.value, 'off', '取消恢复原保留档位');
  assert.equal(h.retentionSelect.disabled, false, '取消后档位下拉恢复可用');
  assert.equal(h.cleanEmptyButton.disabled, false, '取消后清理按钮恢复可用');
});

function pruneHarness(options = {}) {
  const calls = { api: [], toasts: [], confirms: [], loaded: 0, closed: 0, rendered: [] };
  const mask = makeElement();
  const button = makeElement();
  button.textContent = '清理失效记录';
  const sandbox = {
    WBS_LANGUAGE: 'zh',
    wbsTranslateString: function (value) { return value; },
    previewEnsureAccounts: function () { return Promise.resolve([{ uid: 'U1', nickname: '甲' }]); },
    previewAccountLabel: function (uid, accounts) {
      const hit = accounts.find((item) => item.uid === uid);
      return hit ? hit.nickname : '未知账号';
    },
    api: function (url, opts) {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url: url, body: body, buttonDisabled: button.disabled, buttonText: button.textContent });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (body && body.preview) return Promise.resolve(options.plan || {});
      if (url === '/api/sessions/duplicates') return Promise.resolve(options.after || {});
      return Promise.resolve({ ok: true });
    },
    toast: function (msg, isError) { calls.toasts.push({ msg: msg, isError: isError }); },
    root: {},
    wbsConfirm: function (opts) { calls.confirms.push(opts); },
    loadSessions: function () { calls.loaded += 1; },
    sessionDuplicateIssueCount: function (data) {
      if (typeof options.issueCount === 'function') return options.issueCount(data);
      if (options.issueCount !== undefined) return options.issueCount;
      return 0;
    },
    closeSessionDuplicatesModal: function () { calls.closed += 1; },
    renderSessionDuplicatesModal: function (data) { calls.rendered.push(data); },
    Promise: Promise, JSON: JSON, Number: Number, String: String, Array: Array, Object: Object, Error: Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject(
    'function pruneSessionDuplicateEntries(mask, button) {',
    'function mergeSessionDuplicateMember(mask, button) {'
  ), sandbox, { filename: 'inject-prune.js' });
  return { sandbox: sandbox, calls: calls, mask: mask, button: button };
}

test('失效同步记录清理先预览再列失效成员与映射，确认后才提交', async () => {
  const plan = {
    removedMembers: 1,
    removedLineages: 1,
    removedCopies: 1,
    removedIndexes: 1,
    plan: {
      lineages: ['L1'],
      members: [{ id: 'M1', uid: 'U1', lineageId: 'L1' }],
      copies: [{ targetId: 'T1', targetUid: 'U1', lineageId: 'L1' }],
      indexes: [{ id: 'I1', uid: 'U1', lineageId: 'L1' }],
    },
  };
  const h = pruneHarness({ plan: plan });
  h.sandbox.pruneSessionDuplicateEntries(h.mask, h.button);
  assert.equal(h.calls.api.length, 0);
  await flush();
  assert.deepEqual(h.calls.api[0], {
    url: '/api/sessions/duplicates/prune',
    body: { preview: true },
    buttonDisabled: true,
    buttonText: '核对中',
  }, '预览期间按钮禁用并显示核对中');
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理失效同步记录');
  assert.equal(confirm.okText, '清理');
  assert.ok(confirm.lines.includes('只移除指向已不存在会话的同步记录 不删除会话文件'));
  assert.ok(confirm.lines.includes('将移除失效成员 1 个 失效会话组 1 个 映射 1 个 索引 1 个'));
  assert.deepEqual(Array.from(confirm.list, (row) => row.title), ['空会话组 L1', '失效成员 M1', '失效映射 T1', '失效索引 I1']);
  assert.match(confirm.list[0].sub, /没有成员/);
  assert.match(confirm.list[1].sub, /所属账号 甲 会话组 L1/);
  assert.equal(confirm.listMore, '', '四条以内不显示截断说明');
  assert.equal(h.button.disabled, false, '预览完成后恢复按钮');
  assert.equal(h.button.textContent, '清理失效记录');

  confirm.onConfirm();
  await flush();
  assert.deepEqual(h.calls.api[1], {
    url: '/api/sessions/duplicates/prune',
    body: { confirm: true },
    buttonDisabled: true,
    buttonText: '清理中',
  });
  assert.equal(h.calls.toasts[0].msg, '已清理失效记录');
  assert.equal(h.calls.loaded, 1);
  assert.equal(h.calls.closed, 1, '清理完成后重新检查并通过时关闭弹窗');
});

test('失效同步记录超过 100 条给出截断说明，空清单与读取失败不弹确认', async () => {
  const members = Array.from({ length: 101 }, (_, index) => ({ id: 'M' + index, uid: 'U1', lineageId: 'L1' }));
  const many = pruneHarness({ plan: { removedMembers: 101, plan: { members: members } } });
  many.sandbox.pruneSessionDuplicateEntries(many.mask, many.button);
  await flush();
  assert.equal(many.calls.confirms.length, 1);
  assert.equal(many.calls.confirms[0].list.length, 100, '清单最多显示 100 条');
  assert.equal(many.calls.confirms[0].listMore, '仅列出前 100 个 共 101 个');

  const empty = pruneHarness({ plan: { plan: { members: [], lineages: [], copies: [], indexes: [] } } });
  empty.sandbox.pruneSessionDuplicateEntries(empty.mask, empty.button);
  await flush();
  assert.equal(empty.calls.confirms.length, 0, '空清单不弹确认');
  assert.equal(empty.calls.api.length, 1, '空清单不发起确认清理');
  assert.equal(empty.calls.toasts[0].msg, '没有可清理的失效同步记录');
  assert.equal(empty.button.disabled, false);
  assert.equal(empty.button.textContent, '清理失效记录');

  const failed = pruneHarness({ fail: true });
  failed.sandbox.pruneSessionDuplicateEntries(failed.mask, failed.button);
  await flush();
  assert.equal(failed.calls.confirms.length, 0);
  assert.equal(failed.calls.api.length, 1, '读取失败不能降级清理');
  assert.equal(failed.calls.toasts[0].isError, true);
  assert.match(failed.calls.toasts[0].msg, /^读取失效同步记录失败/);
  assert.equal(failed.button.disabled, false, '读取失败恢复按钮');
  assert.equal(failed.button.textContent, '清理失效记录');
});

test('失效同步记录清理后仍有问题则重建弹窗列表而不是关闭', async () => {
  const plan = {
    removedMembers: 1,
    plan: { members: [{ id: 'M1', uid: 'U1', lineageId: 'L1' }] },
  };
  const after = {
    lineages: ['L2'],
    members: [{ id: 'M2', uid: 'U1', lineageId: 'L2' }],
  };
  const h = pruneHarness({ plan: plan, after: after, issueCount: 1 });
  h.sandbox.pruneSessionDuplicateEntries(h.mask, h.button);
  await flush();
  const confirm = h.calls.confirms[0];
  confirm.onConfirm();
  await flush();
  assert.equal(h.calls.api.length, 3, '确认后提交清理并重新拉取审计');
  assert.equal(h.calls.closed, 0, '仍有失效记录时不关闭弹窗');
  assert.deepEqual(h.calls.rendered, [after], '用最新审计结果重建弹窗列表');
  assert.equal(h.calls.toasts[0].msg, '已清理失效记录');
  assert.equal(h.calls.loaded, 1, '清理完成后刷新会话列表');
});

function purgeHarness(options = {}) {
  const calls = { api: [], toasts: [], modal: [], loaded: 0 };
  const titleEl = makeElement();
  const body = makeElement();
  const okBtn = makeElement();
  const cancelBtn = makeElement();
  const sessionsPane = {
    querySelector: function (sel) {
      return ({
        '#wbs-sess-modal-title': titleEl,
        '#wbs-sess-modal-body': body,
        '#wbs-sess-modal-ok': okBtn,
        '#wbs-sess-modal-cancel': cancelBtn,
      })[sel] || null;
    },
  };
  const sandbox = {
    sessionsPane: sessionsPane,
    sessionsState: { uid: 'U1', currentUid: 'U1' },
    WBS_LANGUAGE: 'zh',
    WBS_BRAND: 'WorkDaddy',
    wbsTranslateString: function (value) { return value; },
    esc: function (value) { return String(value == null ? '' : value); },
    showSessModal: function (open) { calls.modal.push(open); },
    previewEnsureAccounts: function () { return Promise.resolve([{ uid: 'U1', nickname: '甲' }]); },
    previewAccountLabel: function (uid, accounts) {
      const hit = accounts.find((item) => item.uid === uid);
      return hit ? hit.nickname : '未知账号';
    },
    wbsFormatListTime: function (ms) { return ms ? '2026/12/01 10:00' : ''; },
    api: function (url, opts) {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url: url, body: body });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (body && body.preview) return Promise.resolve(options.preview || {});
      return Promise.resolve(options.confirm || { purged: 3, filesRemoved: 5, skipped: 0, hasMore: false });
    },
    toast: function (msg, isError) { calls.toasts.push({ msg: msg, isError: isError }); },
    root: {},
    loadSessions: function () { calls.loaded += 1; },
    Promise: Promise, JSON: JSON, Number: Number, String: String, Array: Array, Object: Object, Error: Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject('function openPurgeDeletedModal() {', '// 删除即同步'), sandbox, { filename: 'inject-purge.js' });
  return { sandbox: sandbox, calls: calls, titleEl: titleEl, body: body, okBtn: okBtn, cancelBtn: cancelBtn };
}

test('已删除会话清理先预览再渲染清单，点永久清理只提交一次', async () => {
  const h = purgeHarness({
    preview: {
      items: [{ id: 's1', title: '旧会话', userId: 'U1', deletedAt: 1764554400000, cascade: true }],
      total: 40,
      cascaded: 2,
    },
  });
  h.sandbox.openPurgeDeletedModal();
  assert.equal(h.titleEl.textContent, '永久清理已删除会话');
  assert.equal(h.body.textContent, '正在核对删除范围');
  assert.equal(h.okBtn.disabled, true, '预览完成前不能点永久清理');
  assert.deepEqual(h.calls.modal, [true], '打开清理弹窗');
  await flush();
  assert.deepEqual(h.calls.api[0], {
    url: '/api/sessions/purge-deleted',
    body: { uid: 'U1', allAccounts: false, preview: true },
  }, '必须先请求只读预览');
  assert.equal(h.okBtn.disabled, false, '预览完成后按钮可用');
  assert.match(h.body.innerHTML, /class="wbs-confirm-list" role="list"/, '清单使用确认框同一套样式');
  assert.match(h.body.innerHTML, /wbs-confirm-list-main" data-wbs-i18n-skip="1">旧会话</);
  assert.match(h.body.innerHTML, /所属账号 甲 删除于 2026\/12\/01 10:00 同源副本 s1/);
  assert.match(h.body.innerHTML, /wbs-confirm-list-more" data-wbs-i18n-skip="1">仅列出前 1 个 共 40 个</);
  assert.match(h.body.innerHTML, /将永久清理 40 个会话 其中同源副本 2 个/);
  assert.equal(h.calls.api.length, 1, '预览前不能提交清理');

  h.okBtn.onclick();
  h.okBtn.onclick();
  await flush();
  assert.equal(h.calls.api.length, 2, '连点永久清理只提交一次');
  assert.deepEqual(h.calls.api[1], {
    url: '/api/sessions/purge-deleted',
    body: { uid: 'U1', allAccounts: false },
  });
  assert.match(h.calls.toasts[0].msg, /^已永久清理 3 个会话 5 项文件/);
  assert.deepEqual(h.calls.modal, [true, false], '清理完成后关闭弹窗');
  assert.equal(h.calls.loaded, 1);
});

test('已删除会话为空或预览失败时禁用清理并只提示', async () => {
  const empty = purgeHarness({ preview: { items: [], total: 0 } });
  empty.sandbox.openPurgeDeletedModal();
  await flush();
  assert.equal(empty.body.textContent, '没有需要清理的已删除会话');
  assert.equal(empty.okBtn.disabled, true, '空清单禁用永久清理');
  empty.okBtn.onclick();
  await flush();
  assert.equal(empty.calls.api.length, 1, '空清单不能提交清理');
  assert.equal(empty.calls.toasts.length, 0);

  const failed = purgeHarness({ fail: true });
  failed.sandbox.openPurgeDeletedModal();
  await flush();
  assert.equal(failed.body.textContent, '无法核对删除范围 请关闭后重试');
  assert.equal(failed.okBtn.disabled, true, '读取失败禁用永久清理');
  failed.okBtn.onclick();
  await flush();
  assert.equal(failed.calls.api.length, 1, '读取失败不能降级清理');
  assert.equal(failed.calls.toasts[0].isError, true);
  assert.match(failed.calls.toasts[0].msg, /^读取清理范围失败/);
});

function logsHarness(options = {}) {
  const calls = { api: [], toasts: [], confirms: [], closed: 0, reopened: [], created: 0 };
  const subtitle = makeElement();
  const list = makeElement();
  const closeBtn = makeElement();
  const clearBtn = makeElement();
  const mask = makeElement();
  mask._q = {
    '.wbs-auto-modal-subtitle': subtitle,
    '.wbs-auto-log-list': list,
    '.wbs-auto-modal-close': closeBtn,
    '#wbs-auto-clear-logs': clearBtn,
  };
  const selectorPresence = {
    '.wbs-auto-modal-subtitle': /class="[^"]*\bwbs-auto-modal-subtitle\b/,
    '.wbs-auto-log-list': /class="[^"]*\bwbs-auto-log-list\b/,
    '.wbs-auto-modal-close': /class="[^"]*\bwbs-auto-modal-close\b/,
    '#wbs-auto-clear-logs': /\bid="wbs-auto-clear-logs"/,
  };
  // 只有真实 innerHTML 模板里存在对应节点时才返回替身，避免模板丢类后静默通过。
  mask.querySelector = function (sel) {
    const pattern = selectorPresence[sel];
    if (pattern && !pattern.test(this.innerHTML)) return null;
    return (this._q && this._q[sel]) || null;
  };
  const automationState = { runs: options.runs || [] };
  const sandbox = {
    document: {
      createElement: function () {
        calls.created += 1;
        return calls.created === 1 ? mask : makeElement();
      },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
    panel: { appendChild: function () {} },
    root: {},
    WBS_LANGUAGE: 'zh',
    wbsCleanupTr: function (value) { return value; },
    wbsBuiltinAutomationText: function () { return true; },
    applyI18n: function () {},
    closePanelModal: function (target) { calls.closed += 1; calls.closedMask = target; },
    automationState: automationState,
    toast: function (msg, isError) { calls.toasts.push({ msg: msg, isError: isError }); },
    api: function (url, opts) {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url: url, body: body });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (body && body.preview) return Promise.resolve(options.preview || {});
      return Promise.resolve({ ok: true });
    },
    wbsConfirm: function (opts) { calls.confirms.push(opts); },
    Promise: Promise, JSON: JSON, Number: Number, String: String, Array: Array, Object: Object, Error: Error, Date: Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject('function showAutomationLogs(task) {', 'function showEditor(task) {'), sandbox, { filename: 'inject-logs.js' });
  return {
    sandbox: sandbox,
    calls: calls,
    mask: mask,
    subtitle: subtitle,
    list: list,
    closeBtn: closeBtn,
    clearBtn: clearBtn,
    automationState: automationState,
  };
}

test('清除运行日志先预览再列记录，确认后才提交并只保留运行中记录', async () => {
  const items = Array.from({ length: 101 }, (_, index) => ({
    startedAt: 1764554400000 + index * 1000,
    finishedAt: 1764554460000 + index * 1000,
    status: index === 0 ? 'success' : 'failed',
  }));
  const h = logsHarness({
    runs: [
      { taskId: 'T1', status: 'success' },
      { taskId: 'T1', status: 'running' },
      { taskId: 'T2', status: 'success' },
    ],
    preview: { items: items },
  });
  const showLogs = h.sandbox.showAutomationLogs;
  showLogs({ id: 'T1', name: '任务甲' });
  assert.match(h.mask.innerHTML, /id="wbs-auto-log-title"[^>]*>运行日志</, '日志弹窗标题出现在真实模板中');
  assert.match(h.mask.innerHTML, /class="wbs-auto-log-list"/, '日志列表容器出现在真实模板中');
  assert.equal(h.subtitle.textContent, '任务甲', '弹窗副标题展示任务名');
  assert.equal(h.list.children.length, 2, '按任务过滤后只渲染任务甲的 2 条运行记录，不混入任务乙');
  assert.deepEqual(
    h.list.children.map((row) => row.children[0].children[0].textContent),
    ['已成功', '运行中'],
    '日志列表 DOM 按运行状态渲染标题'
  );
  assert.match(h.list.children[1].children[2].textContent, /暂无执行日志/, '没有日志输出时给出占位说明');
  h.clearBtn.handlers.click[0]();
  await flush();
  assert.deepEqual(h.calls.api[0], {
    url: '/api/automations/logs/clear',
    body: { taskId: 'T1', preview: true },
  }, '必须先请求只读预览');
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清除运行日志');
  assert.equal(confirm.okText, '清除');
  assert.deepEqual([...confirm.lines], ['仅清除已结束的运行记录']);
  assert.equal(confirm.list.length, 100, '清单最多显示 100 条');
  assert.match(confirm.list[0].title, /^已成功 /);
  assert.match(confirm.list[0].sub, /^结束时间 /);
  assert.equal(confirm.list[1].title.startsWith('失败 '), true);
  assert.equal(confirm.listMore, '仅列出前 100 个 共 101 个');
  assert.equal(h.calls.api.length, 1, '确认前不能清除日志');

  h.sandbox.showAutomationLogs = function (task) { h.calls.reopened.push(task); };
  confirm.onConfirm();
  await flush();
  assert.deepEqual(h.calls.api[1], {
    url: '/api/automations/logs/clear',
    body: { taskId: 'T1' },
  });
  assert.equal(h.calls.closed, 1, '清除完成后关闭旧日志弹窗');
  assert.equal(h.calls.reopened.length, 1, '清除完成后重新打开日志弹窗');
  assert.deepEqual(h.automationState.runs.map((run) => run.taskId + ':' + run.status), ['T1:running', 'T2:success']);
});

test('运行日志为空或预览失败时不弹确认也不清除', async () => {
  const empty = logsHarness({ preview: { items: [] } });
  empty.sandbox.showAutomationLogs({ id: 'T1', name: '任务甲' });
  empty.clearBtn.handlers.click[0]();
  await flush();
  assert.equal(empty.calls.confirms.length, 0, '没有日志不弹确认');
  assert.equal(empty.calls.api.length, 1, '没有日志不发起清除');
  assert.equal(empty.calls.toasts[0].msg, '没有可清除的运行日志');

  const failed = logsHarness({ fail: true });
  failed.sandbox.showAutomationLogs({ id: 'T1', name: '任务甲' });
  failed.clearBtn.handlers.click[0]();
  await flush();
  assert.equal(failed.calls.confirms.length, 0);
  assert.equal(failed.calls.api.length, 1, '读取失败不能降级清除');
  assert.equal(failed.calls.toasts[0].isError, true);
  assert.match(failed.calls.toasts[0].msg, /^读取运行日志失败/);
});
