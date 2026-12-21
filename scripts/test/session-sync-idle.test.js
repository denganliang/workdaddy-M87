'use strict';

// C1 回归：切号/同步遇到运行中会话先轮询等待空闲（默认最长 60 秒），支持取消钩子；
// 原实现立即抛错中止整轮切号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function extractSessionIdle() {
  const start = daemonSource.indexOf('const SESSION_SYNC_IDLE_WAIT_MS = 60000;');
  const end = daemonSource.indexOf('async function assertAccountSwitchIdle() {');
  assert.ok(start > 0 && end > start, '找不到会话空闲等待函数');
  return daemonSource.slice(start, end);
}

function makeSandbox(overrides = {}) {
  const state = {
    logs: [],
    busySeq: [false],
    busyCalls: 0,
    codeBuddyItems: [],
  };
  if (Array.isArray(overrides.codeBuddyItems)) state.codeBuddyItems = overrides.codeBuddyItems;
  const sandbox = {
    PROFILE: { kind: 'workbuddy' },
    cdp: { connected: true },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    log: (line) => state.logs.push(line),
    cdpSend: async () => {
      state.busyCalls += 1;
      const value = state.busySeq.length > 1 ? state.busySeq.shift() : state.busySeq[0];
      if (value instanceof Error) throw value;
      if (value === 'INVALID_RESULT') return { result: { value: null } };
      if (value === 'EXCEPTION') return { exceptionDetails: { text: 'boom' }, result: {} };
      return { result: { value } };
    },
    codeBuddyNative: {
      sessionItems: async () => state.codeBuddyItems.map((item) => ({ value: JSON.stringify(item) })),
    },
    ...overrides,
  };
  vm.createContext(sandbox);
  vm.runInContext(extractSessionIdle() +
    '\nthis.sessionSyncBusy = sessionSyncBusy; this.assertSessionSyncIdle = assertSessionSyncIdle;', sandbox);
  return { sandbox, state };
}

test('C1 不忙时直接返回，不发多余轮询', async () => {
  const { sandbox, state } = makeSandbox();
  await sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100, pollMs: 5 });
  assert.equal(state.busyCalls, 1);
  assert.equal(state.logs.length, 0, '没有等待就不打等待日志');
});

test('C1 忙→空闲：轮询等待后继续，不抛错并记录等待日志', async () => {
  const { sandbox, state } = makeSandbox();
  state.busySeq = [true, true, false];
  const started = Date.now();
  await sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 500, pollMs: 5 });
  const elapsed = Date.now() - started;
  assert.equal(state.busyCalls, 3);
  assert.ok(elapsed < 400, '测试窗口内很快返回');
  assert.ok(state.logs.some((line) => /会话仍在运行，等待空闲后再继续/.test(line)));
  assert.ok(state.logs.some((line) => /会话已空闲，继续同步/.test(line)));
});

test('C1 持续忙碌到超时：报原来的提示，不无限等待', async () => {
  const { sandbox, state } = makeSandbox();
  state.busySeq = [true];
  await assert.rejects(
    () => sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 30, pollMs: 5 }),
    /当前账号有会话仍在运行 请等待完成或停止后再同步/
  );
  assert.ok(state.busyCalls >= 2);
});

test('C1 取消钩子：等待中被用户停止时以「任务已停止」退出，不必等满超时', async () => {
  const { sandbox, state } = makeSandbox();
  state.busySeq = [true];
  const cancelAt = Date.now() + 25;
  const started = Date.now();
  await assert.rejects(
    () => sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 5000, pollMs: 200, isCancelled: () => Date.now() >= cancelAt }),
    /任务已停止/
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, '取消后应在分段睡眠内尽快中断，实际 ' + elapsed + 'ms');
});

test('C1 调用前已取消：不探测浏览器直接停止', async () => {
  const { sandbox, state } = makeSandbox();
  state.busySeq = [false];
  await assert.rejects(
    () => sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100, pollMs: 5, isCancelled: () => true }),
    /任务已停止/
  );
  assert.equal(state.busyCalls, 0);
});

test('C1 无法确认会话状态（未连接/探测异常/非布尔）仍立即抛错，不空等', async () => {
  const disconnected = makeSandbox({ cdp: { connected: false } });
  await assert.rejects(() => disconnected.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100 }), /无法确认会话状态 请连接客户端后重试/);

  for (const marker of ['INVALID_RESULT', 'EXCEPTION']) {
    const { sandbox } = makeSandbox();
    // 单独构造返回：覆盖两种探测异常。
    sandbox.cdpSend = async () => marker === 'INVALID_RESULT'
      ? { result: { value: null } }
      : { exceptionDetails: { text: 'boom' }, result: {} };
    await assert.rejects(() => sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100 }), /无法确认会话状态 请等待面板加载后重试/);
  }
});

test('C1 CodeDaddy 分支同样支持等待与超时，非目标产品直接跳过', async () => {
  const busy = makeSandbox({
    PROFILE: { kind: 'codebuddy' },
    codeBuddyItems: [{ conversationId: 's1', status: 'Working' }],
  });
  assert.equal(await busy.sandbox.sessionSyncBusy(['s1']), true);
  await assert.rejects(() => busy.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 20, pollMs: 5 }), /当前账号有会话仍在运行/);

  const other = makeSandbox({ PROFILE: { kind: 'codebuddy' }, codeBuddyItems: [{ conversationId: 's2', status: 'Working' }] });
  assert.equal(await other.sandbox.sessionSyncBusy(['s1']), false, '只等目标会话');

  const skipped = makeSandbox({ PROFILE: { kind: 'other' } });
  assert.equal(await skipped.sandbox.sessionSyncBusy(['s1']), false);
});

test('C1 默认值保持 60 秒等待 / 2 秒轮询，并对会话相关调用点传入取消选项', () => {
  assert.match(daemonSource, /const SESSION_SYNC_IDLE_WAIT_MS = 60000;/);
  assert.match(daemonSource, /const SESSION_SYNC_IDLE_POLL_MS = 2000;/);
  assert.match(daemonSource, /async function assertSessionSyncIdle\(sessionIds = \[\], options = \{\}\)/);
  assert.match(daemonSource, /const idleWaitOptions = typeof options\.isCancelled === 'function' \? \{ isCancelled: options\.isCancelled \} : \{\};/);
  assert.match(daemonSource, /assertSessionSyncIdle\(\[id\], idleWaitOptions\)/);
  assert.match(daemonSource, /assertSessionSyncIdle\(\[sourceRow\.id, existing\.id\], idleWaitOptions\)/);
  assert.match(daemonSource, /assertSessionSyncIdle\(\[fromRow && fromRow\.id, toRow && toRow\.id\], idleWaitOptions\)/);
});
