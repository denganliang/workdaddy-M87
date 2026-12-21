'use strict';

// 请求级真实用量契约：
//   1. 宿主渲染层 message.usage 只有「末次调用输入 + 整请求输出累加」，
//      真实逐次 API 用量与解码时长只在会话 JSONL 的 providerData 里。
//   2. 按 conversationRequestId 把每一步聚成：调用次数、输入/输出/缓存之和、
//      解码时长（duration_ms - time_to_first_token_ms）、思考 Token、积分。
//   3. 守护进程 /api/session-usage 下发 requestUsage，面板与消息卡用它算本轮/
//      会话 Token 与速度，口径与全局用量图表一致（输入 + 输出 + 缓存写）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '');
const { readSessionRequestUsage, scanTokenWindow } = require('../token-stats.js');

function step(requestId, seq, input, output, options = {}) {
  const duration = options.duration == null ? 3000 : options.duration;
  const ttft = options.ttft == null ? 1000 : options.ttft;
  return {
    type: options.type || 'function_call',
    id: 'rec-' + requestId + '-' + seq,
    timestamp: options.timestamp == null ? 1000 + seq : options.timestamp,
    providerData: {
      conversationRequestId: requestId,
      messageId: options.messageId || (requestId + '-m' + seq),
      stepSeq: seq,
      model: 'deepseek-v4.1-flash',
      requestModelId: 'deepseek-v4.1-flash',
      requestModelName: 'DeepSeek-V4.1-Flash',
      usage: {
        inputTokens: input,
        outputTokens: output,
        inputTokensDetails: [{ cached_tokens: options.cached == null ? Math.min(input, 100) : options.cached }],
        outputTokensDetails: [{ reasoning_tokens: options.reasoning || 0 }],
      },
      rawUsage: {
        credit: options.credit || 0,
        model_calls: options.calls || [{
          attempt_no: 1,
          duration_ms: duration,
          time_to_first_token_ms: ttft,
          output_tokens: output,
          result: options.result || 'success',
        }],
      },
    },
  };
}

