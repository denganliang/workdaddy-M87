'use strict';

// 额度反推按任意 24 小时窗口扫原始 jsonl：子智能体正文记在
// <sessionId>/subagents/agent-*.jsonl，归属跟父会话走，也必须算进 token 额度。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { scanTokenWindow } = require('../token-stats.js');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-token-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'projects', 'demo'), { recursive: true });
  return root;
}

function usageLine({ sessionId, timestamp, input, output, model }) {
  return JSON.stringify({
    type: 'message',
    id: 'msg-' + timestamp,
    sessionId,
    timestamp,
    model,
    message: { role: 'assistant', usage: { input_tokens: input, output_tokens: output } },
  });
}

function writeFile(root, relative, lines) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

test('按 24 小时窗口汇总模型 token，左闭右开且只算窗口内记录', (t) => {
  const root = temporaryRoot(t);
  writeFile(root, path.join('projects', 'demo', 'session-a.jsonl'), [
    usageLine({ sessionId: 'session-a', timestamp: NOW - 1 * HOUR, input: 100, output: 10, model: 'deepseek-v4.1-flash' }),
    usageLine({ sessionId: 'session-a', timestamp: NOW - 30 * HOUR, input: 999, output: 99, model: 'deepseek-v4.1-flash' }),
    usageLine({ sessionId: 'session-a', timestamp: NOW - 2 * HOUR, input: 20, output: 2, model: 'step-5' }),
  ]);
  const stats = scanTokenWindow(root, {
    from: NOW - 2 * HOUR,
    to: NOW,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }],
    sessionAccounts: { 'session-a': 'account-a' },
  });
  assert.equal(stats.models.length, 2, '窗口外 30 小时前的旧记录不能算进来');
  const deepseek = stats.models.find((row) => row.model === 'deepseek-v4.1-flash');
  assert.equal(deepseek.input, 100);
  assert.equal(deepseek.output, 10);
  assert.equal(deepseek.total, 110);
  assert.equal(deepseek.calls, 1);
  const step = stats.models.find((row) => row.model === 'step-5');
  assert.equal(step.total, 22, '左闭右开：正好落在 from 上的记录计入');
  assert.equal(stats.total, 132);
  assert.equal(stats.totals.calls, 2);
});

test('子智能体消耗按父会话归属，计入同一模型 token 额度', (t) => {
  const root = temporaryRoot(t);
  writeFile(root, path.join('projects', 'demo', 'session-a.jsonl'), [
    usageLine({ sessionId: 'session-a', timestamp: NOW - HOUR, input: 100, output: 10, model: 'deepseek-v4.1-flash' }),
  ]);
  // 子智能体记录自带的是子会话 id，文件在父会话目录的 subagents/ 下。
  writeFile(root, path.join('projects', 'demo', 'session-a', 'subagents', 'agent-1.jsonl'), [
    usageLine({ sessionId: 'agent-1', timestamp: NOW - 30 * 60 * 1000, input: 50, output: 5, model: 'deepseek-v4.1-flash' }),
    usageLine({ sessionId: 'agent-1', timestamp: NOW - 20 * 60 * 1000, input: 40, output: 4, model: 'step-5' }),
  ]);
  const stats = scanTokenWindow(root, {
    from: NOW - 2 * HOUR,
    to: NOW,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }],
    sessionAccounts: { 'session-a': 'account-a' },
  });
  const deepseek = stats.models.find((row) => row.model === 'deepseek-v4.1-flash');
  assert.equal(deepseek.total, 165, '主会话 110 + 子智能体 55 合并进同一模型');
  assert.equal(deepseek.calls, 2);
  const step = stats.models.find((row) => row.model === 'step-5');
  assert.ok(step && step.total === 44, '另一模型的子智能体消耗也要计入');
});

test('按账号过滤：只算该账号的窗口消耗，别的账号不混入', (t) => {
  const root = temporaryRoot(t);
  writeFile(root, path.join('projects', 'demo', 'session-a.jsonl'), [
    usageLine({ sessionId: 'session-a', timestamp: NOW - HOUR, input: 100, output: 10, model: 'deepseek-v4.1-flash' }),
  ]);
  writeFile(root, path.join('projects', 'demo', 'session-b.jsonl'), [
    usageLine({ sessionId: 'session-b', timestamp: NOW - HOUR, input: 300, output: 30, model: 'deepseek-v4.1-flash' }),
  ]);
  const options = {
    from: NOW - 2 * HOUR,
    to: NOW,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    sessionAccounts: { 'session-a': 'account-a', 'session-b': 'account-b' },
  };
  const a = scanTokenWindow(root, { ...options, account: 'account-a' });
  assert.equal(a.total, 110, '只汇总目标账号');
  const b = scanTokenWindow(root, { ...options, account: 'account-b' });
  assert.equal(b.total, 330);
  const none = scanTokenWindow(root, { ...options, account: 'account-c' });
  assert.deepEqual(none.models, []);
  assert.equal(none.total, 0);
});

test('窗口参数非法时返回空结果，不抛异常', (t) => {
  const root = temporaryRoot(t);
  assert.deepEqual(scanTokenWindow(root, { from: NOW, to: NOW }), { models: [], total: 0 });
  assert.deepEqual(scanTokenWindow(root, { from: NOW, to: NOW - 1000 }), { models: [], total: 0 });
  assert.deepEqual(scanTokenWindow(root, {}), { models: [], total: 0 });
});
