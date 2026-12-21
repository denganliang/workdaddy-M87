'use strict';

// 子智能体用量契约：
//   1. 宿主把子智能体的 Token 与输出 Token 写在会话目录的 subagents/*.jsonl，
//      主消息 usage 只含积分，不含这部分 Token；面板必须补上。
//   2. 与主对话请求级口径一致：Token = 各次调用输入之和 + 输出之和，调用按步骤计数，
//      解码时长取每次调用的 duration_ms - time_to_first_token_ms。
//   3. 同一个运行目录可能被复制到别的项目目录，按 agent 目录名去重，不能翻倍。
//   4. 文件按 mtime + size 缓存，生成中的子智能体只在追加时重读。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '');
const { readSessionSubagentUsage } = require('../token-stats.js');

function writeRun(root, project, sessionId, name, records) {
  const dir = path.join(root, 'projects', project, sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
  return dir;
}

function usageRecord(timestamp, input, output, credit, requestId, stepSeq = 0) {
  return {
    type: 'function_call',
    timestamp,
    _meta: { baggage: `workbuddy.client_send_time=${timestamp},codebuddy.conversation_request_id=${requestId}` },
    providerData: {
      model: 'deepseek-v4.1-flash',
      requestModelId: 'deepseek-v4.1-flash',
      requestModelName: 'DeepSeek-V4.1-Flash',
      stepSeq,
      rawUsage: { credit, model_calls: [
        { attempt_no: 1, duration_ms: 1500, time_to_first_token_ms: 500, output_tokens: output, result: 'success' },
        { attempt_no: 2, duration_ms: 900, time_to_first_token_ms: 100, output_tokens: 0, result: 'error' },
      ] },
    },
    message: { usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: Math.min(input, 500) } },
  };
}

