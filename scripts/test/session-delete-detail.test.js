'use strict';
// 维护者补完 #84 的 P1：删除路由 500 返回脱敏 detail + retryable，
// 前端 toast 优先展示后端 detail；日志同时带出 rollbackError / cause。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SCRIPT_DIR = path.join(__dirname, '..');
const daemon = fs.readFileSync(path.join(SCRIPT_DIR, 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const inject = fs.readFileSync(path.join(SCRIPT_DIR, 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function deleteCatchSandbox() {
  const routeStart = daemon.indexOf("if (req.method === 'POST' && p === '/api/sessions/delete') {");
  assert.ok(routeStart > 0, '必须能定位到删除路由');
  const catchOpen = daemon.indexOf('      } catch (e) {', routeStart);
  assert.ok(catchOpen > routeStart, '删除路由必须有 catch 块');
  const catchClose = daemon.indexOf('      } finally {', catchOpen);
  assert.ok(catchClose > catchOpen, '删除路由 catch 后必须有 finally');
  const catchBody = daemon.slice(catchOpen + '      } catch (e) {'.length, catchClose);

  const redactStart = daemon.indexOf('function redactDiagnosticText(value, maxLength = 2500) {');
  const redactEnd = daemon.indexOf('\nfunction shouldPersistBreadcrumb', redactStart);
  assert.ok(redactStart > 0 && redactEnd > redactStart, '必须能定位到 redactDiagnosticText');
  const redactSource = daemon.slice(redactStart, redactEnd);

  const logs = [];
  let response = null;
  const sandbox = {
    log: (msg) => logs.push(String(msg)),
    json: (res, code, obj) => { response = { code, obj }; },
    res: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(
    redactSource + '\nthis.__catchDelete = function (e) {' + catchBody + '};',
    sandbox
  );
  return {
    run(error) {
      logs.length = 0;
      response = null;
      sandbox.__catchDelete(error);
      return { logs: logs.slice(), response };
    },
  };
}

test('删除路由 500：返回脱敏 detail 与 retryable，日志带出回滚与 cause 且不泄露凭据', () => {
  const sandbox = deleteCatchSandbox();
  const error = new Error('database is locked token=secret123 Authorization: Bearer abcdef');
  error.rollbackError = '回滚写入失败 cookie=sessionid=xyz';
  error.cause = new Error('底层原因 password=hunter2');
  const { logs, response } = sandbox.run(error);

  assert.equal(response.code, 500);
  assert.equal(response.obj.ok, false);
  assert.equal(response.obj.error, '删除会话失败');
  assert.equal(response.obj.retryable, true, '500 应标记可重试');
  assert.equal(typeof response.obj.detail, 'string');
  assert.ok(response.obj.detail.length > 0, 'detail 不能为空');
  assert.match(response.obj.detail, /database is locked/);
  assert.doesNotMatch(response.obj.detail, /secret123|abcdef/, 'detail 必须脱敏');

  const line = logs.join('\n');
  assert.match(line, /删除失败: /);
  assert.match(line, /回滚错误=/, '日志必须带出 rollbackError');
  assert.match(line, /原因=/, '日志必须带出 cause');
  assert.doesNotMatch(line, /secret123|abcdef|sessionid=xyz|hunter2/, '日志必须脱敏');
});

test('删除路由 409：仍返回可读的专用文案，不附带 500 的 detail/retryable', () => {
  const sandbox = deleteCatchSandbox();
  const error = new Error('账号正在切换 请稍后');
  const { response } = sandbox.run(error);
  assert.equal(response.code, 409);
  assert.equal(response.obj.error, '账号正在切换 请稍后重试');
  assert.equal('detail' in response.obj, false);
  assert.equal('retryable' in response.obj, false);
});

function fakeEl() {
  const classes = new Set();
  return {
    textContent: '', innerHTML: '', disabled: false, onclick: null,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute() {}, removeAttribute() {}, focus() {},
  };
}

function modalSandbox(apiResult) {
  const block = inject.slice(
    inject.indexOf('    function openDeleteModal(ids) {'),
    inject.indexOf('    function selectedSessIds() {')
  );
  assert.ok(block, 'openDeleteModal 实现必须可定位');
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
      if (body.preview) {
        return Promise.resolve({ total: 3, accounts: 2, bytes: 2048, keptDisconnected: 1, cascaded: 2, previewToken: 'tok' });
      }
      if (apiResult && apiResult.reject) {
        const error = new Error(apiResult.message || '请求失败');
        error.payload = apiResult.payload;
        error.status = apiResult.status;
        return Promise.reject(error);
      }
      return Promise.resolve({ deleted: 3, cascaded: 2 });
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
  return { sandbox, els, calls };
}

async function triggerDeleteFailure(apiResult) {
  const { sandbox, els, calls } = modalSandbox(apiResult);
  sandbox.openDeleteModal(['sess-1']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  els.ok.onclick();
  await new Promise((resolve) => setTimeout(resolve, 760));
  els.ok.onclick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  return calls;
}

test('前端 toast：500 优先展示后端脱敏 detail', async () => {
  const calls = await triggerDeleteFailure({
    reject: true,
    status: 500,
    message: '删除会话失败',
    payload: { ok: false, error: '删除会话失败', detail: '数据库被占用 请稍后重试', retryable: true },
  });
  assert.equal(calls.some((call) => call.toast === '删除失败: 数据库被占用 请稍后重试'), true,
    'toast 必须展示 detail，而不是固定文案：' + JSON.stringify(calls.filter((c) => c.toast)));
});

test('前端 toast：没有 detail 时回退到后端 error 文案', async () => {
  const calls = await triggerDeleteFailure({
    reject: true,
    status: 409,
    message: '账号正在切换 请稍后重试',
    payload: { ok: false, error: '账号正在切换 请稍后重试' },
  });
  assert.equal(calls.some((call) => call.toast === '删除失败: 账号正在切换 请稍后重试'), true,
    '无 detail 时仍要展示 error.message：' + JSON.stringify(calls.filter((c) => c.toast)));
});