function writeTranscript(base, project, sessionId, records, trailingNewline = true) {
  const dir = path.join(base, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, sessionId + '.jsonl');
  const body = records.map((record) => JSON.stringify(record)).join('\n') + (trailingNewline ? '\n' : '');
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('按请求汇总每步真实用量，解码时长剔除首 Token 等待与失败尝试', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  try {
    writeTranscript(temp, 'demo', 'session-abc', [
      step('req-a', 1, 1000, 100, { duration: 2000, ttft: 1000, credit: 0.2, reasoning: 30 }),
      step('req-a', 2, 2000, 200, { duration: 4000, ttft: 1500, credit: 0.3, reasoning: 50 }),
      // 同一步重复落盘（按 messageId 去重）
      step('req-a', 2, 2000, 200, { duration: 4000, ttft: 1500, credit: 0.3, reasoning: 50 }),
      // 失败尝试不计入用量与解码时长
      step('req-a', 3, 500, 20, {
        duration: 1000, ttft: 200, credit: 0.1,
        calls: [
          { attempt_no: 1, duration_ms: 99999, time_to_first_token_ms: 1, result: 'error' },
          { attempt_no: 2, duration_ms: 1000, time_to_first_token_ms: 200, result: 'success' },
        ],
      }),
      step('req-b', 1, 4000, 400, { duration: 3000, ttft: 1000, credit: 0.4 }),
    ]);
    const state = readSessionRequestUsage(temp, 'session-abc');
    assert.equal(state.found, true);
    assert.equal(state.requests.length, 2, '按 conversationRequestId 分成两个请求');
    const first = state.requests[0];
    assert.equal(first.requestId, 'req-a');
    assert.equal(first.calls, 3, '三步（重复消息只算一步）');
    assert.equal(first.inputTokens, 3500, '输入按每一步累加，不是末次上下文');
    assert.equal(first.outputTokens, 320, '输出按每一步累加');
    assert.equal(first.cacheRead, 300, '缓存读取按每一步累加');
    assert.equal(first.inputTokens + first.outputTokens, 3820, '单请求合计 = 各步输入 + 输出');
    assert.equal(first.decodeMs, 1000 + 2500 + 800, '解码时长 = Σ(duration - ttft)，失败尝试不计');
    assert.equal(first.thinkingTokens, 80, '思考 Token 按步累加');
    assert.equal(Math.round(first.credit * 100) / 100, 0.6, '积分按步累加');
    assert.equal(first.modelName, 'DeepSeek-V4.1-Flash');
    assert.equal(state.total.calls, 4);
    assert.equal(state.total.tokens, 3820 + 4400);
    assert.equal(state.total.decodeMs, 4300 + 2000);
    // message 类型的 assistant 记录同样带 usage，也要按步骤计入
    writeTranscript(temp, 'demo', 'session-msg', [
      step('req-m', 1, 1000, 100, { type: 'message', duration: 1500, ttft: 500 }),
    ]);
    const byMessage = readSessionRequestUsage(temp, 'session-msg');
    assert.equal(byMessage.total.calls, 1);
    assert.equal(byMessage.total.decodeMs, 1000);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('增量读取：追加只聚合新增步骤，尾部半行等完整后再计入', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  try {
    const file = writeTranscript(temp, 'demo', 'session-abc', [
      step('req-a', 1, 1000, 100, { duration: 2000, ttft: 1000 }),
    ]);
    const first = readSessionRequestUsage(temp, 'session-abc');
    assert.equal(first.total.calls, 1);
    fs.appendFileSync(file, JSON.stringify(step('req-a', 2, 2000, 200, { duration: 3000, ttft: 1000 })) + '\n', 'utf8');
    const second = readSessionRequestUsage(temp, 'session-abc');
    assert.equal(second.total.calls, 2, '追加后继续累计');
    assert.equal(second.total.inputTokens, 3000, '旧步骤不会重复计入');
    assert.equal(second.total.decodeMs, 1000 + 2000);
    // 写到一半的行（无换行）先挂起，补全后再计入
    const line = JSON.stringify(step('req-a', 3, 3000, 300, { duration: 2500, ttft: 500 }));
    fs.appendFileSync(file, line.slice(0, 40), 'utf8');
    const partial = readSessionRequestUsage(temp, 'session-abc');
    assert.equal(partial.total.calls, 2, '半行不解析');
    fs.appendFileSync(file, line.slice(40) + '\n', 'utf8');
    const complete = readSessionRequestUsage(temp, 'session-abc');
    assert.equal(complete.total.calls, 3);
    assert.equal(complete.total.outputTokens, 600);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('多请求无 messageId 且 stepSeq 均从 1 开始时互不判重', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  try {
    const first = step('req-a', 1, 1000, 100, { credit: 0.1 });
    const second = step('req-b', 1, 2000, 200, { credit: 0.2 });
    delete first.providerData.messageId;
    delete second.providerData.messageId;
    writeTranscript(temp, 'demo', 'session-seq', [first, second]);
    const state = readSessionRequestUsage(temp, 'session-seq');
    assert.equal(state.requests.length, 2, '两个请求各自保留');
    assert.equal(state.requests.find((item) => item.requestId === 'req-a').calls, 1);
    assert.equal(state.requests.find((item) => item.requestId === 'req-b').calls, 1, '后一个请求的 stepSeq=1 不能被当成重复步骤丢弃');
    assert.equal(state.total.calls, 2);
    assert.equal(state.total.inputTokens, 3000);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('会话文件重写或截断后缓存失效，不混入旧请求数据', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  try {
    const file = writeTranscript(temp, 'demo', 'session-rewrite', [
      step('req-old', 1, 1000, 100),
    ]);
    assert.equal(readSessionRequestUsage(temp, 'session-rewrite').total.calls, 1);
    // 重写为另一份更长的内容：偏移续读不能混入旧请求。
    fs.writeFileSync(file, [
      step('req-new', 1, 9000, 900),
      step('req-new', 2, 8000, 800),
    ].map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
    let state = readSessionRequestUsage(temp, 'session-rewrite');
    assert.deepEqual(state.requests.map((item) => item.requestId), ['req-new']);
    assert.equal(state.total.calls, 2);
    assert.equal(state.total.inputTokens, 17000);
    // 截断为更短文件同样必须重置。
    fs.writeFileSync(file, JSON.stringify(step('req-short', 1, 500, 50)) + '\n', 'utf8');
    state = readSessionRequestUsage(temp, 'session-rewrite');
    assert.deepEqual(state.requests.map((item) => item.requestId), ['req-short']);
    assert.equal(state.total.calls, 1);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('窗口扫描按文件 mtime 与大小缓存，文件变更或删除后正确失效', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-window-cache-'));
  try {
    const dir = path.join(temp, 'projects', 'demo');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session-window.jsonl');
    const now = Date.now();
    const line = (input) => JSON.stringify({
      type: 'message', id: 'msg-' + input, sessionId: 'session-window', timestamp: now - 1000,
      model: 'deepseek-v4.1-flash',
      message: { role: 'assistant', usage: { input_tokens: input, output_tokens: 0 } },
    });
    fs.writeFileSync(file, line(100) + '\n', 'utf8');
    const options = {
      from: now - 3600 * 1000, to: now + 1000, now,
      accountOptions: [{ uid: 'account-a' }],
      sessionAccounts: { 'session-window': 'account-a' },
    };
    assert.equal(scanTokenWindow(temp, options).total, 100);
    assert.equal(scanTokenWindow(temp, options).total, 100, '未变化文件直接复用缓存');
    fs.writeFileSync(file, line(100) + '\n' + line(200) + '\n', 'utf8');
    assert.equal(scanTokenWindow(temp, options).total, 300, '文件变更后缓存失效并重新解析');
    fs.rmSync(file);
    assert.equal(scanTokenWindow(temp, options).total, 0, '文件删除后不再返回旧记录');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('多项目目录取最新会话文件，非法标识与缺失文件返回空摘要', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  try {
    const old = writeTranscript(temp, 'old', 'session-abc', [step('req-old', 1, 100, 10)]);
    const fresh = writeTranscript(temp, 'fresh', 'session-abc', [
      step('req-new', 1, 5000, 500, { duration: 2000, ttft: 1000 }),
    ]);
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(old, past, past);
    const state = readSessionRequestUsage(temp, 'session-abc');
    assert.equal(state.requests[0].requestId, 'req-new', '多个项目目录时取 mtime 最新的会话文件');
    assert.ok(fs.statSync(fresh).size > 0);
    assert.equal(readSessionRequestUsage(temp, '../x').found, false);
    assert.equal(readSessionRequestUsage(temp, '').found, false);
    assert.equal(readSessionRequestUsage(path.join(temp, 'missing'), 'session-abc').total.calls, 0);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('首次读取失败时返回空摘要而不是崩溃', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  try {
    writeTranscript(temp, 'demo', 'session-open-fail', [step('req-a', 1, 1000, 100)]);
    const originalOpenSync = fs.openSync;
    fs.openSync = function patchedOpenSync(target) {
      if (String(target).includes('session-open-fail')) {
        const error = new Error('simulated open failure');
        error.code = 'EIO';
        throw error;
      }
      return originalOpenSync.apply(fs, arguments);
    };
    let state;
    try {
      state = readSessionRequestUsage(temp, 'session-open-fail');
    } finally {
      fs.openSync = originalOpenSync;
    }
    assert.equal(state.found, false);
    assert.deepEqual(state.requests, []);
    assert.equal(state.total.calls, 0);
    assert.equal(state.total.tokens, 0);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('守护进程下发请求级用量，注入脚本按会话拉取并传给聚合函数', () => {
  const daemon = read('scripts/daemon.js');
  const inject = read('scripts/inject.js');
  assert.match(daemon, /readSessionRequestUsage\(PROFILE\.dataRoot, conversationId\)/,
    '守护进程必须从会话 JSONL 汇总请求级用量');
  assert.match(daemon, /return json\(res, 200, \{ ok: true, conversationId, subagents, requestUsage \}\);/,
    '/api/session-usage 同时返回子智能体与请求级用量');
  assert.match(inject, /conversationUsage\.requestUsage = result && result\.requestUsage \? result\.requestUsage : null;/,
    '注入脚本保存请求级用量');
  assert.match(inject, /collectConversationUsage\(conversationUsage\.messages, usageLiveHints\(\), conversationUsage\.timing, conversationUsage\.requestUsage\)/,
    '重算时必须把请求级用量带进聚合');
  assert.match(inject, /var requestNumbers = requestUsageFor\(recordKey\);/,
    '已完成请求按 conversationRequestId 取真实用量');
  assert.match(inject, /var liveRequestNumbers = requestUsageFor\(liveRequestKey\);/,
    '流式本轮同样按当前请求 id 取真实累计');
  assert.match(inject, /function usageModelCallCount\(item\)[\s\S]{0,240}return Number\(item\.calls\) \|\| 0;/,
    '模型明细「调用 N 次」优先显示真实 API 调用次数，缺数据时退回请求计数');
});