test('子智能体用量按运行目录聚合 Token、调用次数与解码时长', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  try {
    writeRun(temp, 'demo', 'session-1', 'agent-a.jsonl', [
      { type: 'session-meta', timestamp: 1000 },
      usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
      { type: 'message', timestamp: 1200, _meta: { baggage: 'codebuddy.conversation_request_id=req-1' },
        providerData: { model: 'deepseek-v4.1-flash', requestModelId: 'deepseek-v4.1-flash',
          requestModelName: 'DeepSeek-V4.1-Flash', stepSeq: 2, rawUsage: { credit: 0.2,
            model_calls: [{ attempt_no: 1, duration_ms: 1500, time_to_first_token_ms: 500, output_tokens: 300, result: 'success' }] } },
        message: { usage: { input_tokens: 3000, output_tokens: 300, cache_read_input_tokens: 500 } } },
    ]);
    writeRun(temp, 'demo', 'session-1', 'agent-b.jsonl', [
      usageRecord(1300, 500, 50, 0.1, 'req-2', 1),
    ]);
    const state = readSessionSubagentUsage(temp, 'session-1');
    assert.equal(state.total.runs, 2, '两个运行目录各算一个子智能体');
    assert.equal(state.total.calls, 3, '调用次数按步骤（真实 API 调用）计');
    assert.equal(state.total.inputTokens, 4500, '输入按每次调用的 prompt 累加，不再只取末次');
    assert.equal(state.total.outputTokens, 450, '输出按每一步累加');
    assert.equal(state.total.tokens, 4950, 'Token = 各次调用输入之和 + 输出之和');
    assert.equal(state.total.cacheRead, 1500, '缓存读取同样逐次累加');
    assert.equal(state.total.decodeMs, 3000, '解码时长 = 成功调用的 duration_ms - ttft_ms');
    assert.equal(state.runs[0].parentRequestId, 'req-1', '父请求 id 从 baggage 取，用于回填本轮');
    assert.equal(state.runs[0].modelId, 'deepseek-v4.1-flash');
    assert.equal(state.runs[0].modelName, 'DeepSeek-V4.1-Flash');
    assert.equal(state.runs[0].steps, 2);
    assert.equal(state.runs[0].calls, 2);
    assert.equal(state.runs[0].decodeMs, 2000);
    assert.equal(Math.round(state.runs[0].credit * 100) / 100, 0.6, '积分只做对照，不参与面板合计');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('同一运行被复制到其它项目目录只算一次', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  try {
    const records = [usageRecord(1100, 1000, 100, 0.4, 'req-1')];
    writeRun(temp, 'demo', 'session-1', 'agent-a.jsonl', records);
    writeRun(temp, 'copy', 'session-1', 'agent-a.jsonl', records);
    const state = readSessionSubagentUsage(temp, 'session-1');
    assert.equal(state.total.runs, 1, '会话副本不能把同一子智能体算两遍');
    assert.equal(state.total.tokens, 1100);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('文件未变命中缓存，追加后重新聚合', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  try {
    const dir = writeRun(temp, 'demo', 'session-1', 'agent-a.jsonl', [usageRecord(1100, 1000, 100, 0.4, 'req-1')]);
    const first = readSessionSubagentUsage(temp, 'session-1');
    const second = readSessionSubagentUsage(temp, 'session-1');
    assert.equal(second.total.tokens, first.total.tokens);
    assert.equal(second.runs[0], first.runs[0], 'mtime 与大小都没变时直接复用解析结果');
    fs.appendFileSync(path.join(dir, 'agent-a.jsonl'),
      JSON.stringify(usageRecord(1200, 1200, 200, 0.2, 'req-1')) + '\n', 'utf8');
    const third = readSessionSubagentUsage(temp, 'session-1');
    assert.equal(third.total.outputTokens, 300, '追加后必须重读');
    assert.equal(third.total.tokens, 2500, '两次调用输入 1000 + 1200 与输出 100 + 200 全部累加');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('同一运行跨两个请求且 stepSeq 都从 1 开始时不互相判重', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  try {
    writeRun(temp, 'demo', 'session-seq', 'agent-a.jsonl', [
      usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
      usageRecord(1200, 2000, 200, 0.5, 'req-2', 1),
    ]);
    const state = readSessionSubagentUsage(temp, 'session-seq');
    assert.equal(state.total.calls, 2, '不同请求的 stepSeq=1 都要计入');
    assert.equal(state.total.inputTokens, 3000);
    assert.equal(state.runs[0].steps, 2);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('同一运行被复制到多个项目目录时保留最新完整的那份', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  try {
    const oldDir = writeRun(temp, 'a-old', 'session-1', 'agent-a.jsonl', [
      usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
    ]);
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(oldDir, 'agent-a.jsonl'), past, past);
    writeRun(temp, 'z-new', 'session-1', 'agent-a.jsonl', [
      usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
      usageRecord(1200, 1500, 150, 0.3, 'req-2', 1),
    ]);
    const state = readSessionSubagentUsage(temp, 'session-1');
    assert.equal(state.total.runs, 1, '同一运行只算一次');
    assert.equal(state.total.tokens, 1100 + 1650, '不能保留先遍历到的旧副本丢掉后来追加的数据');
    assert.equal(state.runs[0].steps, 2);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('非法会话标识与缺失目录返回空摘要', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  try {
    assert.equal(readSessionSubagentUsage(temp, '../x').total.runs, 0, '路径穿越必须被拒绝');
    assert.equal(readSessionSubagentUsage(temp, '').total.runs, 0);
    assert.equal(readSessionSubagentUsage(path.join(temp, 'missing'), 'session-1').total.runs, 0);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('守护进程与会话面板接线', () => {
  const daemon = read('scripts/daemon.js');
  const inject = read('scripts/inject.js');
  assert.match(daemon, /p === '\/api\/session-usage'/, '守护进程必须提供子智能体用量接口');
  assert.match(daemon, /readSessionSubagentUsage\(PROFILE\.dataRoot, conversationId\)/);
  assert.match(inject, /api\('\/api\/session-usage\?conversationId=' \+ encodeURIComponent\(id\)\)/);
  assert.match(inject, /applySubagentUsage\(collectConversationUsage\(messages, usageLiveHints\(\), conversationUsage\.timing, conversationUsage\.requestUsage\), conversationUsage\.subagentUsage\)/,
    '消息重算时必须把子智能体摘要一起叠加，并带入会话级运行中信号与实际输出时长');
  assert.match(inject, /applySubagentUsage\(collectConversationUsage\(conversationUsage\.messages, usageLiveHints\(\), conversationUsage\.timing, conversationUsage\.requestUsage\), conversationUsage\.subagentUsage\)/,
    '子用量回调重算时同样带入会话级运行中信号与实际输出时长');
  assert.match(inject, /conversationUsage\.subagentUsage = null;[\s\S]{0,240}conversationUsage\.subagentFor = '';/,
    '切会话必须作废旧摘要');
  assert.match(inject, /usageTurnWeightedSpeed\(state && state\.turns, liveSpeedStat\)/,
    '会话速度按轮次加权，子智能体输出随本轮 outputTokens 一起进分子');
  assert.match(inject, /liveAdd\.outputTokens \+ liveSubagentOutput/,
    '实时速度样本要含进行中的子智能体输出');
  assert.match(inject, /turn\.outputMs = \(Number\(turn\.outputMs\) \|\| 0\) \+ decodeMs/,
    '子智能体解码时长必须补进本轮分母，不能只加输出不加耗时');
  assert.match(inject, /state\.liveSession\.generationMs = \(Number\(state\.liveSession\.generationMs\) \|\| 0\) \+ liveDecodeMs/,
    '实时会话速度的分母同样要补子智能体解码时长');
});
