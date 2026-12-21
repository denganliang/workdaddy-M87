'use strict';

// 会话用量契约：
//   1. 缓存字段必须多别名容错，取不到时保留整行并标注未回报，不能显示成 0%；
//   2. 上下文分母只认宿主当前窗口，禁止 300K 硬编码兜底；
//   3. 开关默认全开/标准，集中放主题 Tab；
//   4. 汇总固定在输入区左侧空白并支持点击固定，明细以浮层展开、不推动会话滚动；
//   5. README 必须写明不建议与 wb-capsule 同装。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');
const daddyUiCss = read('scripts/daddy-ui.css');
const readme = read('README.md');

function usageApi() {
  const start = injectSource.indexOf('var CONVERSATION_USAGE_THRESHOLDS');
  const end = injectSource.indexOf('function conversationUsageHeadline');
  assert.ok(start > 0 && end > start, '聚合函数与阈值常量必须保持在同一段');
  const code = injectSource.slice(start, end);
  const sandbox = {
    module: { exports: {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} },
    CustomEvent: function CustomEvent() {},
    document: { documentElement: { setAttribute() {} } },
    isFinite,
    Math,
    Number,
    Object,
    Array,
    String,
    JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nthis.__usage = { collectConversationUsage, applySubagentUsage, usageTurnWeightedSpeed, conversationUsageCacheRead, conversationUsageCacheWrite, conversationUsagePromptTokens, conversationUsageCacheHitPct, conversationUsageReportsCache, conversationUsageContextTokens, conversationUsageContextLimit, conversationUsageTime, conversationUsageTimeStart, conversationUsageOutputChars, conversationUsageThinkingTokens, conversationUsageRole, CONVERSATION_USAGE_THRESHOLDS, WBS_USAGE_PREFS };', sandbox, { filename: 'usage.extracted.js' });
  return sandbox.__usage;
}

test('缓存字段支持 snake、camel 与嵌套详情', () => {
  const api = usageApi();
  assert.equal(api.conversationUsageCacheRead({ cache_read_input_tokens: 800 }), 800);
  assert.equal(api.conversationUsageCacheRead({ cacheReadTokens: 640 }), 640);
  assert.equal(api.conversationUsageCacheRead({ prompt_tokens_details: { cached_tokens: 320 } }), 320);
  assert.equal(api.conversationUsageCacheRead({ inputTokensDetails: [{ cached_tokens: 128 }] }), 128);
  assert.equal(api.conversationUsageCacheRead({ details: { promptCacheHitTokens: 96 } }), 96, '宿主 details 结构同样要命中');
  assert.equal(api.conversationUsageCacheRead({}), 0, '没有字段时必须返回 0 供调用方判断未回报');
  assert.equal(api.conversationUsageCacheWrite({ cache_creation_input_tokens: 96 }), 96);
  assert.equal(api.conversationUsageCacheWrite({ cacheWriteTokens: 48 }), 48);
  assert.equal(api.conversationUsageCacheWrite({ details: { promptCacheWriteTokens: 32 } }), 32);
});

test('完全不回报缓存的模型不算未命中', () => {
  const api = usageApi();
  assert.equal(api.conversationUsageReportsCache({ inputTokens: 5000, outputTokens: 50 }), false, 'WorkBuddy 自有模型只给输入输出');
  assert.equal(api.conversationUsageReportsCache({ promptCacheHitTokens: 0 }), true, '显式 0 命中说明宿主有缓存口径');
  assert.equal(api.conversationUsageReportsCache({ details: { promptCacheWriteTokens: 0 } }), true);
});

test('上下文分母优先取 usage 自带窗口上限', () => {
  const api = usageApi();
  assert.equal(api.conversationUsageContextTokens({ lastTokens: 104221, inputTokens: 104221 }), 104221);
  assert.equal(api.conversationUsageContextLimit({ maxAllowedSize: 300000 }), 300000);
  assert.equal(api.conversationUsageContextLimit({ maxAllowedSize: '300K' }), 300000, '宿主给字符串上限时同样要解析，不能丢分母');
  assert.equal(api.conversationUsageContextLimit({ contextWindow: '1M' }), 1000000);
  assert.equal(api.conversationUsageContextLimit({ contextWindow: 200000 }), 200000);
  assert.equal(api.conversationUsageContextLimit({}), 0, '取不到时返回 0，交给页面兜底而不是猜窗口');
  assert.match(injectSource, /usageLengthValue\(last\.maxAllowedSize\)/, '指标必须使用宿主回报的分母，且容忍 300K/1M 字符串');
  assert.match(injectSource, /usageNumber\(last\.lastTokens\) \|\| usageNumber\(last\.promptTokens\)/);
});

test('消息级 finishTime/createTime 参与耗时计算', () => {
  const api = usageApi();
  assert.equal(api.conversationUsageTime({ finishTime: 1796780087659 }), 1796780087659);
  assert.equal(api.conversationUsageTimeStart({ createTime: 1796780031677 }), 1796780031677);
  assert.equal(api.conversationUsageTime({}), 0);
});

test('上下文占用量包含缓存读与缓存写', () => {
  const api = usageApi();
  assert.equal(api.conversationUsagePromptTokens(1000, 2000, 500), 3500);
  assert.equal(api.conversationUsagePromptTokens(1000, 0, 0), 1000, '没有缓存字段时退化为输入');
  assert.equal(api.conversationUsageCacheHitPct(2000, 3500), 57.1);
  assert.equal(api.conversationUsageCacheHitPct(0, 1000), null, '零缓存必须返回 null 而不是 0');
});

test('聚合结果带上缓存与未命中统计', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'a', complete: true, usage: { inputTokens: 1000, outputTokens: 100, cache_read_input_tokens: 800 } },
    { id: 'b', complete: true, usage: { inputTokens: 5000, outputTokens: 50 } },
    { id: 'c', complete: false, usage: { inputTokens: 9000, outputTokens: 0 } },
    { id: 'd', complete: true, usage: { inputTokens: 5000, outputTokens: 60, promptCacheHitTokens: 0 } },
  ]);
  assert.equal(state.calls, 3, '只统计终态请求');
  assert.equal(state.cacheRead, 800);
  assert.equal(state.cacheReported, true, '出现过缓存字段就标记为可展示');
  assert.equal(state.cacheMissCount, 1, '只对显式回报缓存且零命中的大输入记一次未命中');
  assert.equal(state.lastRecord.promptTokens, 5000);
  assert.ok(state.lastRecord.finishedAt === 0, '没有时间字段时保持 0');
});

test('思考与耗时进入记录，按用户消息切轮', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1796780000000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: 1796780000000, finishTime: 1796780003000,
      usage: { inputTokens: 1000, outputTokens: 200, reasoning_tokens: 300 } },
    { id: 'u2', messageType: 'user', createTime: 1796780005000 },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: 1796780005000, finishTime: 1796780008000,
      usage: { inputTokens: 2000, outputTokens: 100, completion_tokens_details: { reasoning_tokens: 150 } } },
  ]);
  assert.equal(state.calls, 2);
  assert.equal(state.thinkingTokens, 450, '思考量按别名合并');
  assert.equal(state.records[0].thinking, 300);
  assert.equal(state.records[0].durationMs, 3000, '耗时由起止时间算出');
  assert.equal(state.records[1].durationMs, 3000);
  assert.equal(state.turns.length, 2, '每个用户消息切一轮');
  assert.equal(state.turns[0].calls, 1);
  assert.equal(state.turns[0].thinking, 300);
  assert.equal(state.turns[1].tokens, 2100);
});

test('思考中实时推进，半截用量不进累计', () => {
  const api = usageApi();
  const waiting = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: Date.now() - 4000 },
  ]);
  assert.equal(waiting.live.phase, 'waiting', '刚发出用户消息时为等待模型');
  assert.ok(waiting.live.startedAt <= Date.now() - 3000, '等待计时从用户消息开始');
  assert.equal(waiting.calls, 0, '等待阶段不产生请求计数');

  const streaming = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: Date.now() - 6000 },
    { id: 'a1', messageType: 'assistant', complete: false, createTime: Date.now() - 3000,
      usage: { inputTokens: 2000, outputTokens: 120 } },
  ]);
  assert.equal(streaming.live.phase, 'streaming', '助手开始输出后转为进行中');
  assert.equal(streaming.live.outputTokens, 120, '实时读数带出已生成量');
  assert.equal(streaming.tokens, 0, '未完成的请求不计入累计 Token');
  assert.equal(streaming.calls, 0, '未完成的请求不计入调用数');

  const done = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: Date.now() - 6000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: Date.now() - 3000,
      usage: { inputTokens: 2000, outputTokens: 120 } },
  ]);
  assert.equal(done.live, null, '终态后不再显示进行中');
  assert.equal(done.tokens, 2120, '落定后才写进累计');
});

test('用户手动停止的消息按终态处理，live 立即释放，沸腾与光流跟着平息', () => {
  const api = usageApi();
  const base = { messageType: 'user', createTime: Date.now() - 6000 };
  const assistant = {
    id: 'a1', messageType: 'assistant', createTime: Date.now() - 3000,
    usage: { inputTokens: 2000, outputTokens: 120 },
  };
  // extra.isCancelled 是宿主停止生成时写下的标记，必须当作终态。
  const byExtra = api.collectConversationUsage([{ id: 'u1', ...base }, { ...assistant, extra: { isCancelled: true } }]);
  assert.equal(byExtra.live, null, 'extra.isCancelled 结束流式，不再一直沸腾');
  assert.equal(byExtra.tokens, 2120, '已生成的量仍按终态落定，不丢累计');
  // 消息顶层的 isCancelled 同样认。
  const byMessage = api.collectConversationUsage([{ id: 'u1', ...base }, { ...assistant, isCancelled: true }]);
  assert.equal(byMessage.live, null, '顶层 isCancelled 也结束流式');
  // 会话状态里的终态值同样认。
  const byStatus = api.collectConversationUsage([{ id: 'u1', ...base }, { ...assistant, extra: { status: 'cancelled' } }]);
  assert.equal(byStatus.live, null, 'cancelled 终态值结束流式');
  const byDone = api.collectConversationUsage([{ id: 'u1', ...base }, { ...assistant, extra: { protocolStatus: 'completed' } }]);
  assert.equal(byDone.live, null, 'completed 终态值结束流式');
  // 非终态的运行中状态不能被误当终态。
  const running = api.collectConversationUsage([{ id: 'u1', ...base }, { ...assistant, extra: { status: 'running' } }]);
  assert.equal(running.live.phase, 'streaming', 'running 状态仍是在生成中');
});

test('会话已结束但宿主 state 未回落时不维持 live，只有团队或子 agent 真在跑才维持', () => {
  const start = injectSource.indexOf('function usageLiveHints()');
  const end = injectSource.indexOf('function maybeRenderUsage(', start);
  assert.ok(start > 0 && end > start, 'usageLiveHints 与 maybeRenderUsage 必须保持相邻可切片');
  const sandbox = { conversationUsage: { controller: null } };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__usageLiveHints = usageLiveHints;', sandbox, { filename: 'usage-live-hints.extracted.js' });
  const hints = (view, controller = { getSessionViewState: () => view }) => {
    sandbox.conversationUsage.controller = controller;
    return sandbox.__usageLiveHints();
  };
  // 宿主 state 停在 working 时 isBusy/isRunActive/isTurnActive 全是 true，
  // 但主对话已终态且没有子 agent：旧逻辑照单全收，面板会一直认为没结束。
  assert.equal(hints({
    state: 'working', isBusy: true, isRunActive: true, isTurnActive: true,
    isSending: false, isPending: false,
    hasActiveChildAgents: false, hasUnsettledTeamRuntime: false, teamTaskStatus: 'idle',
  }), null, '宿主 state 卡在 working 但无团队活动时不维持 live');
  assert.equal(hints({ state: 'working', isBusy: true, isRunActive: true }), null, '缺少团队字段时也不拿 busy 派生字段顶替');
  assert.equal(hints({ state: 'pending', isPending: true }), null, '排队与 pending 不维持 live');
  assert.equal(hints({ state: 'idle' }), null, '空闲不维持 live');
  assert.equal(hints(null), null, '取不到视图不维持 live');
  assert.equal(hints({}, null), null, '没有控制器时不维持 live');
  assert.equal(hints({ state: 'working', isBusy: true, isRunActive: true, hasActiveChildAgents: true }).sessionRunning, true, '子 agent 运行中维持动效 live');
  assert.equal(hints({ state: 'working', teamTaskStatus: 'running' }).sessionRunning, true, '团队任务运行中维持动效 live');
  assert.equal(hints({ state: 'working', hasUnsettledTeamRuntime: true }).sessionRunning, true, '团队运行时未收尾维持动效 live');
  assert.match(injectSource, /collectConversationUsage\(messages, usageLiveHints\(\), conversationUsage\.timing, conversationUsage\.requestUsage\)/);
});

test('子 agent 运行中维持动效 live，排队与纯终态不维持', () => {
  const api = usageApi();
  const done = [
    { id: 'u1', messageType: 'user', createTime: Date.now() - 6000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: Date.now() - 3000,
      usage: { inputTokens: 2000, outputTokens: 120 } },
  ];
  // 不传 hints 或会话级没有运行中标记：终态就是终态，行为完全不变。
  assert.equal(api.collectConversationUsage(done).live, null, '缺省不传会话信号时保持终态');
  assert.equal(api.collectConversationUsage(done, { sessionRunning: false }).live, null, '排队不维持 live');
  // 子 agent 仍在运行：合成一份只驱动动效的 live。
  const running = api.collectConversationUsage(done, { sessionRunning: true });
  assert.ok(running.live, '会话级运行中时维持 live，液面与光流继续');
  assert.equal(running.live.subagentOnly, true, '标记成纯动效 live');
  assert.equal(running.live.phase, 'streaming', '动效 live 走 streaming 分支');
  // 纯动效 live 不产生统计增量：没有本轮卡、没有会话增量、不重复累计。
  assert.equal(running.liveTurn, null, '不生成进行中本轮卡，避免假调用');
  assert.equal(running.liveSession, null, '不生成会话增量');
  assert.equal(running.tokens, 2120, '累计仍只来自终态记录，不重复');
  assert.equal(running.calls, 1);
});

test('进行中的轮次给会话一份实时增量，落定后不重复累加', () => {
  const api = usageApi();
  const base = { messageType: 'user', createTime: Date.now() - 6000 };
  const liveMessage = {
    id: 'a1', messageType: 'assistant', createTime: Date.now() - 3000,
    usage: { inputTokens: 2000, outputTokens: 120, credit: 3, elapsedMs: 2800, modelId: 'm1', modelName: '模型一' },
  };
  const streaming = api.collectConversationUsage([{ id: 'u1', ...base }, liveMessage]);
  // 历史统计与累计字段仍然只收终态：会话展示值靠 liveSession 单独补齐。
  assert.equal(streaming.tokens, 0, '累计 Token 不因半截用量而变化');
  assert.equal(streaming.calls, 0, '调用数不因半截用量而变化');
  assert.equal(streaming.turns.length, 0, '历史轮次统计不塞进行中的轮次');
  assert.ok(streaming.liveSession, '进行中给出一份会话实时增量');
  assert.equal(streaming.liveSession.calls, 1, '进行中的请求先算一次');
  assert.equal(streaming.liveSession.tokens, 2120, '实时增量 = 输入 + 输出');
  assert.equal(streaming.liveSession.credit, 3, '实时积分同源');
  assert.ok(streaming.liveSession.durationMs >= 5900, '会话耗时从用户消息发出算起，与本轮耗时同一口径');
  assert.equal(streaming.liveSession.generationMs, 2800, '速度用宿主回报的生成耗时，另存一份');
  assert.equal(streaming.liveTurn.tokens, streaming.liveSession.tokens, '会话增量与本轮指标同源');
  const liveModel = streaming.models.filter((row) => row.modelId === 'm1')[0];
  assert.ok(liveModel, '进行中的模型先挂一行');
  assert.equal(liveModel.calls, 1, '模型行的次数含进行中这一轮');
  assert.equal(liveModel.tokens, 2120, '模型行的 Token 含实时值，各行之和等于会话');
  assert.equal(liveModel.credit, 3, '模型行的积分含实时值');

  const done = api.collectConversationUsage([{ id: 'u1', ...base }, { ...liveMessage, complete: true }]);
  assert.equal(done.liveSession, null, '落定后实时增量退出');
  assert.equal(done.tokens, 2120, '终态记录补进累计，总额与实时值一致');
  assert.equal(done.models[0].tokens, 2120, '模型行落定后仍然只有一份');
});

test('同一请求已有终态快照时只补续写增量，不重复也不漏算', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 8000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 5000,
      extra: { conversationRequestId: 'r1' },
      usage: { inputTokens: 2000, outputTokens: 120, credit: 3, modelId: 'm1', modelName: '模型一' } },
    { id: 'a2', messageType: 'assistant', complete: false, createTime: now - 3000,
      extra: { conversationRequestId: 'r1' },
      usage: { inputTokens: 2000, outputTokens: 130, credit: 3, modelId: 'm1', modelName: '模型一' } },
  ]);
  // CodeDaddy 压缩上下文后会给同一请求留下终态旧快照 + continue 流式消息。
  // 旧快照已计入累计，续写只补超出的 10 Token；整条丢弃会让会话指标卡住，
  // 整条再加一遍会让落定时翻倍。
  assert.ok(state.liveSession, '同请求续写仍要给出会话增量');
  assert.equal(state.liveSession.calls, 0, '这一轮的调用次数已由终态快照计过');
  assert.equal(state.liveSession.tokens, 10, '只补超出终态快照的增量');
  assert.equal(state.tokens, 2120, '历史累计字段仍只收终态记录');
  assert.equal(state.models[0].tokens, 2130, '模型行 = 终态快照 + 续写增量');
  assert.equal(state.liveTurn.tokens, 2130, '本轮卡仍显示宿主给出的完整读数');
});

test('会话耗时按轮窗口求和：单轮不短于本轮，多轮等于各轮之和', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 57000, finishTime: now - 50000,
      usage: { inputTokens: 1000, outputTokens: 200 } },
    { id: 'u2', messageType: 'user', createTime: now - 40000 },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 36000, finishTime: now - 25000,
      usage: { inputTokens: 2000, outputTokens: 300 } },
  ]);
  // 单条回答的耗时仍按回答自身起止算；轮次与会话耗时从用户消息发出算起。
  assert.equal(state.records[0].durationMs, 7000);
  assert.equal(state.records[1].durationMs, 11000);
  assert.equal(state.turns[0].finishedAt - state.turns[0].userStartedAt, 10000, '第一轮从用户消息算起');
  assert.equal(state.turns[1].finishedAt - state.turns[1].userStartedAt, 15000, '第二轮从用户消息算起');
  assert.equal(state.durationMs, 25000, '会话耗时等于各轮耗时之和，与本轮卡逐轮相加一致');
});

test('等待回答的间隙，会话耗时也跟着本轮秒表走', () => {
  const api = usageApi();
  const waiting = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: Date.now() - 4000 },
  ]);
  assert.ok(waiting.liveSession, '等待阶段也要给会话耗时增量');
  assert.ok(waiting.liveSession.durationMs >= 3900, '从用户消息发出开始计时，不再停在上一拍');
  assert.equal(waiting.liveSession.tokens, 0, '等待阶段不加 Token');
  assert.equal(waiting.liveSession.calls, 0, '等待阶段不加调用次数');
});

test('续写时会话耗时只补终态快照终点之后的差额', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 20000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 18000, finishTime: now - 8000,
      extra: { conversationRequestId: 'r1' }, usage: { inputTokens: 1000, outputTokens: 100, modelId: 'm1' } },
    { id: 'a2', messageType: 'assistant', complete: false, createTime: now - 3000,
      extra: { conversationRequestId: 'r1' }, usage: { inputTokens: 1000, outputTokens: 160, modelId: 'm1' } },
  ]);
  assert.equal(state.durationMs, 12000, '已完成部分按本轮墙钟计入会话');
  assert.ok(state.liveSession.durationMs >= 7800 && state.liveSession.durationMs <= 8300,
    '续写只补终态快照终点到此刻的差额，与本轮秒表同步');
});

// 上下文压缩只是当前轮内整理上下文，不切轮：压缩前后的调用、Token、积分与耗时都在同一轮里。
const compactDivider = (id, at, status) => ({
  id, messageType: 'assistant', createTime: at, complete: true, content: [],
  extra: { isCompactDivider: true, compactStatus: status || 'completed' },
});

test('上下文压缩后不切轮，会话指标仍连续累计', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 90000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 88000, finishTime: now - 60000,
      usage: { inputTokens: 1000, outputTokens: 200, credit: 2 } },
    compactDivider('timeline:cmp_1', now - 59000),
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 58000, finishTime: now - 40000,
      usage: { inputTokens: 2000, outputTokens: 300, credit: 3 } },
    compactDivider('timeline:cmp_2', now - 39000),
    { id: 'a3', messageType: 'assistant', complete: true, createTime: now - 38000, finishTime: now - 20000,
      usage: { inputTokens: 3000, outputTokens: 400, credit: 4 } },
  ]);
  assert.equal(state.turns.length, 1, '两次压缩都留在同一轮');
  assert.equal(state.rounds, 1, '共 N 轮按真实对话轮次统计');
  assert.equal(state.turns[0].tokens, 6900, '本轮累计包含压缩前后所有调用');
  assert.equal(state.turns[0].calls, 3);
  assert.equal(state.turns[0].credit, 9);
  assert.equal(state.calls, 3, '会话合计仍是三次调用');
  assert.equal(state.tokens, 6900, '会话 Token 不因压缩而变化');
  assert.equal(state.credit, 9, '会话积分不因压缩而变化');
  assert.equal(state.turns[0].userStartedAt, now - 90000, '本轮耗时从最初用户消息算起，不因压缩重置');
  assert.equal(state.durationMs, 70000, '会话耗时覆盖压缩前后整段');
});

test('取消的压缩不切轮，本轮保持原样', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: 1000, finishTime: 2000,
      usage: { outputTokens: 100 } },
    compactDivider('timeline:cmp_x', 2500, 'cancelled'),
    { id: 'a2', messageType: 'assistant', complete: true, createTime: 3000, finishTime: 4000,
      usage: { outputTokens: 100 } },
  ]);
  assert.equal(state.turns.length, 1, '取消的压缩没有换上下文，仍是一轮');
  assert.equal(state.turns[0].tokens, 200);
});

test('压缩后续写同一请求时，终态快照归到压缩后的那一轮', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: 1000, finishTime: 2000,
      extra: { conversationRequestId: 'r1' }, usage: { inputTokens: 1000, outputTokens: 100 } },
    compactDivider('timeline:cmp_1', 2500),
    { id: 'a2', messageType: 'assistant', complete: true, createTime: 3000, finishTime: 5000,
      extra: { conversationRequestId: 'r1' }, usage: { inputTokens: 2000, outputTokens: 300 } },
  ]);
  assert.equal(state.calls, 1, '同一请求仍然只算一次调用');
  assert.equal(state.turns.length, 1, '续写归到压缩后的那一轮，压缩前那轮不留空壳');
  assert.equal(state.turns[0].tokens, 2300);
  assert.equal(state.turns[0].lastAssistantId, 'a2', '卡片挂在最终快照那条回答上');
});

test('压缩后续写仍归当前轮，进行中秒表从用户消息算起', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 58000, finishTime: now - 40000,
      usage: { inputTokens: 1000, outputTokens: 200 } },
    compactDivider('timeline:cmp_1', now - 39000),
    { id: 'a2', messageType: 'assistant', complete: false, createTime: now - 5000,
      usage: { inputTokens: 500, outputTokens: 50 } },
  ]);
  assert.ok(state.liveTurn, '压缩后的续写仍是进行中的同一轮');
  assert.equal(state.liveTurn.tokens, 550, '实时轮只读取当前流式消息');
  assert.equal(state.liveTurn.userStartedAt, now - 60000, '本轮秒表从用户消息发出算起，压缩不重置');
  assert.equal(state.turns.length, 1, '历史轮次与进行中续写属于同一轮');
});

test('限流错误等终态回复没有用量也算一轮并出卡', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 20000 },
    { id: 'a-err', messageType: 'assistant', complete: true, createTime: now - 18000, finishTime: now - 15000,
      content: [{ type: 'text', text: '当前使用量已超出频率限制' }] },
  ]);
  assert.equal(state.rounds, 1, '有助手终态回复就算一轮');
  assert.equal(state.turns.length, 1, '没有 usage 也建轮，供消息卡挂载');
  assert.equal(state.turns[0].calls, 0);
  assert.equal(state.turns[0].completed, true);
  assert.equal(state.turns[0].lastAssistantId, 'a-err', '卡片对齐到这条终态回复');
  assert.equal(state.turns[0].finishedAt - state.turns[0].userStartedAt, 5000, '耗时用用户发出到错误终态');
});

test('只有用户消息没有助手终态不算一轮', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: Date.now() - 3000 },
  ]);
  assert.equal(state.rounds, 0, '等待回复不提前占一轮');
  assert.equal(state.turns.length, 0);
  assert.equal(state.live.phase, 'waiting');
});

test('手动停止与取消的终态回复也算一轮', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 30000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 28000, finishTime: now - 25000,
      usage: { inputTokens: 500, outputTokens: 100 } },
    { id: 'u2', messageType: 'user', createTime: now - 12000 },
    { id: 'a2', messageType: 'assistant', isCancelled: true, createTime: now - 10000, finishTime: now - 8000,
      content: [{ type: 'text', text: '已停止' }] },
  ]);
  assert.equal(state.rounds, 2, '中断的一轮与完成的一轮分别计数');
  assert.equal(state.turns.length, 2);
  assert.equal(state.turns[1].calls, 0);
  assert.equal(state.turns[1].lastAssistantId, 'a2');
});

test('自动继续消息不切轮，长程任务持续运行算一轮', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 90000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 88000, finishTime: now - 70000,
      usage: { inputTokens: 1000, outputTokens: 100, credit: 1 } },
    { id: 'u-auto', messageType: 'user', createTime: now - 69000,
      content: [{ type: 'text', text: '如果未完成 继续执行 已完成则停止' }] },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 68000, finishTime: now - 50000,
      usage: { inputTokens: 1200, outputTokens: 120, credit: 1.2 } },
  ]);
  assert.equal(state.rounds, 1, '自动继续仍在这一轮');
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].calls, 2);
  assert.equal(state.turns[0].tokens, 2420);
  assert.equal(state.turns[0].userStartedAt, now - 90000, '耗时从真人首条消息算起');
});

test('模型运行中排队或插话消费的用户消息不切轮', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: false, createTime: now - 58000,
      content: [{ type: 'tool-call', name: 'tool' }] },
    { id: 'u-queued', messageType: 'user', createTime: now - 50000,
      content: [{ type: 'text', text: '排队补充的一条要求' }] },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 48000, finishTime: now - 40000,
      usage: { inputTokens: 1500, outputTokens: 150, credit: 2 } },
    { id: 'u2', messageType: 'user', createTime: now - 30000 },
    { id: 'a3', messageType: 'assistant', complete: true, createTime: now - 28000, finishTime: now - 20000,
      usage: { inputTokens: 800, outputTokens: 80, credit: 1 } },
  ]);
  assert.equal(state.rounds, 2, '运行中排队不切轮，终态后的真人发言才开新一轮');
  assert.equal(state.turns.length, 2);
  assert.equal(state.turns[0].calls, 1);
  assert.equal(state.turns[0].tokens, 1650);
  assert.equal(state.turns[1].tokens, 880);
});

test('压缩后续写与真实用户新对话按终态判定轮次', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 58000, finishTime: now - 40000,
      usage: { inputTokens: 1000, outputTokens: 100 } },
    compactDivider('timeline:cmp_1', now - 39000),
    { id: 'u2', messageType: 'user', createTime: now - 30000 },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 28000, finishTime: now - 20000,
      usage: { inputTokens: 800, outputTokens: 80 } },
  ]);
  assert.equal(state.rounds, 2, '终态后的真人用户消息开新一轮');
  assert.equal(state.turns.length, 2);
});

test('CodeBuddy CN 的分隔符是加载时重新投影的，起点仍是最初用户消息', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 90000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 88000, finishTime: now - 60000,
      requestId: 'r1', usage: { inputTokens: 1000, outputTokens: 200 } },
    { id: 'compact-divider-cmp_1', messageType: 'system', complete: true, content: '',
      createTime: now - 1000, requestId: 'r1',
      extra: { isCompactDivider: true, compactStatus: 'completed' } },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 58000, finishTime: now - 40000,
      requestId: 'r1', usage: { inputTokens: 2000, outputTokens: 300 } },
  ]);
  assert.equal(state.calls, 1, '同一请求只算一次调用');
  assert.equal(state.turns.length, 1, '压缩不切出新一轮');
  const turn = state.turns[0];
  assert.equal(turn.userStartedAt, now - 90000, '起点是最初用户消息，不是投影时刻也不是压缩分隔符');
  assert.ok(turn.userStartedAt <= turn.startedAt, '起点不得晚于本轮第一条消息');
  assert.equal(turn.finishedAt - turn.userStartedAt, 50000, '本轮耗时为正且覆盖压缩前后');
  assert.equal(state.durationMs, 50000, '会话耗时不被投影时间污染');
});

test('CodeBuddy CN 的分隔符本身不是回答，不参与轮次起点与调用统计', () => {
  const api = usageApi();
  const base = 1797220000000;
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: base },
    { id: 'compact-divider-cmp_1', messageType: 'system', complete: true, content: '',
      createTime: base + 500, requestId: 'r1', extra: { isCompactDivider: true, compactStatus: 'completed' } },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: base + 1000, finishTime: base + 3000,
      requestId: 'r1', usage: { inputTokens: 100, outputTokens: 50 } },
  ]);
  assert.equal(state.calls, 1, '分隔符没有用量，不算一次调用');
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].userIndex, 0, '轮次起点落在真实用户消息上');
  assert.equal(state.turns[0].userStartedAt, base, '分隔符不改变轮次起点时间');
  assert.equal(state.turns[0].finishedAt - state.turns[0].userStartedAt, 3000);
});

test('CodeDaddy 压缩分隔符与 ::ccmp_ 续写归同一轮，内部摘要和自动续写用户消息不切轮', () => {
  const api = usageApi();
  const base = 1797220000000;
  const state = api.collectConversationUsage([
    { id: 'user-1', messageType: 'user', complete: true, createTime: base,
      requestId: 'r1', conversationRequestId: 'r1', extra: { submissionRequestId: 's1' } },
    { id: 'acp-asst-r1', messageType: 'assistant', complete: true, createTime: base + 100, finishTime: base + 2000,
      requestId: 'r1', conversationRequestId: 'r1', usage: { inputTokens: 1000, outputTokens: 100 } },
    { id: 'compact-divider-cmp_1', messageType: 'system', complete: true, content: '',
      createTime: base + 2100, requestId: 'r1', conversationRequestId: 'r1',
      extra: { isCompactDivider: true, compactStatus: 'completed' } },
    { id: 'cmp_1', messageType: 'user', complete: true, createTime: base + 2200, requestId: 'r1',
      providerData: { isSummary: true, isCompacted: true, isCompactInternal: true, compactionId: 'cmp_1' } },
    { id: 'user-auto-1', messageType: 'user', complete: true, createTime: base + 2300, requestId: 'r1',
      providerData: { isCompactInternal: true, isCompactContinue: true, compactionId: 'cmp_1' } },
    { id: 'acp-asst-r1::ccmp_740', messageType: 'assistant', complete: true, createTime: base + 3000, finishTime: base + 5000,
      requestId: 'r1', conversationRequestId: 'r1', usage: { inputTokens: 2000, outputTokens: 300 } },
    { id: 'compact-divider-cmp_2', messageType: 'system', complete: true, content: '',
      createTime: base + 5100, requestId: 'r1', conversationRequestId: 'r1',
      extra: { isCompactDivider: true, compactStatus: 'completed' } },
    { id: 'acp-asst-r1::ccmp_5e54', messageType: 'assistant', complete: true, createTime: base + 6000, finishTime: base + 9000,
      requestId: 'r1', conversationRequestId: 'r1', usage: { inputTokens: 3000, outputTokens: 400 } },
    { id: 'user-2', messageType: 'user', complete: true, createTime: base + 20000,
      requestId: 'r2', conversationRequestId: 'r2', extra: { submissionRequestId: 's2' } },
    { id: 'acp-asst-r2', messageType: 'assistant', complete: true, createTime: base + 20100, finishTime: base + 22000,
      requestId: 'r2', conversationRequestId: 'r2', usage: { inputTokens: 500, outputTokens: 50 } },
  ]);
  assert.equal(state.rounds, 2, '两次压缩都不算轮，只有两条真人用户消息各开一轮');
  assert.equal(state.turns.length, 2);
  assert.equal(state.turns[0].userIndex, 0, '轮次起点仍是最初的真人用户消息');
  assert.equal(state.turns[0].userStartedAt, base);
  assert.equal(state.turns[0].lastAssistantId, 'acp-asst-r1::ccmp_5e54', '本轮卡片挂在压缩后的最终续写回答上');
  assert.equal(state.turns[1].lastAssistantId, 'acp-asst-r2');
  assert.equal(state.calls, 2, '同一请求的压缩续写只算一次调用');
  assert.equal(state.tokens, 3400 + 550, '同一请求的续写按最终快照计一次，不重复累加');
});

test('CodeDaddy 压缩后续写落终态但没有用量时，回答 id 仍指向最终续写节点', () => {
  const api = usageApi();
  const base = 1797220000000;
  const state = api.collectConversationUsage([
    { id: 'user-1', messageType: 'user', complete: true, createTime: base, requestId: 'r1' },
    { id: 'acp-asst-r1', messageType: 'assistant', complete: true, createTime: base + 100, finishTime: base + 2000,
      requestId: 'r1', usage: { inputTokens: 800, outputTokens: 80 } },
    { id: 'compact-divider-cmp_1', messageType: 'system', complete: true, content: '',
      createTime: base + 2100, requestId: 'r1', extra: { isCompactDivider: true, compactStatus: 'completed' } },
    { id: 'acp-asst-r1::ccmp_done', messageType: 'assistant', complete: true, isCancelled: true,
      createTime: base + 3000, finishTime: base + 3200, requestId: 'r1', content: [{ type: 'text', text: '已停止' }] },
  ]);
  assert.equal(state.rounds, 1);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].lastAssistantId, 'acp-asst-r1::ccmp_done', '没有用量的终态续写不能被旧快照 id 覆盖');
});

test('CodeDaddy 压缩后流式续写与已完成快照属于同一轮', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'user-1', messageType: 'user', complete: true, createTime: now - 30000, requestId: 'r1' },
    { id: 'acp-asst-r1', messageType: 'assistant', complete: true, createTime: now - 28000, finishTime: now - 10000,
      requestId: 'r1', usage: { inputTokens: 1000, outputTokens: 100 } },
    { id: 'compact-divider-cmp_1', messageType: 'system', complete: true, content: '',
      createTime: now - 9000, requestId: 'r1', extra: { isCompactDivider: true, compactStatus: 'completed' } },
    { id: 'acp-asst-r1::ccmp_live', messageType: 'assistant', complete: false,
      createTime: now - 2000, requestId: 'r1', usage: { inputTokens: 2000, outputTokens: 50 } },
  ]);
  assert.equal(state.rounds, 1);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].index, state.liveTurn.index, '终态快照与流式续写共用同一轮次下标');
  assert.equal(state.liveTurn.lastAssistantId, 'acp-asst-r1::ccmp_live');
});

test('缓存命中整项移除：宿主没有可信的命中率，就不留这个指标', () => {
  // 宿主只回报缓存读取/写入的 Token 数，命中率是本地算出来的，官方面板里没有这项。
  // 以前它只是一个永远不可见的设置项（行节点从来没被创建过），现在连开关一起删掉。
  assert.doesNotMatch(injectSource, /data-usage-metric="cache"/, '小窗里没有缓存命中行');
  assert.doesNotMatch(injectSource, /applyUsageCacheRow|cacheLastPct|cacheTotalPct/, '缓存命中行的渲染与字段全部删除');
  assert.doesNotMatch(injectSource, /\{ key: 'cache', label: '缓存命中'/, '指标表与显示内容都不再登记缓存命中');
  assert.doesNotMatch(injectSource, /cachePlace: \{ store: 'wbs-usage-place-cache'/, '缓存命中的显隐落点一并删除');
  assert.doesNotMatch(injectSource, /usageCacheWarmthText/, '过期提醒已移除，不再保留冷热文案');
  assert.doesNotMatch(injectSource, /noCache\.push/, '没有命中数据时不能推断冷热，否则文案自相矛盾');
  // 缓存读取/写入的 Token 仍要探测：上下文明细的分项占比要用它。
  assert.match(injectSource, /conversationUsageCacheRead\(usage, message\)/, '缓存 Token 的探测保留');
});

test('指标显隐集中在主题 Tab，打开方式是两段切换', () => {
  const keys = ['context', 'models', 'quota', 'contextSlider', 'thinkingSlider'];
  for (const key of keys) {
    assert.ok(injectSource.includes(`  ${key}Place: { store: 'wbs-usage-place-`), `${key} 缺少显隐登记`);
  }
  assert.match(injectSource, /themePane\.innerHTML = avatarCard \+ fabCard \+ themeCard \+ wallpaperCard \+ usageCard \+ messageUsageCard \+ panelCard \+ liteCard/);
  assert.match(injectSource, /data-usage-transfer-root="1"/, '显示内容只保留一处双框列表');
  // 打开方式沿用「悬浮机器人」外观那套 chip 分段控件，默认悬浮。
  assert.match(injectSource, /wbs-theme-seg wbs-usage-mode-seg[\s\S]{0,240}data-usage-open-mode="hover"[\s\S]{0,120}悬浮</, '打开方式用 chip 分段，默认悬浮');
  assert.match(injectSource, /data-usage-open-mode="click"[\s\S]{0,120}点击</, '第二段是点击展开');
  assert.match(injectSource, /var mode = modeBtn\.getAttribute\('data-usage-open-mode'\) === 'click' \? 'click' : 'hover';/, '点哪段就是哪种打开方式');
  assert.match(injectSource, /openMode: \{ store: 'wbs-usage-open-mode', type: 'enum', fallback: 'hover', values: \['hover', 'click'\] \}/, '打开方式默认悬浮并落盘');
  assert.match(injectSource, /function setWbsUsagePlacement\(key, value\)/, '显隐结果必须落盘');
  assert.match(injectSource, /function renderUsageTransfer\(\)/, '面板要按显隐重建双框');
  assert.match(injectSource, /setWbsUsagePlacement\(key, on \? 'pop' : 'off'\)/, '点显示/隐藏就直接落盘');
  // 去重：显示内容只列真实模块，瓦片与重复项不再进列表。
  assert.match(injectSource, /var WBS_USAGE_MODULES = \[/, '显示内容用一张模块表驱动');
  assert.doesNotMatch(injectSource, /WBS_USAGE_METRICS\.forEach\(function \(metric\) \{\s*\/\/ speed \/ cumulative/, '不再把整张指标表直接铺进显示内容');
  assert.doesNotMatch(injectSource, /chip\.addEventListener\('dragstart'/, '不再支持拖拽落点');
  assert.doesNotMatch(injectSource, /data-usage-zone="row"/, '折叠行落点已移除');
  assert.doesNotMatch(injectSource, /data-usage-zone-list="row"/, '折叠行列表已移除');
  // 面板外观整卡已移除，旧单选不能残留。
  assert.doesNotMatch(injectSource, /'过期提醒'|'速度动效'|'面板密度'|'缓存图形'/, '非指标选项已移除');
  assert.doesNotMatch(injectSource, /name="wbs-panel-density"|name="wbs-cache-style"/, '不再保留面板外观单选');
  const usageSwitchAt = injectSource.indexOf('id="wbs-sess-usage-summary"');
  const enhanceAt = injectSource.indexOf('function buildEnhancePane');
  assert.ok(usageSwitchAt > 0 && usageSwitchAt < enhanceAt, '会话用量汇总应只在主题 Tab 出现一次');
  assert.equal(injectSource.split('id="wbs-sess-usage-summary"').length, 2, '会话用量汇总只允许一处登记');
  assert.match(injectSource, /wbs-pcard-title wbs-usage-card-head"><span>daddy小窗<\/span>[\s\S]{0,240}id="wbs-sess-usage-summary"/, '总开关放在 daddy小窗标题右侧');
  assert.doesNotMatch(injectSource, /显示用量<span class="wbs-ask-hint">/, '不再保留显示用量整行');
});

test('机器人图标在输入工具条「上下文」左侧，明细浮层不推动会话', () => {
  assert.match(injectSource, /function usageSummaryHost\(\)[\s\S]{0,200}conversation-input-area__input-stack/, '仍以输入区为存在前提');
  assert.match(injectSource, /function usageSummaryHost\(\)[\s\S]{0,300}conversation-input'\)/, '输入区缺失时还要退到会话输入容器');
  assert.match(injectSource, /function usageToolbarHost\(\)[\s\S]{0,240}cr-input-toolbar__right/, '入口挂在输入工具条上');
  assert.match(injectSource, /function usageContextSlot\(toolbar\)[\s\S]{0,180}cr-context-usage-tooltip-trigger/, '以「上下文」触发器为落点');
  assert.match(injectSource, /slot\.parentNode\.insertBefore\(unit, slot\)/, '机器人整体（图标+计时）插在「上下文」左边');
  assert.match(injectSource, /'daddy小窗'/, '指标窗统一叫 daddy小窗');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-summary\{/, '折叠小窗样式必须清零');
  assert.match(injectSource, /conversationUsage\.popover = popover;\s*mountPersistentOverlay\(popover\)/, '明细浮层挂 body，避免撑高会话容器');
  const detailRule = injectSource.match(/\.wbs-session-usage-popover\{position:fixed[^']*'/);
  assert.ok(detailRule, '明细必须有独立样式规则');
  assert.match(detailRule[0], /overflow:hidden/, '浮层内部不出现纵向滚动条');
  const usageBlock = injectSource.slice(injectSource.indexOf('function syncConversationUsage'), injectSource.indexOf('var toastRuntime'));
  assert.doesNotMatch(usageBlock, /wbs-session-usage-spacer/, '不再需要占位块');
  assert.doesNotMatch(usageBlock, /listen\(window, 'scroll'/, '不监听滚动来开关入口');
  assert.doesNotMatch(injectSource, /function showUsagePopover/, '旧的悬停浮层逻辑必须移除');
  assert.doesNotMatch(injectSource, /wbs-session-usage-toggle/, '不再需要专门的展开按钮');
  assert.doesNotMatch(injectSource, /setItem\('wbs-usage-detail-open'/, '展开状态不再落盘');
  assert.doesNotMatch(injectSource, /300000/, '上下文分母禁止硬编码 300K 兜底');
  const sync = injectSource.slice(injectSource.indexOf('function syncConversationUsage'), injectSource.indexOf('function setConversationUsageEnabled'));
  assert.ok(sync.indexOf('ensureUsageNodes()') > 0 && sync.indexOf('ensureUsageNodes()') < sync.indexOf('usageSurface()'), '先挂载入口再找会话数据，避免新会话里整块消失');
  assert.match(injectSource, /暂无会话/, '没有选中会话时要有静态占位，不能一直停在读取中');
});

test('浮层跟随机器人图标，底部不够时向上展开并夹进视口', () => {
  const vm = require('node:vm');
  const start = injectSource.indexOf('function usageOverlayRect');
  const end = injectSource.indexOf('function positionUsagePopover');
  assert.ok(start > 0 && end > start, '定位函数必须独立成段便于单测');
  const sandbox = {
    Math, Number, isFinite,
    // 宽度常量在浮层定位函数之外定义，单测沙箱里补一份同名常量。
    USAGE_POPOVER_MIN_WIDTH: 140,
    USAGE_POPOVER_DEFAULT_WIDTH: 300,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + [
    'function usageNumber(value) { var n = Number(value); return isFinite(n) ? n : 0; }',
    'this.__overlay = usageOverlayRect;',
  ].join('\n'), sandbox, { filename: 'usage-overlay.extracted.js' });
  // 图标在输入框右下角：上下都没有多少空间时仍要优先向上。
  const above = sandbox.__overlay({ left: 1180, top: 812, bottom: 840 }, { width: 1440, height: 900 }, 360);
  assert.equal(above.placement, 'above', '空间充足时向上展开');
  assert.equal(above.bottom, 900 - 812 + 8, '下边缘与图标之间留 8px');
  assert.ok(above.width === 360, '默认宽度 360px');
  assert.ok(above.left + above.width <= 1440 - 12, '右侧必须回夹进视口');
  assert.ok(above.maxHeight <= 900 - 24, '高度不超过视口减 24px');
  const below = sandbox.__overlay({ left: 240, top: 60, bottom: 88 }, { width: 1440, height: 900 }, 360);
  assert.equal(below.placement, 'below', '上方不足时翻到下方');
  assert.equal(below.top, 96, '下方展开紧贴图标');
  const narrow = sandbox.__overlay({ left: 1200, top: 500, bottom: 528 }, { width: 1240, height: 900 }, 360);
  assert.ok(narrow.left + narrow.width <= 1240 - 12, '窄屏同样不能溢出');
});

test('入口支持悬浮展开、点击固定与再次点击关闭', () => {
  assert.match(injectSource, /function toggleUsageDetailPin\(\)[\s\S]{0,220}pinUsageDetail/, '点击要在固定与解除之间切换');
  assert.match(injectSource, /function pinUsageDetail\(\)[\s\S]{0,240}conversationUsage\.pinned = true/, '固定状态要落变量');
  assert.match(injectSource, /function collapseUsageDetailIfIdle\(\)[\s\S]{0,220}conversationUsage\.pinned\) return/, '固定后移出指针不收起');
  assert.match(injectSource, /function collapseUsageDetailIfIdle\(\)[\s\S]{0,1400}unit\.matches\(':hover'\)/, '未固定时折叠前要确认指针已离开整块（含时间）');
  assert.match(injectSource, /popover\.matches\(':hover'\)/, '指针在浮层内也不能收起');
  assert.match(injectSource, /conversationUsage\.openMode !== 'hover' \|\| conversationUsage\.pinned/, '悬浮模式才自动弹出');
  // 交互挂在整块容器上：时钟与图标是一体的，点时间等于点图标。
  assert.match(injectSource, /function bindUsageUnitInteractions\(unit\)/, '整块容器要有自己的交互绑定');
  assert.match(injectSource, /listen\(unit, 'mouseenter', function \(\) \{/, '悬停整块展开明细');
  assert.match(injectSource, /listen\(unit, 'mouseleave', scheduleHideUsageDetail\)/, '移出整块要安排折叠');
  assert.match(injectSource, /listen\(unit, 'click', function \(event\) \{/, '点击整块切换固定');
  assert.match(injectSource, /if \(!conversationUsage\.popover \|\| conversationUsage\.popover\.hidden\) \{\s*setUsageDetailOpen\(true\);/, '第一次点击展开');
  assert.match(injectSource, /if \(!conversationUsage\.pinned\) \{\s*pinUsageDetail\(\);/, '第二次点击固定');
  assert.match(injectSource, /closeUsageDetail\(\);\s*\}\);/, '已固定后再点关闭');
  assert.match(injectSource, /if \(event\.key === 'Escape'\) \{ closeUsageDetail\(\); return; \}/, 'Esc 直接关闭');
  assert.doesNotMatch(injectSource, /listen\(document, 'pointerdown'[\s\S]{0,420}unpinUsageDetail\(\)/, '钉住后点外部不再解除，避免误触隐藏');
});

test('标题栏图钉钉住后禁拖动并可调宽', () => {
  assert.match(injectSource, /var pinButton = el\('button', 'wbs-session-usage-pin'\)/, '复制按钮左侧要有图钉');
  assert.match(injectSource, /titleActions\.appendChild\(pinButton\);[\s\S]{0,900}titleActions\.appendChild\(copyButton\)/, '图钉排在复制之前');
  assert.match(injectSource, /pinButton\.setAttribute\('aria-pressed', 'false'\)/, '图钉要有按下状态');
  assert.match(injectSource, /listen\(pinButton, 'click'[\s\S]{0,160}toggleUsagePinned\(\)/, '图钉点击只切换固定');
  assert.match(injectSource, /function toggleUsagePinned\(\) \{[\s\S]{0,140}if \(conversationUsage\.pinned\) unpinUsageDetail\(\);\n\s*else pinUsageDetail\(\);/, '图钉永远不带关闭语义');
  assert.match(injectSource, /function applyUsagePinState\(pinned\)[\s\S]{0,520}pin\.title = pinned \? '取消钉住' : '钉住小窗'/, '钉住后图钉文案要翻转');
  assert.doesNotMatch(injectSource, /function wireUsagePopoverDrag\(popover, handle\) \{\n\s*listen\(handle, 'pointerdown', function \(event\) \{\n\s*if \(conversationUsage\.pinned\) return;/, '钉住只表示常显，仍然可以拖动');
  assert.match(injectSource, /function wireUsagePopoverResize\(popover, handle\)/, '左边缘可拖调宽');
  assert.match(injectSource, /localStorage\.setItem\(USAGE_POPOVER_WIDTH_KEY/, '宽度要落盘');
  // 新建会话浮层默认悬浮打开（未钉住）：手柄不能只在钉住时出现，否则宽度看起来不可调。
  assert.match(injectSource, /\.wbs-session-usage-popover:not\(\[hidden\]\) \.wbs-session-usage-resize\{display:block\}/, '浮层打开就要出现调宽手柄，钉住只负责常显');
  const resize = injectSource.slice(injectSource.indexOf('function wireUsagePopoverResize'),
    injectSource.indexOf('var USAGE_MODULE_ORDER_KEY'));
  assert.doesNotMatch(resize, /if \(!conversationUsage\.pinned\) return;/, '调宽不能要求先钉住');
  assert.match(resize, /if \(!conversationUsage\.pinned\) pinUsageDetail\(\);/, '开始调宽要顺手钉住，松手后不会被悬浮收起逻辑关掉');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-popover\.is-pinned \.wbs-session-usage-detail-title-row[^']*cursor:default/, '钉住后标题仍显示可拖动光标');
  assert.match(injectSource, /function unpinUsageDetail\(\) \{[\s\S]{0,360}if \(conversationUsage\.openMode === 'hover'\) scheduleHideUsageDetail\(\)/, '取消钉住不直接消失，等指针移开才收起');
});

test('默认锚定机器人图标上方，位置与宽度持久化', () => {
  assert.match(injectSource, /var width = Math\.max\(USAGE_POPOVER_MIN_WIDTH, Math\.min\(usageNumber\(panelWidth\) \|\| USAGE_POPOVER_DEFAULT_WIDTH/, '默认宽度按最小/默认宽度收口，窄窗再按视口收');
  assert.match(injectSource, /var anchor = launcher && launcher\.parentNode \? launcher\.getBoundingClientRect\(\) : null/, '默认锚定机器人图标');
  assert.match(injectSource, /var box = usageOverlayRect\(anchor, \{ width: window\.innerWidth, height: window\.innerHeight \}, width\)/, '锚点上方展开');
  assert.match(injectSource, /localStorage\.getItem\(USAGE_POP_POS_KEY\)/, '位置落盘并在重进时恢复');
  assert.match(injectSource, /function keepUsagePopoverInView\(\)/, '内容变长后要整体上移避免被裁');
  assert.match(injectSource, /if \(conversationUsage\.interacting\) return;/, '拖动与调宽期间不自动挪位置');
});

test('档位文字常驻标题右侧，已滑过的刻度圆点隐藏', () => {
  const slider = injectSource.slice(injectSource.indexOf('function buildUsageSlider('), injectSource.indexOf('function ensureUsageNodes('));
  assert.match(slider, /head\.appendChild\(el\('span', 'wbs-session-usage-slider-title', title\)\)/, '标题常驻');
  assert.match(slider, /var value = el\('span', 'wbs-session-usage-slider-value', '—'\);[\s\S]{0,60}head\.appendChild\(value\)/, '档位文字常驻标题右侧');
  assert.doesNotMatch(injectSource, /wbs-session-usage-slider-bubble/, '不再使用跟手柄的气泡');
  assert.match(injectSource, /nodes\[j\]\.className = 'wbs-session-usage-slider-tick' \+ \(j <= index \? ' is-done' : ''\)/, '滑过的档位圆点打上已完成标记');
  assert.match(injectSource, /\.wbs-session-usage-slider-tick\.is-done\{display:none\}/, '已滑过的圆点直接隐藏');
  assert.match(injectSource, /setUsageSliderValue\(valueNode, usageWindowLabel\(lengths\[index\]\)\)/, '上下文档位文字随选择更新');
  assert.match(injectSource, /setUsageSliderValue\(valueNode, stops\[index\] \? stops\[index\]\.label/, '思考强度档位文字随选择更新');
  assert.match(injectSource, /wbs-session-usage-slider-value-roll/, '视觉读数走两行竖带滚动');
});

test('胶囊样式六套配色在小窗设置面板里切换并带缩略预览', () => {
  assert.match(injectSource, /var USAGE_SLIDER_THEMES = \[/, '六套主题清单');
  assert.match(injectSource, /sliderStyle: \{ store: 'wbs-usage-slider-style', type: 'enum', fallback: 'deepseek', values: \['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax'\] \}/, '偏好枚举登记 MiniMax');
  assert.match(injectSource, /data-usage-slider-style-opt="' \+ theme\.key/, '样式项动态生成');
  assert.match(injectSource, /function usageSliderItemHtml\(theme, active\)/, '每项是一条完整胶囊');
  assert.match(injectSource, /class="wbs-usage-slider-item-name"/, '样式名写在胶囊上方');
  assert.match(injectSource, /if \(leftSpace >= minWidth\) \{[\s\S]{0,140}place\(popRect\.left - gap - leftWidth/, '面板优先贴左侧');
  assert.match(injectSource, /if \(rightSpace >= minWidth\) \{[\s\S]{0,140}place\(popRect\.right \+ gap/, '左侧放不下翻右侧');
  assert.match(injectSource, /var box = usageSliderConfigRect\(rect, \{ width: window\.innerWidth, height: window\.innerHeight \}, width, height\);/,
    '落点统一交给 usageSliderConfigRect 算，保证永远不压住小窗');
  // 滑条的显示与隐藏在设置「daddy小窗 → 显示内容」里，样式面板不再重复一套入口。
  assert.doesNotMatch(injectSource, /data-usage-slider-hide/, '主题样式面板不再提供隐藏项');
  assert.doesNotMatch(injectSource, /wbs-usage-slider-config-item\.is-hidden/, '隐藏项的专用样式一并移除');
  assert.match(injectSource, /key: 'deepseek', name: 'DeepSeek', tag: '深海蓝',[\s\S]{0,120}accent: '#4d6bfe'/, 'DeepSeek 用品牌蓝');
  assert.match(injectSource, /key: 'kimi', name: 'Kimi', tag: '银灰',[\s\S]{0,200}linear-gradient\(90deg,#18181b 0%,#3f3f46/, 'Kimi 用黑色系');
  assert.match(injectSource, /key: 'minimax', name: 'MiniMax', tag: '绯橙',[\s\S]{0,160}accent: '#ff3763', accentDark: '#ff7d94'/, 'MiniMax 用品牌绯红与深色提亮');
  assert.match(injectSource, /key: 'minimax',[\s\S]{0,700}fillLight: 'linear-gradient\(90deg,#8e0c1a 0%,#cc2c7e 38%,#e94d6f 74%,#e94d6f 100%\)'/, 'MiniMax 浅色填充降饱和后收在柔绯红');
  assert.match(injectSource, /\.wbs-usage-slider-config-item\.is-minimax \.wbs-usage-slider-item-capsule/, 'MiniMax 预览有暖色内发光');
  assert.match(injectSource, /\.wbs-style-swatch\.is-minimax\{background:linear-gradient\(90deg,#8e0c1a 0%,#e94d6f 56%,#ec9a77 100%\)\}/, '缩略色样覆盖 MiniMax');
  assert.match(injectSource, /\.wbs-session-usage-popover\[data-usage-slider-style="minimax"\]\{--wbs-usage-radius-panel:20px;--wbs-usage-radius-inner:13px\}/, 'MiniMax 浮层用大圆角几何');
  assert.match(injectSource, /\.wbs-style-swatch\.is-off\{background:repeating-linear-gradient/, '隐藏项用置灰缩略');
  assert.match(injectSource, /\.wbs-session-usage-slider\.is-max \.wbs-session-usage-slider-track\{box-shadow/, '满档要有发光反馈');
  assert.match(injectSource, /var USAGE_SLIDER_SPARKS = \[/, '满档粒子参数表');
  assert.match(injectSource, /\.wbs-session-usage-slider-spark\{[^']*opacity:var\(--wbs-spark-b/, '粒子静止撒点，明暗按相位错开');
  assert.match(injectSource, /@keyframes wbs-slider-spark-field\{/, '粒子整层呼吸关键帧');
  assert.match(injectSource, /\.wbs-session-usage-slider\.is-max \.wbs-session-usage-slider-sparks\{opacity:1;animation:wbs-slider-spark-field/, '只有满档显示粒子，且整层只跑一个动画');
  assert.doesNotMatch(injectSource, /animation:wbs-slider-spark-float/, '不再给每颗粒子单独挂无限动画');
  // 满档不再逐主题写第二份渐变：直接复用主题填充，避免又一处配色漂移。
  assert.match(daddyUiCss, /--wbs-slider-max-fill: var\(--wbs-slider-fill\);/, '满档渐变复用主题填充');
  assert.doesNotMatch(injectSource, /data-usage-slider-style="[a-z]+"\] \.wbs-session-usage-slider\{--wbs-slider-max-fill/, '满档不再逐主题写一份');
  assert.match(injectSource, /is-charged:not\(\.is-max\) \.wbs-session-usage-slider-fill\{box-shadow/, '低档也有末端辉光');
});

test('样式预览复用正式滑条结构、统一手柄与实时扫光', () => {
  const start = injectSource.indexOf('var USAGE_SLIDER_THEMES = [');
  const end = injectSource.indexOf('function renderUsageSliderConfig()');
  const offsetStart = injectSource.indexOf('var USAGE_SLIDER_KNOB =');
  const offsetEnd = injectSource.indexOf('// 星尘层', offsetStart);
  const iconStart = injectSource.indexOf('var USAGE_ICONS = {');
  const iconEnd = injectSource.indexOf('function buildUsageLauncher(', iconStart);
  assert.ok(start > 0 && end > start && offsetStart > 0 && offsetEnd > offsetStart && iconStart > 0 && iconEnd > iconStart);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext([
    injectSource.slice(offsetStart, offsetEnd),
    injectSource.slice(iconStart, iconEnd),
    injectSource.slice(start, end),
    'this.__preview = usageSliderItemHtml(USAGE_SLIDER_THEMES[0], true);',
  ].join('\n'), sandbox);
  const html = sandbox.__preview;
  for (const className of ['wbs-session-usage-slider-track', 'wbs-session-usage-slider-fill',
    'wbs-session-usage-slider-energy', 'wbs-session-usage-slider-knob']) {
    assert.ok(html.includes(className), `预览必须复用正式 ${className}`);
  }
  assert.doesNotMatch(html, /wbs-session-usage-slider-sweep/, '预览不再带扫光层（胶囊中间那道亮线）');
  assert.match(html, /data-usage-slider-style="codex"/, '预览携带同一套主题标识');
  assert.match(html, /wbs-usage-slider-item-name">ChatGPT</, '主题样式面板里这套主题显示名为 ChatGPT');
  assert.doesNotMatch(html, />Codex</, '面板不再显示旧主题名 Codex');
  // 填充右端停到手柄圆心：圆角头被 24px 手柄整块盖住，上下不会露出月牙缝。
  assert.match(html, /width:calc\(12px \+ \(100% - 24px\) \* 0\.68\)/, '预览填充与手柄共用同一段位移');
  assert.match(html, /left:calc\(12px \+ \(100% - 24px\) \* 0\.68\)/, '预览手柄仍按 24px 手柄位移公式定位');
  const daddyUiCss = read('scripts/daddy-ui.css');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-drift/, '渐变漂移已停用：每帧重绘整条轨道，代价远大于观感');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-sheen|@keyframes wbs-ui-capsule-flow/, '扫光与横向亮带关键帧全部删除');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-sweep[\s\S]{0,60}display:\s*none/, '旧扫光层强制隐藏');
  // 星尘/火花/刻度不再被隐藏：视觉冲击力来自这三层，只把配色收进主题变量。
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-stars\s*\{[\s\S]{0,200}display:\s*block/, '星尘层保留并铺满填充区');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-stars\s*\{[\s\S]{0,260}overflow:\s*hidden/, '星点裁进胶囊形状，不飘在圆角外');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-star-dot\s*\{[\s\S]{0,320}background:\s*var\(--wbs-slider-star/, '星点使用主题星色');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-star-dot\s*\{[\s\S]{0,700}opacity:\s*var\(--wbs-star-a/, '星点明暗由亮度变量决定，不逐颗播动画');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-star-twinkle/, '星点不再逐颗无限闪烁');
  assert.doesNotMatch(daddyUiCss, /wbs-session-usage-slider-(?:stars|sparks|ticks)[\s\S]{0,120}display:\s*none !important/, '不再整层隐藏粒子');
  assert.match(injectSource, /data-usage-theme-name/, '主题名同步显示在标题栏');
  assert.doesNotMatch(injectSource, /实时动效预览/, '样式面板不再摆一行解释性小字');
  assert.match(injectSource, /var dock = usageDockRect\(width\) \|\| usageCornerRect\(width\);/, '默认先停靠会话列右侧空白带，放不下再落右下角');
  assert.match(injectSource, /box\.left = 12;/, '两侧都没空间时才退回视口最左侧');
});

test('主题面板行内移除冗余 tag 小字，只留名称与勾选，并带按压/键盘焦点反馈', () => {
  // 渐变条已经表达颜色，行内再挂「翡翠绿 / 紫色 / 银灰」属于重复的辅助说明文字。
  assert.doesNotMatch(injectSource, /wbs-usage-slider-item-tag/, '渲染与内联 CSS 不再产出 tag 节点');
  assert.doesNotMatch(daddyUiCss, /\.wbs-usage-slider-item-tag\b/, '外部 CSS 不再有 tag 样式');
  // USAGE_SLIDER_THEMES 的 tag 数据字段保留（其它逻辑可能消费），只删渲染。
  assert.match(injectSource, /tag: '翡翠绿'/, '主题表的 tag 数据字段保留');
  // 预览行只剩 name + check，结构完整。
  const start = injectSource.indexOf('var USAGE_SLIDER_THEMES = [');
  const end = injectSource.indexOf('function renderUsageSliderConfig()');
  const offsetStart = injectSource.indexOf('var USAGE_SLIDER_KNOB =');
  const offsetEnd = injectSource.indexOf('// 星尘层', offsetStart);
  const iconStart = injectSource.indexOf('var USAGE_ICONS = {');
  const iconEnd = injectSource.indexOf('function buildUsageLauncher(', iconStart);
  assert.ok(start > 0 && end > start && offsetStart > 0 && offsetEnd > offsetStart && iconStart > 0 && iconEnd > iconStart);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext([
    injectSource.slice(offsetStart, offsetEnd),
    injectSource.slice(iconStart, iconEnd),
    injectSource.slice(start, end),
    'this.__preview = usageSliderItemHtml(USAGE_SLIDER_THEMES[1], false);',
  ].join('\n'), sandbox);
  const html = sandbox.__preview;
  assert.ok(html.includes('wbs-usage-slider-item-name'), '行内保留主题名');
  assert.ok(html.includes('wbs-usage-slider-item-check'), '行内保留勾选');
  assert.ok(!html.includes('wbs-usage-slider-item-tag'), '行内不再渲染 tag 小字');
  // 交互反馈：按压态、键盘焦点环与选中态辉光必须存在，且全部走语义强调色 token。
  assert.match(daddyUiCss, /\.wbs-usage-slider-config \.wbs-usage-slider-config-item:active\s*\{[\s\S]{0,60}transform:\s*scale/, '主题项有按压反馈');
  assert.match(daddyUiCss, /\.wbs-usage-slider-config \.wbs-usage-slider-config-item:focus-visible\s*\{[\s\S]{0,80}outline:\s*2px solid var\(--wbs-ui-ring\)/, '键盘切换主题有可见焦点环');
  assert.match(daddyUiCss, /\.wbs-usage-slider-config \.wbs-usage-slider-config-item\.is-active[\s\S]{0,280}box-shadow:[\s\S]{0,140}--wbs-ui-accent/, '选中态有主题色描边与辉光');
  assert.match(daddyUiCss, /\.wbs-session-usage-popover\.wbs-session-usage-popover::before[\s\S]{0,340}box-shadow:[\s\S]{0,80}--wbs-ui-accent/, '顶部主题光束带辉光');
  assert.doesNotMatch(daddyUiCss, /\[data-usage-slider-style="[a-z]+"\]\s*\{[\s\S]{0,200}--wbs-usage-accent/, '外部 CSS 仍不写第二份逐主题强调色');
});

test('六套主题配色统一为一个主题色加近白星点：顶部光束、左下辉光与星点不带第二色相', () => {
  // 之前 Gemini 用 Google 五色梁 + 品牌黄星、Kimi 梁尾与星点是青色，
  // 与另外三套「同色相渐变 + 近白星点」不一致；这里把统一口径锁死，避免再漂移回多色。
  const themesStart = injectSource.indexOf('var USAGE_SLIDER_THEMES = [');
  const themesEnd = injectSource.indexOf('function renderUsageSliderConfig()');
  const fnStart = injectSource.indexOf('function usageAccentSoft(hex, alpha) {');
  const fnEnd = injectSource.indexOf('function collapseUsageDetailIfIdle() {');
  assert.ok(themesStart > 0 && themesEnd > themesStart && fnStart > 0 && fnEnd > fnStart);
  const sandbox = {
    document: { documentElement: { getAttribute() { return ''; }, className: '' }, body: null, querySelectorAll() { return []; } },
    window: { getComputedStyle() { return { backgroundColor: '' }; } },
  };
  vm.createContext(sandbox);
  vm.runInContext([
    injectSource.slice(themesStart, themesEnd),
    injectSource.slice(fnStart, fnEnd),
    'this.__themes = USAGE_SLIDER_THEMES; this.__vars = usageThemeVars;',
  ].join('\n'), sandbox);
  const themes = sandbox.__themes;
  const usageThemeVars = sandbox.__vars;
  assert.equal(themes.length, 6, '仍是六套主题');
  const byKey = {};
  for (const t of themes) byKey[t.key] = t;

  // Gemini：纯紫梁 + 近白紫星，不再带 Google 五色与品牌黄。
  const gemini = byKey.gemini;
  for (const stop of ['#4285f4', '#ea4335', '#fbbc05', '#34a853']) {
    assert.ok(!gemini.rail.includes(stop), `Gemini 顶部光束不再含 Google 色 ${stop}`);
  }
  assert.equal(gemini.star, '#ede9fe', 'Gemini 浅色星回到近白紫');
  assert.equal(gemini.starDark, '#ddd6fe', 'Gemini 深色星是浅紫');
  assert.ok(!gemini.glowSoft.includes('66,133,244'), 'Gemini 左下辉光不再用 Google 蓝');

  // Kimi：银灰梁收尾回到灰色，星点回到近白，不再用青色。
  const kimi = byKey.kimi;
  assert.ok(!kimi.rail.includes('#00f6ff'), 'Kimi 梁尾不再用青色');
  assert.equal(kimi.star, '#f4f4f5', 'Kimi 浅色星回到近白灰');
  assert.equal(kimi.starDark, '#e4e4e7', 'Kimi 深色星是浅灰');
  assert.ok(!kimi.glowSoft.includes('0,246,255'), 'Kimi 左下辉光不再用青色');

  // 每套主题都补齐了原型里明/暗两套墨色、光晕与阴影字段。
  for (const key of ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax']) {
    const t = byKey[key];
    for (const field of ['ink', 'inkDark', 'glow', 'glowDark', 'glowSoft', 'glowSoftDark',
      'shadowPanel', 'shadowPanelDark', 'starDark', 'rail', 'accent', 'accentDark', 'fill', 'fillLight',
      'energy', 'energyLight', 'ink', 'liquidNormal', 'liquidNormalDark', 'liquidInkOk', 'liquidInkOkDark',
      'liquidOn', 'liquidOnDark', 'tankBg', 'tankBgDark', 'sliderC1', 'sliderC2', 'sliderC3', 'sliderC4', 'sliderC4Dark']) {
      assert.ok(typeof t[field] === 'string' && t[field].length > 0, `${key} 缺字段 ${field}`);
    }
  }

  // MiniMax：品牌绯红到橙的渐变，墨色取官方深绯红，浅深两套都在可读对比度内。
  const minimax = byKey.minimax;
  assert.equal(minimax.ink, '#9a0010', 'MiniMax 浅色墨色用官方深绯红');
  assert.equal(minimax.inkDark, '#ff8a9a', 'MiniMax 深色墨色提亮为浅绯红');
  assert.match(minimax.rail, /#cc2c7e,#e94d6f 58%,#e97a4e/, '光束走降饱和后的玫红到橙');
  for (const other of ['#7a27ff', '#1ba4ff', '#38cdff']) {
    assert.ok(!minimax.rail.includes(other) && !minimax.fill.includes(other), `MiniMax 不混入品牌辅助色 ${other}`);
  }
  assert.equal(minimax.star, '#ffe4ea', 'MiniMax 浅色星是近白绯红');
  assert.equal(minimax.starDark, '#ffd6e0', 'MiniMax 深色星是浅绯红');

  // usageThemeVars 把墨色与阴影内联到浮层；深色取深色那套。
  const light = usageThemeVars(gemini, false);
  const dark = usageThemeVars(gemini, true);
  assert.equal(light['--wbs-usage-accent-ink'], gemini.ink, '浅色浮层拿到逐主题墨色');
  assert.equal(light['--wbs-slider-ink'], gemini.ink, '滑条文字墨色跟随主题');
  assert.equal(light['--wbs-slider-star'], gemini.star, '浅色星色');
  assert.equal(dark['--wbs-slider-star'], gemini.starDark, '深色取深色星色');
  assert.equal(dark['--wbs-usage-accent-ink'], gemini.inkDark, '深色取深色墨色');
  assert.equal(light['--wbs-usage-shadow-panel'], gemini.shadowPanel, '浅色阴影来自主题');
  assert.equal(dark['--wbs-usage-shadow-panel'], gemini.shadowPanelDark, '深色取深色阴影');
  assert.ok(light['--wbs-usage-theme-rail'].includes('#8b5cf6'), '光束变量随主题进内联');
});

test('液罐液体颜色跟随所选主题样式切换，不再停在首次绘制的颜色', () => {
  // 之前缓存键只认档位 class 与宿主深浅色：切到另一套主题后液体仍是第一次画出来的颜色
  // （默认 DeepSeek 蓝），和胶囊、顶部光束对不上。这里用真实函数验证缓存键与失效时机。
  const start = injectSource.indexOf('function usageTankParseColor(');
  const end = injectSource.indexOf('function usageTankEdge(');
  const fallback = injectSource.match(/var USAGE_TANK_FALLBACK_RGB = (\[[^\]]*\]);/);
  assert.ok(start > 0 && end > start && fallback, '液体颜色函数与兜底色必须在源码里');
  const live = { theme: 'deepseek', color: '#4d6bfe' };
  let reads = 0;
  const sandbox = {
    document: {
      documentElement: {
        className: '',
        getAttribute(name) { return name === 'data-wbs-theme-accent' ? live.theme : ''; },
      },
      body: { getAttribute() { return ''; } },
    },
    window: {
      getComputedStyle() {
        reads += 1;
        return { getPropertyValue() { return live.color; } };
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext([
    'var USAGE_TANK_FALLBACK_RGB = ' + fallback[1] + ';',
    injectSource.slice(start, end),
    'var conversationUsage = { tankColorKey: "", tankColor: null };',
    'this.__liquid = usageTankLiquid; this.__state = conversationUsage;',
  ].join('\n'), sandbox);
  const hero = { className: 'wbs-session-usage-hero' };

  assert.deepEqual(Array.from(sandbox.__liquid(hero)), [77, 107, 254], '默认主题读到 DeepSeek 蓝');
  assert.equal(reads, 1, '首次绘制读一次计算样式');
  assert.deepEqual(Array.from(sandbox.__liquid(hero)), [77, 107, 254], '主题没变时走缓存');
  assert.equal(reads, 1, '缓存命中不再读计算样式');

  live.theme = 'codex';
  live.color = '#10a37f';
  assert.deepEqual(Array.from(sandbox.__liquid(hero)), [16, 163, 127], '切到 ChatGPT 这套主题后液体跟着变绿');
  assert.equal(reads, 2, '换主题必须重读计算样式');

  // 主题变量被重写时 applyUsageSliderStyle 会清空缓存键，键没变也要重读。
  live.color = '#8b5cf6';
  assert.deepEqual(Array.from(sandbox.__liquid(hero)), [16, 163, 127], '缓存仍在时保持旧色');
  sandbox.__state.tankColorKey = '';
  assert.deepEqual(Array.from(sandbox.__liquid(hero)), [139, 92, 246], '缓存失效后读到新写入的主题色');
  assert.equal(reads, 3, '缓存失效触发一次重读');

  assert.match(injectSource, /conversationUsage\.styleSig = styleSig;[\s\S]{0,240}conversationUsage\.tankColorKey = '';/,
    '主题变量重写时清空液体颜色缓存');
});

test('本轮与会话统计进入消息末尾卡片，不再走旧的统计行', () => {
  assert.match(injectSource, /turn\.creditKnown = false;[\s\S]{0,80}turn\.credit \+= credit/, '积分按轮累计并记录未知');
  assert.match(injectSource, /turn\.outputTokens \+= output/, '输出 Token 单独累计用于算速度');
  assert.match(injectSource, /function usageTurnSpeedValue\(turn\)/, '本轮速度单独计算');
  assert.match(injectSource, /function latestUsageTurn\(state\)/, '取最近一条已完成轮次');
  assert.doesNotMatch(injectSource, /syncTurnUsageRows|wbs-turn-usage/, '不再走旧的统计行实现');
  assert.match(injectSource, /usageMessageStat\('Token', formatUsageTokens\(turn\.tokens\), prefix \+ '-token'\)/, '本轮 Token 进消息卡');
  assert.match(injectSource, /usageMessageStat\('耗时', duration > 0 \? formatUsageDuration\(duration\) : '—', prefix \+ '-duration'\)/, '本轮耗时进消息卡');
  assert.match(injectSource, /usageMessageStat\('Token', metrics \? formatUsageTokens\(metrics\.cumulativeTokens\) : '—', 'session-token'\)/, '会话总 Token 进最后一张卡');
  assert.match(injectSource, /usageMessageStat\('耗时', metrics && metrics\.cumulativeDurationMs > 0/, '会话总耗时进最后一张卡');
  // 积分的「已知」口径只有一处实现（usageCreditText），卡片、模型表与会话行共用，
  // 未知值仍由调用方先判成「—」，不把 ≥ 前缀混进卡片。
  assert.match(injectSource, /function usageCreditText\(value\) \{\s*return formatUsageCredit\(value, true\);/, '积分已知口径只留一个入口');
  assert.match(injectSource, /metrics && metrics\.cumulativeCreditKnown \? usageCreditText\(metrics\.cumulativeCredit\)/, '会话总积分保留已知口径');
});

test('浮层分段渲染函数不得与图表区重名', () => {
  // 图表区已有 renderUsageBreakdown(panel, days, ...)，同名会让浮层调用命中错误签名。
  // 浮层自己的明细渲染已整体挪进悬浮网格窗口（renderUsageContextGrid），这里只锁重名。
  assert.equal(injectSource.split('function renderUsageBreakdown(').length, 2, 'renderUsageBreakdown 只能保留图表区那一份');
  assert.doesNotMatch(injectSource, /function renderUsageContextBreakdown\(/, '旧的浮层明细渲染已删除');
  assert.match(injectSource, /function renderUsageContextGrid\(metrics\)/, '明细改由网格窗口渲染');
  assert.doesNotMatch(injectSource, /renderUsageBreakdown\(popover, metrics\)/, '浮层不能调用图表区的签名');
  assert.doesNotMatch(injectSource, /function renderUsageRecent\(|function renderUsageTurn\(/, '已删除的模块不能留空函数');
  for (const name of ['renderUsageContextHero', 'renderUsageStats', 'renderUsageModelTable',
    'renderUsageContextSelector', 'renderUsageThinking', 'ensureUsageLauncher', 'ensureUsageNodes',
    'usageOverlayRect', 'positionUsagePopover', 'usageLiveHidden', 'updateUsageLiveText', 'startUsageTicker',
    'stopUsageTicker', 'pinUsageDetail', 'unpinUsageDetail', 'toggleUsageDetailPin']) {
    assert.equal(injectSource.split(`function ${name}(`).length, 2, `${name} 只能有一份定义`);
  }
});

test('生成中的计时不因收起浮层而停摆', () => {
  const closeBranch = injectSource.slice(injectSource.indexOf('function setUsageDetailOpen'), injectSource.indexOf('function pinUsageDetail'));
  assert.doesNotMatch(closeBranch, /stopUsageTicker\(\)/, '收起浮层不能停表，汇总行还在显示实时计时');
  assert.doesNotMatch(injectSource, /，点击打开 daddy 小窗/, '悬浮提示不再拼「进行中 Ns」');
  assert.doesNotMatch(injectSource, /launcher\.title/, '入口按钮悬浮即展开小窗，不再挂原生悬浮提示');
  assert.match(injectSource, /launcher\.setAttribute\('aria-label', wbsTranslateString\('daddy小窗', WBS_LANGUAGE\)\)/,
    '无障碍名称固定为「daddy小窗」并跟随语言');
  assert.doesNotMatch(injectSource, /conversationUsage\.liveTimer/, '图标右侧的计时块已整体移除（本轮耗时只留在小窗里）');
  assert.match(injectSource, /function usageLiveHidden\(live\)[\s\S]{0,60}return !live;/, '进行中的状态只在有活动时出现');
  assert.match(injectSource, /if \(!\(current && current\.live\) && !open\) stopUsageTicker\(\);/, '计时器在 live 消失且浮层关闭后自行退出');
  assert.match(injectSource, /setInterval\(function \(\)/, '每秒推进一次');
});

test('浮层用大数字、堆叠条与图例，单模型不重复列表', () => {
  assert.match(injectSource, /var hero = el\('div', 'wbs-session-usage-hero'\)/, '上下文要做成大数字块');
  assert.match(injectSource, /wbs-session-usage-hero-pct/, '百分比要有独立节点');
  assert.match(injectSource, /function renderUsageHeroBar\(metrics\)/, '进度条按分解着色');
  assert.match(injectSource, /bar\.style\.setProperty\('--wbs-usage-level', levelKey\)/, '液罐液位由 --wbs-usage-level 驱动，不再渲染横向分段');
  assert.match(injectSource, /function usageDistributePercents\(values, percentage\)/, '五项占比合计不超过总占比');
  assert.match(injectSource, /\.wbs-session-usage-hero-pct-roll\{[^']*font-size:22px/, '主数字竖带明显大于正文，同时收进统一字号阶梯');
  assert.match(injectSource, /\.wbs-session-usage-hero-breakdown\{display:flex;flex-direction:column;gap:1px;min-width:0;margin-top:4px\}/, '明细单列排在液罐右侧');
  assert.match(injectSource, /\.wbs-session-usage-grid-row-pct\{[^']*text-align:right/, '百分比右对齐');
  assert.match(injectSource, /sort\(function \(a, b\) \{ return b\.value - a\.value; \}\)/, '分类按百分比从高到低排序');
  assert.match(injectSource, /\.wbs-session-usage-detail-head\[hidden\],\.wbs-session-usage-detail-body\[hidden\]\{display:none\}/, 'grid 布局会盖掉 hidden，必须显式补规则');
  assert.match(injectSource, /models\.length === 0/, '没有模型时才收起明细表');
  assert.match(injectSource, /state\.models\[0\]\.modelName \+ ' × ' \+ state\.models\[0\]\.calls/, '收明细时仍保留「模型名 × 次数」');
  assert.match(injectSource, /if \(line && state && state\.models && state\.models\.length\) \{[\s\S]{0,150}line\.hidden = false/, '放不下时用一行汇总顶替明细表');
});

test('大百分比的字距必须为正，数字与百分号不能互相压住', () => {
  // 粗体数字的左右侧边距几乎为零：负字距会让「44%」的墨迹直接叠在一起，
  // 视觉上就是数字被遮挡。基础、紧凑、窄窗、主题四档字号都要守住这条。
  const rules = injectSource.match(/[^{}']*wbs-session-usage-hero-pct-roll[^{}']*\{[^}]*\}/g) || [];
  assert.ok(rules.length >= 4, `应能取到四档以上的主数字规则，实际 ${rules.length}`);
  rules.forEach((rule) => {
    assert.doesNotMatch(rule, /letter-spacing:\s*-/, `主数字不允许负字距：${rule.slice(0, 90)}`);
    assert.doesNotMatch(rule, /letter-spacing:\s*-\s*\.?\d*em/, `主数字不允许负 em 字距：${rule.slice(0, 90)}`);
  });
  assert.match(injectSource, /\.wbs-session-usage-hero-pct-roll\{[^']*letter-spacing:\.03em/, '基础档保留一点正字距，字形才不会贴边');
});

test('上下文只留大百分比走会话指标那套滚字，已用行已删除', () => {
  // 竖带靠 transform 位移，主题的 background-clip:text 遮罩不覆盖这类后代，数字会整段消失。
  assert.match(injectSource, /usageRollContextText\(hero\.querySelector\('\.wbs-session-usage-hero-pct-roll'\),/,
    '大百分比走统一滚字，不再重建整串');
  assert.doesNotMatch(injectSource, /hero-used|hero-limit/, '「已用 xxx / yyy」那一行与节点已删除');
  assert.doesNotMatch(injectSource, /'已用 ' \+ formatUsageTokens/, '不再拼已用文字');
  assert.doesNotMatch(injectSource, /wbs-session-usage-hero-pct-digit-strip/, '三列竖带已删除');
  assert.doesNotMatch(injectSource, /function setUsagePctRoll\(/, '竖带定位函数已删除');
  assert.match(injectSource, /\[data-usage-slider-style="gemini"\] \.wbs-session-usage-hero-pct-roll\{color:#a78bfa\}/,
    'Gemini 大数字改成实心紫，不再被文字遮罩吞掉');
  assert.match(injectSource, /function usageRollContextText\(node, next\)/, '上下文与指标共用同一个滚字入口');
});

test('悬浮上下文明细只在分类结构变化时重建，数值原地滚字', () => {
  assert.match(injectSource, /var shape = model\.parts\.map\(function \(part\) \{ return part\.key; \}\)\.join\(','\);/,
    '结构签名只认分类与顺序，数值变化不触发整块重建');
  assert.match(injectSource, /conversationUsage\.gridLegend = cache;/, '明细节点缓存跨刷新复用');
  assert.match(injectSource, /usageRollContextText\(slot\.value, formatUsageTokens\(part\.value\)\)/, 'token 绝对值原地滚字');
  assert.match(injectSource, /usageRollContextText\(slot\.pct, formatUsagePercent\(model\.percents\[index\] \|\| 0\)\)/, '百分比原地滚字');
  assert.doesNotMatch(injectSource, /data-legend-key/, '旧的整块重建缓存键已删除');
});

test('本轮与会话瓦片按清单渲染并支持自定义显隐', () => {
  assert.match(injectSource, /var WBS_USAGE_TILES = \[/, '瓦片清单集中一份');
  for (const label of ['本轮 Token', '本轮积分', '本轮速度', '本轮耗时', '会话总 Token', '会话总积分', '会话平均速度', '会话总耗时']) {
    assert.ok(injectSource.includes(`label: '${label}'`), `${label} 瓦片要有登记`);
  }
  assert.equal((injectSource.match(/\{ key: '(turnDuration|turnSpeed|turnTokens|turnCredit|sessionDuration|sessionTokens|sessionCredit|averageSpeed)'/g) || []).length, 8, '抽屉列表固定八块');
  assert.match(injectSource, /\{ key: 'turnTokens', label: '本轮 Token'[\s\S]{0,400}key: 'sessionDuration', label: '会话总耗时'/, '默认顺序按本轮四项再会话四项');
  assert.match(injectSource, /tile\.setAttribute\('data-usage-tile', key\)/, '瓦片带统一 data 属性');
  assert.match(injectSource, /formatUsageCredit\(metrics\.cumulativeCredit, metrics\.cumulativeCreditKnown\)/, '积分按已知/未知格式化，0 也要显示');
  assert.doesNotMatch(injectSource, /wbs-session-usage-headline/, '标题下不再常驻摘要小字');
  assert.match(injectSource, /\.wbs-session-usage-stats\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/, '两列瓦片网格');
  assert.match(injectSource, /\.wbs-usage-tile\{[^']*flex-direction:column/, '瓦片标签在上数值在下');
  assert.doesNotMatch(injectSource, /wbs-session-usage-main/, '折叠小窗样式已删除');
});

test('指标搬到每条回答末尾：每轮四项，最后一轮才带会话总计与模型表', () => {
  assert.match(injectSource, /function buildUsageMessageCard\(turn, state, metrics, last, accent\)/, '每条回答生成本轮用量卡');
  assert.match(injectSource, /function syncMessageUsageCards\(state\)/, '虚拟列表重建后自动补卡');
  assert.match(injectSource, /if \(last\) \{[\s\S]{0,320}会话指标/, '只有最后一轮附带会话指标');
  assert.match(injectSource, /'本轮指标'/, '卡片标题是「本轮指标」而不是「本轮用量」');
  assert.doesNotMatch(injectSource, /'本轮用量'|'会话总计'/, '旧的「用量 / 总计」叫法全部换掉');
  assert.match(injectSource, /var liveTurn = state\.liveTurn \|\| null;/, '流式中的这一轮也出卡');
  assert.match(injectSource, /var liveGroup = byBase\[baseIdOf\(liveTurn\.lastAssistantId\)\][\s\S]{0,220}liveGroup\[liveGroup\.length - 1\]/,
    '流式消息按同一请求回答链的最后一条节点对齐');
  assert.match(injectSource, /if \(!liveAgent\) \{[\s\S]{0,260}agents\.length \? agents\[agents\.length - 1\] : null/, '流式消息还没 id 时挂到最后一条回答，本会话也能出卡');
  assert.match(injectSource, /if \(models\.length\) session\.appendChild\(usageMessageModelTable\(models\)\)/, '模型表只挂在最后一轮');
  assert.match(injectSource, /syncMessageUsageCards\(conversationUsage\.state\)/, '消息卡随每拍同步');
  assert.match(injectSource, /\.wbs-message-usage\{[^']*max-width:640px/, '消息卡宽度受控，不铺满正文');
  const syncBranch = injectSource.slice(injectSource.indexOf('function syncMessageUsageCards'), injectSource.indexOf('function buildUsageSlider'));
  assert.match(syncBranch, /agent\.querySelector\('\.cr-agent__body'\)/, '卡片插进回答正文容器');
  assert.match(syncBranch, /footerBlock[\s\S]{0,200}insertBefore\(card, footerBlock\)/, '卡片排在宿主操作栏之前');
  assert.match(syncBranch, /if \(!agents\.length\) \{\s*agents = Array\.prototype\.slice\.call\(document\.querySelectorAll\('\.cr-agent,\.cb-assistant-message'\)\);\s*\}/, '没有 data-message-id 时退回全部回答节点');
});

test('调宽后仍可拖动且松手不回跳', () => {
  const resize = injectSource.slice(injectSource.indexOf('function wireUsagePopoverResize'),
    injectSource.indexOf('var USAGE_MODULE_ORDER_KEY'));
  assert.match(resize, /handle\.setPointerCapture/, '调宽时捕获指针，指针移出窗口也能收到结束事件');
  assert.match(resize, /pointercancel/, '指针取消也要复位 interacting');
  assert.match(resize, /conversationUsage\.dragLeft = Math\.round\(live\.left\)/, '松手把最终 left 写回拖拽坐标');
  assert.match(resize, /positionUsagePopover\(\);/, '松手用最终坐标重新定位');
  const drag = injectSource.slice(injectSource.indexOf('function wireUsagePopoverDrag'),
    injectSource.indexOf('function wireUsagePopoverResize'));
  assert.match(drag, /handle\.setPointerCapture/, '拖动同样捕获指针');
  assert.match(drag, /pointercancel/, '拖动取消要复位状态');
  assert.match(drag, /lostpointercapture/, '指针捕获丢失也要收尾，避免旧监听叠加拉拽');
  assert.match(drag, /conversationUsage\.dragCleanup = cleanup/, '拖拽会话要登记，下一次按下前先清理残留');
  assert.match(drag, /classList\.add\('is-dragging'\)[\s\S]{0,260}getComputedStyle\(popover\)/, '起点优先用布局坐标，动画或主题 transform 不会带偏');
  assert.match(drag, /parseFloat\(computed\.left\)/, '拖动起点读 computed left');
  assert.match(injectSource, /@keyframes wbs-usage-pop-in\{from\{opacity:0\}to\{opacity:1\}\}/, '入场动画只淡入，不做位移缩放');
  assert.match(drag, /popover\.style\.width = Math\.round\(startWidth\) \+ 'px'/, '起步锁住宽度，第一下移动不会换算跳格');
  assert.match(drag, /clampUsagePopover\(startLeft \+ \(ev\.clientX - startX\)/, '移动只用起点加位移计算位置');
  assert.match(drag, /classList\.add\('no-pop-anim'\)/, '松手后禁掉入场动画重播，避免位置跳一下');
  assert.match(injectSource, /function collapseUsageDetailIfIdle\(\)[\s\S]{0,320}if \(conversationUsage\.interacting\) \{/, '拖动期间不能被悬浮收起逻辑打断');
  // 中断的调宽不能把小窗的拖动永久锁死：只有真的还在调宽才让位，残留状态就地清掉。
  assert.match(drag, /if \(conversationUsage\.interactionKind === 'resize'\) \{\s*if \(conversationUsage\.resizeCleanup\) return;/,
    '残留的 resize 状态要清掉继续拖动，不能直接 return');
  assert.match(resize, /if \(conversationUsage\.interactionKind === 'drag'\) \{\s*if \(conversationUsage\.dragCleanup\) return;/,
    '残留的 drag 状态同样不能永久挡住调宽');
  // 拖动小窗时样式面板跟手重排，不能一拖就消失：面板定位保证不与小窗相交，
  // 跟手重排不会抢走标题栏的按下。
  assert.match(drag, /var syncStylePanel = function \(force\)/, '拖动时样式面板跟手重排');
  assert.match(drag, /syncStylePanel\(true\);/, '按下标题栏先按当前位置摆好面板');
  assert.match(drag, /syncStylePanel\(false\);/, '拖动过程中跟着小窗走');
  assert.doesNotMatch(drag, /hideUsageSliderConfig\(\);/, '拖动不再收起样式面板');
  assert.match(injectSource, /var stylePanel = conversationUsage\.sliderConfig;[\s\S]{0,200}stylePanel\.matches\(':hover'\)/,
    '指针停在样式面板上时不自动收起小窗');
  // 拖动/调宽期间关掉背景模糊：换过主题后每帧重算毛玻璃，Windows 上会拖不动。
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-dragging,[^']*backdrop-filter:none/,
    '拖动与调宽期间禁用 backdrop-filter，窗口跟手');
  // 小窗与两个 body 级浮层都要声明 no-drag，避免落在宿主窗口拖动区上被系统接管。
  assert.match(injectSource, /\.wbs-session-usage-popover\{position:fixed;-webkit-app-region:no-drag/,
    '小窗自身 no-drag');
  assert.match(injectSource, /\.wbs-usage-slider-config\{position:fixed;-webkit-app-region:no-drag/,
    '样式面板 no-drag');
});

test('daddy 小窗提供模型选择，旧的指标与模型表不再渲染', () => {
  assert.match(injectSource, /wbs-session-usage-model-trigger/, '小窗里有自绘模型选择控件');
  // 模型列表按使用次数排序，删除只做本地隐藏，可在「已删除」里恢复。
  assert.match(injectSource, /var USAGE_MODEL_STATE_KEY = 'wbs-usage-model-state-v1'/, '模型列表状态本地持久化');
  assert.match(injectSource, /data-usage-model-del/, '模型下拉有删除按钮');
  assert.match(injectSource, /data-usage-model-add/, '模型下拉有恢复按钮');
  assert.match(injectSource, /saved\.counts\[idText\]/, '按使用次数排序');
  assert.match(injectSource, /wbs-usage-model-pick-rate/, '下拉行保留积分倍率');
  assert.match(injectSource, /\.wbs-usage-model-menu\{position:fixed/, '下拉菜单挂在 body，跟主题变量走');
  assert.match(injectSource, /modelOptions: options\.map\(function \(item\)/, '选项来自宿主 model provider');
  assert.match(injectSource, /onModelChange: changeModelById/, '切换模型走宿主 onChange');
  assert.doesNotMatch(injectSource, /var stats = el\('div', 'wbs-session-usage-stats'\)/, '小窗不再创建指标瓦片');
  assert.doesNotMatch(injectSource, /popover\.appendChild\(detailHead\)/, '小窗不再创建模型明细表');
  assert.match(injectSource, /var modulePairs = \[\['context', hero\], \['model', modelSection\], \['quota', quotaSection\], \['controls', controls\]\]/, '设置模式只排列剩余模块');
  assert.doesNotMatch(injectSource, /\['live', liveLine\]/, '进行中不再是可排序模块，它属于机器人图标');
});

test('会话指标开关、消息卡浅色适配与样式面板收起', () => {
  assert.match(injectSource, /id="wbs-message-usage-enabled"/, '主题设置里有会话指标开关');
  assert.match(injectSource, /localStorage\.setItem\(MESSAGE_USAGE_ENABLED_KEY/, '会话指标开关落盘');
  assert.match(injectSource, /if \(!messageUsageEnabled\) \{\s*removeUsageMessageCards\(\);/, '关掉后移除已有卡片');
  assert.match(injectSource, /html\.cb-dark \.wbs-message-usage,html\[data-theme="dark"\] \.wbs-message-usage/, '消息卡跟随宿主深色');
  assert.match(injectSource, /\.wbs-message-usage-stat\{display:inline-flex/, '指标改成单行紧凑排版');
  assert.doesNotMatch(injectSource, /\.wbs-message-usage-tile\{/, '不再使用大瓦片');
  assert.doesNotMatch(injectSource, /\.wbs-message-usage-grid\{/, '不再使用四列网格');
  assert.match(injectSource, /wbs-usage-slider-config-title">' \+ usageIcon\('sparkles'\) \+ '主题样式<\/span>/, '样式面板标题固定为主题样式并使用内联图标');
  assert.doesNotMatch(injectSource, /kind === 'context' \? '上下文窗口' : '思考强度'/, '面板标题不再随滑条变化');
  assert.match(injectSource, /if \(sliderConfig\.hidden\) return;[\s\S]{0,140}sliderConfig\.contains\(event\.target\)[\s\S]{0,420}hideUsageSliderConfig\(\);/, '点面板外或小窗里其它位置就收起');
  assert.match(injectSource, /closeUsageModelMenu\(\);[\s\S]{0,120}hideUsageSliderConfig\(\);/, '小窗收起时模型菜单与样式面板一起消失');
  assert.match(injectSource, /if \(!conversationUsage\.pinned\) scheduleHideUsageDetail\(\);/, '拖到窗口外松手也会补一次收起检查');
});

test('只新增机器人图标，不改动官方按钮', () => {
  assert.doesNotMatch(injectSource, /wbs-usage-capsule/, '输入框胶囊已移除');
  assert.doesNotMatch(injectSource, /wbs-usage-chip/, '胶囊内小块已移除');
  assert.doesNotMatch(injectSource, /capsule: \{ store/, '胶囊偏好已移除');
  assert.match(injectSource, /insertBefore\(unit, slot\)/, '只插入自建入口（图标+计时整体），排在上下文左边');
  assert.doesNotMatch(injectSource, /\.cr-model-selector__trigger[^']{0,120}(opacity|display)\s*:\s*(0|none)/, '不得隐藏官方模型按钮');
  assert.doesNotMatch(injectSource, /wb-capsule-enhanced[^']{0,80}width\s*:\s*1px/, '不得复刻压扁 trigger 的写法');
});

test('阈值与上下文分母口径集中且不猜 300K', () => {
  const api = usageApi();
  assert.equal(api.CONVERSATION_USAGE_THRESHOLDS.contextWarnPct, undefined, '中间那档黄色已移除');
  assert.equal(api.CONVERSATION_USAGE_THRESHOLDS.contextCriticalPct, 90);
  assert.equal(api.CONVERSATION_USAGE_THRESHOLDS.cacheWarnSeconds, 180);
  assert.equal(api.CONVERSATION_USAGE_THRESHOLDS.cacheColdSeconds, 240);
  const body = injectSource.slice(injectSource.indexOf('function resolveContextLimit'), injectSource.indexOf('function usageRequestKey'));
  assert.match(body, /conversationUsage\.limitCache = \{ id: id, value: value, at: Date\.now\(\) \}/);
  assert.doesNotMatch(body, /\|\|\s*300000/, '取不到分母时必须返回 0 并隐藏百分比');
});

test('上下文百分比只有到 90% 才标红，75–89% 保持正常色', () => {
  const critical = usageApi().CONVERSATION_USAGE_THRESHOLDS.contextCriticalPct;
  const start = injectSource.indexOf('function usagePercentLevel');
  const end = injectSource.indexOf('function usageSpeedLevel');
  assert.ok(start > 0 && end > start, '百分比档位函数必须保持独立');
  const usagePercentLevel = new Function('CONVERSATION_USAGE_THRESHOLDS',
    injectSource.slice(start, end) + '\nreturn usagePercentLevel;')({ contextCriticalPct: critical });
  assert.equal(usagePercentLevel(0), 'is-ok');
  assert.equal(usagePercentLevel(74.9), 'is-ok', '黄色档之前的正常色');
  assert.equal(usagePercentLevel(75), 'is-ok', '75% 不再转黄');
  assert.equal(usagePercentLevel(89.9), 'is-ok', '临界之前仍是正常色');
  assert.equal(usagePercentLevel(90), 'is-crit', '90% 起才标红');
  assert.equal(usagePercentLevel(100), 'is-crit');
  assert.equal(usagePercentLevel(null), '', '取不到百分比时不加任何档位');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-hero\.is-warn/, '液罐与百分比不再有黄色档');
  assert.match(injectSource,
    /\.wbs-session-usage-popover \.wbs-session-usage-hero\.is-crit \.wbs-session-usage-hero-pct-roll\{color:var\(--wbs-usage-liquid-ink-crit\)\}/,
    '红档选择器要压过 Gemini 实心紫，否则 ≥90% 还是紫的');
});

test('主题样式与消息指标使用统一层级、间距和数字排版', () => {
  assert.match(injectSource, /wbs-session-usage-hero-label/, '上下文主数字上方有明确标签');
  assert.match(injectSource, /\.wbs-session-usage-model\{[^']*border:1px solid var\(--wbs-usage-border-subtle\)/, '模型区与上下文使用同层级卡片');
  assert.match(injectSource, /\.wbs-message-usage-stat\{[^']*flex-direction:column/, '消息指标标签在上、数值在下');
  assert.match(injectSource, /\.wbs-message-usage-stat-label\{[^']*font-size:11px/, '消息指标标签收紧为 11px');
  assert.match(injectSource, /\.wbs-message-usage-stat-value\{[^']*font-size:13px[^']*font-variant-numeric:tabular-nums/, '数值使用 13px 与等宽数字');
  assert.match(injectSource, /\.wbs-message-usage-session\{[^']*display:grid/, '会话总计形成独立信息区');
  assert.match(injectSource, /--wbs-message-muted:#a8adb7/, '深色主题提高次级文字对比度');
  assert.match(injectSource, /\.wbs-session-usage-popover\{[^']*font-size:12px;line-height:1.45/, '浮层正文有统一字号与行高');
});

test('小窗视觉令牌统一且关键文字不低于 12px', () => {
  assert.match(injectSource, /--wbs-usage-radius-panel:16px/, '浮层圆角使用令牌');
  assert.match(injectSource, /--wbs-usage-duration-exit:140ms/, '退出时长使用令牌');
  assert.match(injectSource, /--wbs-usage-progress-height:4px/, '指标进度高度使用令牌');
  assert.match(injectSource, /--wbs-usage-hero-progress-height:5px/, '主进度高度使用令牌');
  assert.match(injectSource, /\.wbs-usage-tile-label\{[^']*font-size:11px/, '瓦片标签 11px');
  assert.match(injectSource, /\.wbs-usage-tile-value\{[^']*font-size:13px/, '瓦片数值 13px');
  assert.match(injectSource, /\.wbs-session-usage-detail-row\{[^']*font-size:12px/, '明细文字不低于 12px');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-(?:slider-tick|detail-row|hero-limit)\{[^']*font-size:10px/, '小窗关键文字不再使用 10px');
  assert.match(injectSource, /\.wbs-session-usage-controls\{[^']*border:1px solid color-mix\(in srgb,var\(--wbs-usage-accent/, '控制区改成跟随主题的独立卡片');
  assert.match(injectSource, /--wbs-usage-theme-rail/, '每套样式带主题渐变梁');
  assert.doesNotMatch(injectSource, /wbs-usage-gauge/, '环形仪表已删除');
});

test('胶囊统一为 24px 轨道与 24px 手柄，不再有横向亮带', () => {
  const daddyUiCss = read('scripts/daddy-ui.css');
  assert.match(injectSource, /var USAGE_SLIDER_KNOB = 24;/, 'JavaScript 位移公式使用 24px 手柄');
  assert.match(injectSource, /calc\(' \+ \(USAGE_SLIDER_KNOB \/ 2\) \+ 'px \+ \(100% - ' \+ USAGE_SLIDER_KNOB/, '填充与手柄共用一段位移');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-track,\s*\.wbs-usage-slider-config-item\.wbs-usage-slider-config-item \.wbs-session-usage-slider-track\s*\{[\s\S]*?height:\s*24px/, '正式胶囊与预览共用 24px 轨道');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-knob,\s*\.wbs-usage-slider-config-item\.wbs-usage-slider-config-item \.wbs-session-usage-slider-knob\s*\{[\s\S]*?width:\s*24px;\s*height:\s*24px/, '正式胶囊与预览共用 24px 手柄');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-knob,[\s\S]*?border-radius:\s*50%;[\s\S]*?background:\s*#fff;/, '手柄统一为白色圆形');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-drift/, '填充渐变不再常驻漂移（每帧重绘整条轨道）');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-star-twinkle/, '星点不再逐颗无限闪烁');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-sheen/, '不再叠一层白光扫过');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-spark\s*\{[\s\S]{0,300}box-shadow/, '满档粒子保留发光');
  assert.match(daddyUiCss, /\.wbs-session-usage-slider-tick\s*\{[\s\S]{0,220}background:\s*rgba\(255, 255, 255/, '未到达档位仍有刻度点');
  assert.match(daddyUiCss, /var\(--wbs-slider-star/, '星尘与粒子统一走主题星色');
  assert.match(injectSource, /syncUsageSliderTicks\(host, count, index, locked\)/, '刻度状态仍由原逻辑维护，避免破坏交互契约');
  assert.match(injectSource, /ctxSlider\.track\.classList\.add\('is-dragging'\)/, '拖动中标记轨道');
  assert.match(injectSource, /listen\(ctxSlider\.input, 'change', queueCtxCommit\)/, '松手才提交');
  assert.match(injectSource, /sliderDraft: \{ context: null, thinking: null \}/, '滑条有本地草稿');
  assert.match(injectSource, /usageSliderDraftActive\('context', draft\)/, '拖动或刚提交时优先本地值');
  assert.match(injectSource, /usageSliderDraftActive\('thinking', draft\)/, '思考强度同样优先本地值');
  assert.match(injectSource, /var verifyCtxDraft = function/, '宿主回包后校验并解除占位');
  assert.match(injectSource, /var verifyThinkDraft = function/, '思考强度回包后校验');
  assert.match(injectSource, /confirmedAt/, '连续两次确认宿主已应用才释放');
  assert.match(injectSource, /if \(!lengths\.length\) \{/, '宿主重配空档时不释放草稿');
  assert.doesNotMatch(injectSource, /wbs-session-usage-slider-rail\b/, '旧 6px 轨道已删除');
  assert.doesNotMatch(injectSource, /appendUsageVortex\(|appendUsageRailStream\(/, '黑洞与流线层必须全部删除');
});

test('设置模式不依赖完成按钮，齿轮、Esc 与外部点击均退出且不关窗', () => {
  assert.doesNotMatch(injectSource, /wbs-usage-config-done/, '完成按钮必须彻底移除');
  // 从「样式面板生命周期」切起：收起面板统一走 hideUsageSliderConfig，
  // 计时器与判定函数必须和被测代码一起进沙箱，否则退出设置会抛 ReferenceError。
  const start = injectSource.indexOf('var STYLE_PANEL_IDLE_MS');
  const end = injectSource.indexOf('function usageLiveHidden(');
  assert.ok(start > 0 && end > start);
  const docListeners = [];
  const node = (contains = () => false) => ({
    hidden: true,
    attributes: {},
    classList: { toggle() {} },
    setAttribute(key, value) { this.attributes[key] = value; },
    getAttribute(key) { return this.attributes[key] || null; },
    removeAttribute(key) { delete this.attributes[key]; },
    addEventListener() {},
    contains,
    querySelector() { return null; },
  });
  const popover = node();
  const configButton = node();
  const configBar = node();
  const sliderConfig = node();
  const controls = node();
  const state = { configuring: false, pinned: true, sliderConfig: null };
  // 隐藏/取消隐藏要真正改落点，沙箱里用一个可写的小表代替 localStorage。
  const placement = { contextSlider: 'pop', thinkingSlider: 'pop' };
  const styleTarget = {};
  let savedStyle = null;
  let emptyChecks = 0;
  const document = {
    addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture }); },
    removeEventListener() {},
  };
  const sandbox = {
    console,
    window: { addEventListener() {}, removeEventListener() {} },
    document,
    conversationUsage: state,
    listen(target, type, fn, capture) {
      target.listeners = target.listeners || {};
      target.listeners[type] = fn;
      target.addEventListener(type, fn, capture);
    },
    closeUsageModelMenu() {},
    hideUsageContextGrid() {},
    hideUsageQuotaTip() {},
    // 打开样式面板时要挑一条滑条当默认作用对象，隐藏/恢复也要能改得动。
    wbsUsagePlacement(key) { return placement[key] || 'pop'; },
    applyUsageLayout() {},
    updateUsageLiveText() {},
    setWbsUsagePlacement(key, value) { placement[key] = value; },
    setWbsUsagePref(key, value) { if (key === 'sliderStyle') savedStyle = value; },
    applyUsageSliderStyle() {},
    syncUsageSliderConfig() {},
    renderUsageModelMenu() {},
    // 样式面板生命周期依赖的纯工具与计时器：沙箱里不跑真定时器。
    usageNumber(value) { const n = Number(value); return Number.isFinite(n) ? n : 0; },
    setTimeout() { return 1; },
    clearTimeout() {},
    renderUsageSliderConfig() {},
    positionUsageSliderConfig() {},
    setUsageDetailOpen() {},
    // 退出设置时的空态收窗走另一条路径（依赖浮层的显示内容状态），
    // 这里只验证「退出设置会问一声要不要收」，具体的收与不收由它自己判断。
    closeUsageIfEmpty() { emptyChecks++; },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'usage-config.extracted.js' });
  sliderConfig.contains = (target) => target === styleTarget;
  state.sliderConfig = sliderConfig;
  sandbox.wireUsageConfigMode(popover, configButton, configBar, sliderConfig, controls);
  const click = () => ({ preventDefault() {}, stopPropagation() {} });
  configButton.listeners.click(click());
  assert.equal(state.configuring, true, '齿轮进入设置');
  assert.equal(configBar.hidden, false);
  // 设置按钮本身就是「主题样式」入口：点一下就该看到面板，不用再点滑条。
  assert.equal(sliderConfig.hidden, false, '点设置直接显示主题样式');
  assert.equal(sliderConfig.attributes['data-kind'], 'context', '默认对当前可见的上下文滑条生效');
  configButton.listeners.click(click());
  assert.equal(state.configuring, false, '再次点齿轮退出设置');
  assert.equal(sliderConfig.hidden, true, '退出设置把样式面板一并收起');
  assert.equal(configButton.attributes['aria-label'], '设置');
  configButton.listeners.click(click());
  const escape = { key: 'Escape', preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  docListeners.find((item) => item.type === 'keydown' && item.capture).fn(escape);
  assert.equal(state.configuring, false, 'Esc 退出设置');
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true, '设置模式下 Esc 不继续冒泡关窗');
  configButton.listeners.click(click());
  docListeners.find((item) => item.type === 'pointerdown' && item.capture).fn({ target: {} });
  assert.equal(state.configuring, false, '点外部退出设置');
  assert.equal(state.pinned, true, '退出设置不改变固定状态');
  assert.equal(popover.hidden, true, '退出设置不关闭小窗');
  assert.ok(emptyChecks >= 1, '退出设置会走一次空态检查');

  configButton.listeners.click(click());
  sliderConfig.hidden = false;
  docListeners.find((item) => item.type === 'pointerdown' && item.capture).fn({ target: styleTarget });
  assert.equal(state.configuring, true, '点击 body 级样式面板不能退出设置');
  assert.equal(sliderConfig.hidden, false, '点击样式面板不能把它自己收起');
  const styleButton = {
    attributes: { 'data-usage-slider-style-opt': 'claude' },
    closest(selector) { return selector === '[data-usage-slider-style-opt]' ? this : null; },
    getAttribute(name) { return this.attributes[name]; },
  };
  sliderConfig.listeners.click({ target: styleButton });
  assert.equal(savedStyle, 'claude', '样式选择正常落盘');
  assert.equal(state.configuring, true, '选完样式仍停留在设置模式');
  // 切换样式只换样式：面板必须继续挂着，用户还能接着比下一套。
  assert.equal(sliderConfig.hidden, false, '切换样式不收起面板');
  assert.equal(placement.contextSlider, 'pop', '选样式同时把该滑条放回小窗');

  // 隐藏态下直接选样式：同样必须恢复显示。
  placement.contextSlider = 'off';
  sliderConfig.listeners.click({ target: styleButton });
  assert.equal(placement.contextSlider, 'pop', '选样式即取消隐藏');

  // 关闭按钮必须连设置模式一起退出：面板只在设置模式下才会打开，只收面板会把小窗
  // 留在「拖动排序」里（滑条锁死、模块虚线框），用户看到的就是「点了关闭却没关掉」。
  assert.equal(state.configuring, true, '仍在设置模式');
  const closeButton = { closest(selector) { return selector === '[data-usage-slider-config-close]' ? this : null; } };
  sliderConfig.listeners.click({ target: closeButton });
  assert.equal(sliderConfig.hidden, true, '点关闭按钮收起面板');
  assert.equal(state.configuring, false, '点关闭按钮同时退出设置模式');
  assert.equal(configBar.hidden, true, '「拖动排序」提示条一并收起');
  assert.equal(configButton.attributes['aria-label'], '设置', '齿轮回到未激活文案');
  assert.equal(state.pinned, true, '关闭按钮不改变固定状态');
  assert.equal(popover.hidden, true, '关闭按钮不关闭小窗');
});

test('机器人入口只依赖输入工具条，空会话与固定状态都保持可见', () => {
  const start = injectSource.indexOf('function buildUsageLauncher(');
  const end = injectSource.indexOf('// 浮层宽度可拖左边缘调整');
  assert.ok(start > 0 && end > start);
  const toolbar = {
    children: [],
    contains(child) { return this.children.includes(child); },
    querySelector() { return null; },
    insertBefore(child) { child.parentNode = this; this.children.unshift(child); this.firstChild = child; },
    firstChild: null,
  };
  const state = { openMode: 'hover', pinned: true, restoringUsageFocus: false };
  const sandbox = {
    console,
    conversationUsage: state,
    document: { querySelectorAll() { return []; }, querySelector() { return null; } },
    USAGE_ROBOT_SVG: '<svg></svg>',
    usageIcon() { return ''; },
    updateUsageLiveText() {},
    el(className) {
      return {
        className, hidden: false, parentNode: null, attributes: {}, children: [],
        classList: { toggle() {} },
        setAttribute(key, value) { this.attributes[key] = value; },
        getAttribute(key) { return this.attributes[key]; },
        appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
        insertBefore(child) { this.children.unshift(child); child.parentNode = this; this.firstChild = child; return child; },
        querySelector() { return null; },
        firstChild: null,
        addEventListener() {},
      };
    },
    listen() {},
    setUsageDetailOpen() {},
    pinUsageDetail() {},
    closeUsageDetail() {},
    scheduleHideUsageDetail() {},
    applyUsagePinState() {},
    usageToolbarHost() { return toolbar; },
    usageContextSlot() { return null; },
    // 入口挂载时会顺手同步主题色；这个测试只校验挂载与显隐，给一个空实现即可。
    applyUsageSliderStyle() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'usage-launcher.extracted.js' });
  assert.equal(sandbox.ensureUsageLauncher(), true, '没有选中会话也能挂载入口');
  assert.equal(state.launcher.hidden, false, '入口不依赖会话数据');
  assert.equal(state.launcherUnit.parentNode, toolbar, '图标+计时整体留在输入工具条内');
  assert.equal(state.launcher.parentNode, state.launcherUnit, '图标与计时同属一个容器');
  state.pinned = false;
  sandbox.applyUsagePinState(true);
  assert.equal(state.launcher.hidden, false, '固定时入口仍可见');
  const ready = injectSource.match(/var ready = conversationUsageEnabled && ensureUsageLauncher\(\);/);
  assert.ok(ready, '显隐只认功能开关与输入工具条，不拿输入区或会话作前提');
  assert.match(injectSource, /var windowReady = false;\s*if \(conversationUsageEnabled\) windowReady = ensureUsageLauncher\(\);/,
    '同步入口不依赖选中会话，且小窗关闭不阻断消息卡链路');
  assert.match(injectSource, /\.wbs-usage-launcher\{[^']*visibility:visible;opacity:1/, '固定与悬浮状态都不能隐藏图标');
});

test('入口支持键盘、退出动画与焦点返回', () => {
  assert.match(injectSource, /launcher\.setAttribute\('aria-expanded', 'false'\)/, '入口声明展开状态');
  assert.match(injectSource, /launcher\.setAttribute\('aria-controls', 'wbs-session-usage-popover'\)/, '入口声明控制的浮层');
  assert.match(injectSource, /unit\.setAttribute\('role', 'button'\)/, '整块容器本身就是按钮');
  assert.match(injectSource, /unit\.setAttribute\('tabindex', '0'\)/, '整块可以键盘聚焦');
  assert.match(injectSource, /listen\(unit, 'click', function \(event\) \{/, '点击可切换固定');
  assert.match(injectSource, /listen\(unit, 'keydown', function \(event\) \{/, '整块支持 Enter / 空格 / Esc');
  assert.match(injectSource, /listen\(launcher, 'focus', function \(\) \{/, '键盘聚焦也能展开');
  assert.match(injectSource, /detail\.classList\.add\('is-closing'\)/, '关闭时播放退出动画');
  assert.match(injectSource, /prefers-reduced-motion: reduce/, '减少动态效果时直接关闭');
  assert.match(injectSource, /detail\.setAttribute\('aria-hidden', 'true'\)/, '关闭时从无障碍树隐藏');
  assert.match(injectSource, /conversationUsage\.restoringUsageFocus = true/, '焦点返回使用一次性标记');
  assert.match(injectSource, /if \(conversationUsage\.restoringUsageFocus\) return/, '焦点返回不能重新打开浮层');
  assert.match(injectSource, /conversationUsage\.launcherUnit\.setAttribute\('aria-expanded', 'true'\)/, '整块的展开状态随浮层同步');
});

test('上下文进度具备可访问语义和未知状态', () => {
  assert.match(injectSource, /launcher\.setAttribute\('aria-label', 'daddy小窗'\)/, '入口有可读名称');
  assert.match(injectSource, /metrics\.contextPct === null\s*\n?\s*\?\s*formatUsageTokens\(metrics\.usedTokens\)/, '没有分母时大数字改显示已用 token');
  assert.match(injectSource, /bar\.setAttribute\('role', 'progressbar'\)/, '主进度条具备角色');
  assert.match(injectSource, /bar\.removeAttribute\('aria-valuenow'\)/, '未知进度不暴露虚假数值');
  assert.match(injectSource, /is-unknown' : ''/, '上下文未知状态有独立视觉类');
  assert.match(injectSource, /repeating-linear-gradient/, '未知状态使用静态斜纹而不是假进度');
});

test('浮层宽度收敛到紧凑范围', () => {
  assert.match(injectSource, /if \(!saved\) return Math\.min\(USAGE_POPOVER_DEFAULT_WIDTH, max\)/, '默认浮层宽度收紧为 300px');
  assert.match(injectSource, /Math\.max\(USAGE_POPOVER_MIN_WIDTH, Math\.min\(USAGE_POPOVER_MAX_WIDTH, window\.innerWidth - 24\)\)/, '宽度上限同时受视口约束');
  assert.match(injectSource, /USAGE_POPOVER_MIN_WIDTH = 140/, '最小宽度 140px：小窗必须能缩到很小');
  assert.match(injectSource, /USAGE_POPOVER_DEFAULT_WIDTH = 300/, '默认宽度 300px');
  assert.match(injectSource, /if \(conversationUsage\.liveWidth\) return conversationUsage\.liveWidth;/, '调宽时用实时宽度避免回跳');
});

test('README 写明不建议与 wb-capsule 同装', () => {
  assert.match(readme, /wb-capsule/, 'README 必须提到 wb-capsule');
  assert.match(readme, /不建议[^。\n]*wb-capsule[^。\n]*同装|不建议与 wb-capsule/, 'README 必须明确不建议同装');
  assert.match(readme, /agy-capsule/, 'README 必须注明 agy-capsule 面向 Antigravity');
  assert.doesNotMatch(readme, /输入框胶囊/, 'README 不能继续描述已移除的胶囊');
});

test('缓存字段在 extra 与 usageMetadata 里同样能读到', () => {
  const api = usageApi();
  assert.equal(api.conversationUsageCacheRead({}, { extra: { usage: { cache_read_input_tokens: 512 } } }), 512, 'extra.usage');
  assert.equal(api.conversationUsageCacheRead({}, { usageMetadata: { cached_tokens: 256 } }), 256, 'usageMetadata');
  assert.equal(api.conversationUsageCacheRead({}, { rawUsage: { promptCacheHitTokens: 128 } }), 128, 'rawUsage');
  assert.equal(api.conversationUsageCacheWrite({}, { extra: { usage: { cache_creation_input_tokens: 64 } } }), 64, '写入字段同样探测');
  assert.equal(api.conversationUsageReportsCache({}, { extra: { usage: { promptCacheHitTokens: 0 } } }), true, '显式 0 也算有缓存口径');
});

test('旧版隐藏状态、积分签名与历史测速边界', () => {
  // 旧布尔显式存过 '0' 必须继续隐藏，不能被 fallback 重新打开。
  assert.match(injectSource, /if \(legacy === '0'\) return 'off'/, '旧版显式隐藏要迁移为 off');
  assert.match(injectSource, /if \(legacy !== null && legacy !== undefined\) return 'pop'/, '只有存过 true 才迁移为 pop');
  // 积分/思考/完成时间晚一拍写入同一条消息时也要触发重渲。
  assert.match(injectSource, /\(usage\.credit != null \? usage\.credit : ''\)/, '积分要进渲染签名');
  assert.match(injectSource, /conversationUsageThinkingTokens\(usage\)/, '思考量要进渲染签名');
  assert.match(injectSource, /conversationUsageTimeStart\(last\)/, '开始时间要进渲染签名');
  // 重开历史会话用上一条回答的完成时间补本轮起点。
  assert.match(injectSource, /if \(!fieldStart && fieldDone && previousDone && fieldDone > previousDone\)/, '历史会话按相邻消息补测速起点');
  // 工具条重建不能改钉住状态；关闭时才落盘。
  assert.doesNotMatch(injectSource, /conversationUsage\.pinned = false;\s*\n\s*stopUsageTicker/, '工具条消失不能取消钉住');
  assert.match(injectSource, /localStorage\.setItem\('wbs-usage-pinned', '0'\)/, '关闭浮层要同步落盘');
  // 热力图重建只能绑一次监听，tooltip 每次重新查询。
  assert.match(injectSource, /container\.__wbsHeatmapBound = true/, '热力图监听要防重复绑定');
  assert.match(injectSource, /function tooltipNode\(\) \{ return container\.querySelector\('\.wbs-heatmap-tooltip'\); \}/, 'tooltip 不能闭包旧节点');
  // 设置面板的指标显隐列表必须真实渲染，而不是只查选择器。
  assert.match(injectSource, /<div class="wbs-usage-transfer" data-usage-transfer-root="1"><\/div>/, '主题 Tab 必须渲染显示/隐藏双框容器');
  // 空闲时不再每秒全量重绘。
  assert.match(injectSource, /maybeRenderUsage\(conversationUsage\.messages\);/, '每秒按签名比对一次，空闲时不重建');
  assert.match(injectSource, /var liveTick = liveActive/, '流式期间把秒数打进签名，耗时与速度每秒真的在走');
  // 清理已删除在账号未知时必须显式确认全部账号。
  assert.match(injectSource, /allAccounts: allAccounts/, '清理请求要带显式全部账号标记');
  assert.match(injectSource, /本次会清理本机全部账号的已删除会话/, '账号未知时确认文案必须写明范围');
  // 极端视口不能让浮层越底；官方读数 0 不能覆盖已知回退值；顺序读取要清洗脏数据。
  assert.match(injectSource, /Math\.max\(0, Math\.floor\(window\.innerHeight - dragged\.top - 8\)\)/, '拖动时按剩余高度收缩');
  assert.match(injectSource, /Math\.max\(0, Math\.floor\(window\.innerHeight - startTop - 8\)\)/, '调宽时按剩余高度收缩');
  assert.match(injectSource, /if \(officialUsed > 0 \|\| !used\) used = officialUsed/, '官方 used 为 0 时保留回退值');
  assert.match(injectSource, /if \(typeof item !== 'string' \|\| !allowed\[item\] \|\| seen\[item\]\) continue/, '顺序读取要白名单加去重');
});

test('工具与子智能体调用可聚合', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1 },
    { id: 'a1', messageType: 'assistant', complete: true, usage: { inputTokens: 10, outputTokens: 5 }, content: [
      { type: 'tool-call', tool: { name: 'mcp__github__search' } },
      { type: 'tool-call', tool: { name: 'mcp__github__search' } },
      { type: 'tool-call', tool: { name: 'Task' } },
      { type: 'tool-call', tool: { name: 'Read' } },
    ] },
  ]);
  assert.equal(state.toolSummary.calls, 4);
  assert.equal(state.toolSummary.subagents, 1, 'Task 计为一个子智能体');
  assert.equal(state.toolSummary.mcp[0].name, 'github');
  assert.equal(state.toolSummary.mcp[0].count, 2);
  assert.equal(state.toolSummary.mcpTools[0].name, 'search');
  assert.equal(state.toolSummary.mcpTools[0].count, 2);
});

test('上下文分母与宿主「上下文用量」同源（maxAllowedSize 优先）', () => {
  assert.match(injectSource, /limit: usageLengthValue\(cu\.maxAllowedSize\) \|\| selectedLength \|\| usageLengthValue\(cu\.contextWindow\)/,
    '官方面板的分母是 maxAllowedSize，小窗必须一致，不能因为滑条拨到 600K 就显示另一套百分比');
  assert.doesNotMatch(injectSource, /limit: selectedLength \|\| usageLengthValue\(cu\.maxAllowedSize\)/,
    '旧的「已选窗口优先」会让小窗和官方面板各算一套');
});

test('钉住与位置持久化，默认不钉住', () => {
  assert.match(injectSource, /pinned: \(function \(\) \{[\s\S]{0,120}wbs-usage-pinned/, '启动时读取钉住状态');
  assert.match(injectSource, /localStorage\.setItem\('wbs-usage-pinned', '1'\)/, '钉住落盘');
  assert.match(injectSource, /localStorage\.setItem\('wbs-usage-pinned', '0'\)/, '取消钉住落盘');
  assert.match(injectSource, /if \(!conversationUsage\.pinned\) \{\n\s*pinUsageDetail\(\);/, '图标在未钉住时点击即钉住');
  assert.match(injectSource, /localStorage\.getItem\(USAGE_POP_POS_KEY\)/, '位置读取');
  assert.match(injectSource, /if \(conversationUsage\.liveWidth\) return conversationUsage\.liveWidth;/, '调宽时用实时宽度');
  // 图钉不能靠旋转表示钉住：绕 14px 盒中心旋转会让重心偏低的图钉偏出按钮中心。
  assert.match(injectSource, /\.wbs-session-usage-pin\[aria-pressed="true"\] svg\{transform:none\}/, '钉住不旋转图钉，避免视觉偏移');
  assert.match(injectSource, /\.wbs-session-usage-pin\[aria-pressed="true"\]\{color:var\(--wbs-usage-accent/, '钉住只换颜色与底色');
  assert.doesNotMatch(injectSource, /launcher\.title/, '入口按钮不再挂原生悬浮提示（悬浮即展开小窗）');
  assert.match(injectSource, /--wbs-usage-accent': accent,[\s\S]{0,200}--wbs-usage-theme-rail': theme\.rail/, '样式要驱动整窗强调色');
  assert.match(injectSource, /\.wbs-session-usage-config\[aria-pressed="true"\]\{background:var\(--wbs-usage-accent-soft/, '齿轮激活跟随主色');
  assert.doesNotMatch(injectSource, /wbs-usage-config-help/, '设置条不再带「Esc / 点击外部退出」这类解释性小字');
  assert.doesNotMatch(injectSource, /wbs-usage-config-grip/, '设置条左边的圆点矩阵也去掉');
  assert.match(injectSource, /\.is-off-slider\{opacity:\.55;filter:grayscale\(\.35\)\}/, '隐藏态保留特效只降低存在感');
  assert.doesNotMatch(injectSource, /\.is-off-slider \.wbs-session-usage-slider-stars/, '隐藏态不再抹掉星尘');
  assert.match(injectSource, /'--wbs-usage-accent', '--wbs-usage-accent-soft'/, '面板同步强调色变量');
});

test('设置模式拖动用幽灵节点，滑条样式带完整预览', () => {
  assert.match(injectSource, /function usageDragGhost\(node, event\)/, '幽灵节点跟手');
  assert.match(injectSource, /className = 'wbs-usage-drag-ghost wbs-usage-module-ghost'/, '整组模块拖动');
  assert.match(injectSource, /\.wbs-usage-drag-ghost\{position:fixed/, '幽灵层固定定位');
  assert.match(injectSource, /\.wbs-usage-tile\.is-drop-target\{outline:2px dashed/, '目标位置明确高亮');
  assert.doesNotMatch(injectSource, /stats\.insertBefore\(tile, before \? nodes\[i\] : nodes\[i\]\.nextSibling\)/, '拖动中不再实时重排');
  assert.match(injectSource, /data-usage-slider-config-close/, '样式面板可关闭');
  assert.match(injectSource, /wbs-usage-slider-item-capsule/, '列表项即完整胶囊预览');
  assert.match(injectSource, /wbs-usage-slider-config-item\.is-gemini \.wbs-usage-slider-item-sheen\{animation/, 'Gemini 丝滑光带动效');
  assert.match(injectSource, /ctx\.classList\.toggle\('is-off-slider', ctxOff\)/, '隐藏的滑条在设置模式保留置灰');
  assert.match(injectSource, /ctx\.hidden = ctxOff && !configuring;/, '退出设置后隐藏继续生效，空档位表也照常显示');
  assert.match(injectSource, /\.is-configuring \.wbs-session-usage-slider-input\{pointer-events:none\}/, '设置模式禁止调整档位');
  assert.match(injectSource, /input\.disabled = locked \|\| !!conversationUsage\.configuring/, '设置模式禁用滑条键盘输入');
  assert.match(injectSource, /function usageDistributePercents\(values, percentage\)/, '分类占比按总占比等比拆分');
  assert.match(injectSource, /heroSide\.appendChild\(el\('div', 'wbs-session-usage-hero-label', '上下文占用'\)\);/, '小窗标题是上下文占用');
  assert.doesNotMatch(injectSource, /wbs-session-usage-legend/, '小窗里原来的上下文明细整块已移除');
  assert.doesNotMatch(injectSource, /legendCollapsed|wbs-usage-legend-collapsed/, '折叠状态与落盘一并移除');
  assert.doesNotMatch(injectSource, /usageLegendDetailHtml|data-usage-legend-key|wbs-session-usage-legend-detail/, '不再展开单项明细');
  assert.doesNotMatch(injectSource, /data-usage-settings-jump/, '明细不再提供设置跳转');
});

test('显示内容改成「显示 | 隐藏」两个框，点一项就挪到对面', () => {
  const table = injectSource.slice(
    injectSource.indexOf('var WBS_USAGE_MODULES = ['),
    injectSource.indexOf('function usageModuleOn(key)'),
  );
  assert.match(table, /\{ key: 'context', label: '上下文占用'/, '上下文占用');
  // 缓存命中已彻底移除：宿主没有可信的命中率，设置里不能再出现一个永远空着的项。
  assert.doesNotMatch(table, /key: 'cache'|缓存命中/, '缓存命中不再进显示内容');
  const counted = table.match(/\{ key: '/g) || [];
  assert.equal(counted.length, 5, '模块表是上下文占用 / 模型选择 / 模型额度 / 上下文窗口 / 思考强度');
  assert.match(table, /\{ key: 'models', label: '模型选择'/, '模型选择');
  assert.match(table, /\{ key: 'quota', label: '模型额度'/, '小窗同样能收起模型额度');
  assert.match(table, /\{ key: 'contextSlider', label: '上下文窗口'/, '上下文滑条改叫上下文窗口');
  assert.match(table, /\{ key: 'thinkingSlider', label: '思考强度'/, '思考强度滑条改叫思考强度');
  assert.doesNotMatch(table, /进行中提示/, '进行中已并进机器人图标，不再单列');
  assert.doesNotMatch(table, /本轮指标|会话指标|模型列表/, '消息卡三块不再单列，跟着会话指标开关走');
  assert.match(injectSource, /function renderUsageTransfer\(\)[\s\S]{0,520}usageTransferColumn\('on', onItems\)[\s\S]{0,140}usageTransferColumn\('off', offItems\)/,
    '左框是显示中的，右框是隐藏的');
  assert.match(injectSource, /kind === 'on' \? '显示' : '隐藏'/, '两个框头分别写显示与隐藏');
  assert.match(injectSource, /var key = item\.getAttribute\('data-usage-key'\);\s*setUsageModuleOn\(key, !usageModuleOn\(key\)\);/,
    '点左边收进右边、点右边装回左边');
  assert.doesNotMatch(injectSource, /data-usage-seg-value|usagePlacementRow|renderUsagePlacementZones/, '每行不再各挂一枚显示/隐藏');
});

test('打开方式复用悬浮机器人外观那套 chip 分段', () => {
  assert.match(injectSource, /wbs-theme-seg wbs-usage-mode-seg/, '与机器人外观同一个控件');
  assert.match(injectSource, /data-usage-open-mode="hover" title=[^>]*><input type="radio" name="wbs-usage-open-mode" value="hover"><span>悬浮<\/span>/,
    '悬浮是一项 radio，选中态由 active 类表达');
  assert.match(injectSource, /node\.classList\.toggle\('active', active\);/, '选中项浮起用的是外观控件那套 active 样式');
  assert.match(injectSource, /\.wbs-usage-mode-seg\{flex:0 0 auto;margin:0;padding:2px;gap:2px\}/, '贴到行尾，不额外占高度');
});

test('会话指标是一个拨动开关，消息卡整卡跟随它', () => {
  const usageCardStart = injectSource.indexOf('var usageCard =');
  const messageCardStart = injectSource.indexOf('var messageUsageCard =');
  const panelCardStart = injectSource.indexOf('var panelCard =', messageCardStart);
  const usageCardBlock = injectSource.slice(usageCardStart, messageCardStart);
  const messageCardBlock = injectSource.slice(messageCardStart, panelCardStart);
  assert.doesNotMatch(usageCardBlock, /wbs-message-usage-enabled/, '小窗卡片里不再混放会话指标开关');
  assert.match(messageCardBlock, /wbs-pcard-title wbs-usage-card-head"><span>会话指标<\/span>[\s\S]{0,260}id="wbs-message-usage-enabled"/,
    '会话指标在设置里是独立卡片标题，不是小窗卡片的附属行');
  assert.match(injectSource, /if \(!input \|\| input\.id !== 'wbs-message-usage-enabled'\) return;/, 'change 只认这一个开关');
  assert.match(injectSource, /setMessageUsageEnabled\(!!input\.checked\);/, '勾选直接落盘并重渲卡片');
  assert.match(injectSource, /if \(cardSwitch\) cardSwitch\.checked = !!messageUsageEnabled;/, '重开面板回填当前状态');
});

test('滑条填充：最低档为 0，满档铺满，中档停到手柄圆心', () => {
  // 真实故障一是 0 档留 12px 深色渐变；二是满档填充停在手柄左缘，
  // 圆角头与圆形手柄在上下各留一道月牙缝，看起来「没填满」。
  assert.match(injectSource, /function usageSliderFillWidth\(ratio\)[\s\S]{0,420}return '0px';[\s\S]{0,200}return '100%';[\s\S]{0,160}return usageSliderOffset\(value\);/,
    '0 档 0、满档 100%、其余与手柄圆心共用位移');
  assert.match(injectSource, /var fillWidth = usageSliderFillWidth\(ratio\);/,
    '填充层使用新公式');
  assert.match(injectSource, /fill\.style\.width = fillWidth;[\s\S]{0,700}knob\.style\.left = offset;/,
    '手柄仍用带半格偏移的旧公式，两者分工明确');
  assert.match(injectSource, /host\.classList\.toggle\('is-empty', ratio <= 0\)/,
    '最低档打上 is-empty');
  assert.match(injectSource, /\.wbs-session-usage-slider-fill\{position:absolute;left:0;top:0;bottom:0;width:0;/,
    '填充层默认宽度是 0');
  assert.match(injectSource, /\.wbs-session-usage-slider\.is-empty \.wbs-session-usage-slider-fill[\s\S]{0,120}background:none;box-shadow:none/,
    '空档把零宽元素的残留底色与辉光一起关掉');
  assert.doesNotMatch(injectSource, /width:calc\(12px \+ \(100% - 24px\) \* 0\)/, '旧兜底宽度已删除');
});

test('拖动滑条时手柄与液位按指针连续走，落档才吸附', () => {
  // 原生 range 按整数档位吸附，只靠 input 事件驱动的话，手柄和液面都只会在档位上跳。
  assert.match(injectSource, /listen\(window, 'pointermove', trackCtxDrag\)/, '拖动期间按指针位置逐帧跟手');
  assert.match(injectSource, /var ratio = \(clientX - geometry\.left - USAGE_SLIDER_KNOB \/ 2\) \/ \(geometry\.width - USAGE_SLIDER_KNOB\)/,
    '比例按手柄圆心可走的那段轨道算，与填充公式同一口径');
  assert.match(injectSource, /requestAnimationFrame\(applyCtxDrag\)/, '指针事件合并到每帧一次，不逐次强制回流');
  assert.match(injectSource, /ctxSlider\.track\.getBoundingClientRect\(\);[\s\S]{0,160}ctxDragGeometry = rect\.width > USAGE_SLIDER_KNOB/,
    '轨道几何在按下时量一次缓存');
  assert.match(injectSource, /if \(!ctxSlider\.railNodes\) \{/, '轨道子节点查一次缓存起来');
  assert.match(injectSource, /syncCtxDragRail\(ratio\)/, '手柄与填充按连续比例写位置');
  assert.match(injectSource, /knob\.style\.left = offset;/, '手柄直接写位移');
  assert.match(injectSource, /var nearLevel = usageNumber\(table\[i0\]\);[\s\S]{0,120}var farLevel = usageNumber\(table\[i1\]\);/,
    '液位在相邻两档读数之间插值');
  assert.match(injectSource, /var ctxLevelTable = function \(lengths\)[\s\S]{0,300}table\.push\(length > 0 \? Math\.max\(0, Math\.min\(1, used \/ length\)\) : 0\);/,
    '每档液位在拖动开始时算一次，指针移动只做插值，不反复重读宿主桥');
  assert.match(injectSource, /conversationUsage\.ctxDragLevels = ctxLevelTable\(ctxLengths\(\)\);/,
    '按下时建立档位液位表');
  assert.match(injectSource, /conversationUsage\.dragLevel = level;/,
    '连续液位存进 dragLevel');
  assert.match(injectSource, /var levelTarget = dragLevel === null \? \(state\.heroLevel \|\| 0\) : dragLevel;/,
    '沸腾循环的目标优先取拖动液位');
  assert.match(injectSource, /if \(conversationUsage\.draggingSlider !== 'context'\) return null;/,
    '指针丢失或面板中途关闭时拖动液位失效，液面不会冻在半路');
  assert.match(injectSource, /var endCtxDrag = function \(\)[\s\S]{0,1500}conversationUsage\.levelTweenMs = USAGE_LEVEL_TWEEN_MS;/,
    '松手清掉拖动值并交回完整过渡');
  assert.match(injectSource, /USAGE_LEVEL_TWEEN_DRAG_MS = 90/, '拖动过渡只抹平指针抖动，不拖出迟滞');
  assert.match(injectSource, /\.wbs-session-usage-slider-track\.is-dragging \.wbs-session-usage-slider-fill,[^']*transition:none/,
    '拖动中关掉手柄与填充的过渡，否则跟手会慢半拍');
});

test('窄窗明细行收紧列宽，网格窗口自己贴边不越界', () => {
  // 明细搬进小窗 hero 后窄档只留紧凑列宽，hero 左右内边距照旧收窄。
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-hero\{[^']*padding:6px 4px\}/,
    '窄档 hero 左右内边距是 4px');
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-legend/, '窄档不再有旧明细行规则');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-grid-row\{grid-template-columns:8px minmax\(0,1fr\) 30px/,
    '窄档明细行收紧列宽，只留名称与百分比');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-grid-row-value\{display:none\}/,
    '窄档隐藏 token 数值列，把宽度让给分类名');
  assert.match(injectSource, /node\.style\.left = Math\.round\(Math\.max\(margin, Math\.min\(left, vw - width - margin\)\)\) \+ 'px';/,
    '网格窗口左右夹回视口，不越出屏幕');
});

test('思考强度滑条锁定后仍与上下文窗口滑条一样亮', () => {
  // 思考强度单档锁定只禁用交互，不再靠透明度假装置灰；
  // 亮度变量在专属规则里覆盖为 1，通用 is-disabled 规则保持不变。
  const thinkRule = (injectSource.match(/\.wbs-session-usage-think \.wbs-session-usage-effort\{[^']*'/g) || [])[0] || '';
  assert.ok(thinkRule, '思考强度滑条要有自己的配色规则');
  assert.match(thinkRule, /--wbs-usage-disabled-opacity:1/, '锁定态不降低透明度，与上下文滑条同亮');
  assert.match(injectSource, /'\.wbs-session-usage-slider\.is-disabled\{opacity:var\(--wbs-usage-disabled-opacity,\.55\)\}'/,
    '通用禁用规则保留，其它滑条照旧可读');
  // 仍不可交互：input.disabled 由锁定与配置态驱动，亮度变化不解除交互限制。
  assert.match(injectSource, /thinkInput\.disabled = configuring \|\| thinkInput\.getAttribute\('data-locked'\) === '1';/,
    '锁定态仍禁用输入框');
});

test('单档位锁定滑条置灰但保留满档动效，无数据占位保持静止', () => {
  // 只有一个档位时不可调，但仍应按满档播放星尘/粒子/辉光；
  // 只有连档位都没有的「—」占位才把能量归零。
  const start = injectSource.indexOf('var USAGE_SLIDER_KNOB = 24;');
  const end = injectSource.indexOf('function usageSliderKeySteps(');
  assert.ok(start > 0 && end > start, '滑条几何与渲染函数必须连续便于单测');
  const sandbox = {
    Math, Number, isFinite,
    wbsLiteModeActive() { return false; },
    ensureUsageSliderDecor() {},
    usageNumber(value) { const n = Number(value); return isFinite(n) ? n : 0; },
    el(tag, cls) { return { tag, className: cls, style: {}, children: [], appendChild(c) { this.children.push(c); } }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + [
    'this.__rail = syncUsageSliderRail;',
  ].join('\n'), sandbox, { filename: 'usage-slider-rail.extracted.js' });

  function makeHost(hasOptions) {
    const attrs = { 'data-has-options': hasOptions };
    // 22 条星带各自错位扫过，星点贴在行尾只负责明暗。
    const rows = [];
    for (let i = 0; i < 22; i++) rows.push({ style: {}, children: [{ style: {} }] });
    const stars = {
      style: {}, children: rows,
      setAttribute(k, v) { attrs['stars-' + k] = v; },
      getAttribute(k) { return attrs['stars-' + k]; },
    };
    const ticks = {
      hidden: true, textContent: '', children: [],
      setAttribute(k, v) { attrs['ticks-' + k] = v; },
      getAttribute(k) { return attrs['ticks-' + k] === undefined ? null : attrs['ticks-' + k]; },
      removeAttribute(k) { delete attrs['ticks-' + k]; },
      appendChild(c) { this.children.push(c); },
    };
    const fill = { style: {} }, energy = { style: {} }, sparks = { style: {} }, knob = { style: {} };
    const nodes = {
      '.wbs-session-usage-slider-fill': fill,
      '.wbs-session-usage-slider-energy': energy,
      '.wbs-session-usage-slider-stars': stars,
      '.wbs-session-usage-slider-sparks': sparks,
      '.wbs-session-usage-slider-knob': knob,
      '.wbs-session-usage-slider-ticks': ticks,
    };
    const classes = {};
    return {
      attrs, classes, fill, energy, stars, sparks, knob, ticks,
      style: { setProperty(k, v) { attrs[k] = v; } },
      classList: { toggle(name, on) { classes[name] = !!on; } },
      getAttribute(k) { return attrs[k] === undefined ? null : attrs[k]; },
      setAttribute(k, v) { attrs[k] = v; },
      querySelector(sel) { return nodes[sel] || null; },
    };
  }

  // 单档位：置灰但满档动效。
  const locked = makeHost('1');
  sandbox.__rail(locked, {}, 1, 0, true, false);
  assert.equal(locked.classes['is-disabled'], true, '单档位仍然置灰表达不可调');
  assert.equal(locked.classes['is-max'], true, '单档位按满档拿粒子与辉光');
  assert.equal(locked.classes['is-charged'], true, '单档位保留能量辉光');
  assert.equal(locked.classes['is-empty'], false, '单档位不是空轨');
  assert.equal(locked.attrs['--wbs-slider-energy'], '1', '星尘能量拉满');
  assert.equal(locked.stars.getAttribute('data-count'), '22', '星尘全部点亮');
  assert.equal(locked.stars.style.opacity, '1', '星尘层完全可见');
  assert.ok(locked.stars.children.every((row) => row.style.display === ''), '22 条星带全部亮起');
  assert.ok(locked.stars.children.every((row) => /s$/.test(String(row.style.animationDuration))), '每条星带各自带扫光周期');
  assert.ok(locked.stars.children.every((row) => /s$/.test(String(row.style.animationDelay))), '每条星带各自错位');
  assert.equal(locked.ticks.hidden, true, '单档位不画多余刻度');

  // 「—」占位：没有档位就没有动效。
  const placeholder = makeHost('0');
  sandbox.__rail(placeholder, {}, 1, 0, true, false);
  assert.equal(placeholder.classes['is-max'], false, '占位不拿满档动效');
  assert.equal(placeholder.classes['is-charged'], false, '占位不发光');
  assert.equal(placeholder.attrs['--wbs-slider-energy'], '0', '占位星尘归零');
  assert.equal(placeholder.stars.style.opacity, '0', '占位星尘不可见');

  // 多档非满档仍按原口径：不到顶不抢满档动效。
  const mid = makeHost('1');
  sandbox.__rail(mid, {}, 4, 2, false, true);
  assert.equal(mid.classes['is-disabled'], false, '多档可调不置灰');
  assert.equal(mid.classes['is-max'], false, '非满档不显示粒子');
  assert.equal(mid.classes['is-charged'], true, '非满档仍有能量辉光');
});

// 子智能体的 Token 不在主消息 usage 里，必须补进会话/本轮/模型行；
// 积分已由宿主并进主消息，补 Token 时不能动积分，否则重复计费。
function subagentState(api) {
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: 1000, finishTime: 4000,
      usage: { inputTokens: 1000, outputTokens: 200, credit: 2 },
      extra: { conversationRequestId: 'req-1', modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' } },
  ]);
  assert.equal(state.tokens, 1200);
  return state;
}

test('子智能体 Token 并入会话、本轮与模型行，积分不重复计', () => {
  const api = usageApi();
  const state = subagentState(api);
  const baseOutputMs = state.turns[0].outputMs;
  api.applySubagentUsage(state, { runs: [
    { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash', parentRequestId: 'req-1',
      inputTokens: 3000, outputTokens: 400, tokens: 3400, cacheRead: 500, calls: 2, decodeMs: 1200 },
    { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash', parentRequestId: 'req-1',
      inputTokens: 500, outputTokens: 50, tokens: 550, cacheRead: 100, calls: 1, decodeMs: 300 },
  ] });
  assert.equal(state.tokens, 1200 + 3950, '会话 Token 要含子智能体');
  assert.equal(state.outputTokens, 200 + 450, '输出 Token 按子智能体累加');
  assert.equal(state.calls, 4, '子智能体按真实调用次数累加，不是一个运行算一次');
  assert.equal(state.apiCalls, 3, '会话 API 调用次数要含子智能体步骤');
  assert.equal(state.credit, 2, '积分保持宿主回报值，不能把子智能体再加一遍');
  assert.equal(state.models.length, 1, '同一模型合并到同一行');
  assert.equal(state.models[0].tokens, 1200 + 3950);
  assert.equal(state.models[0].calls, 4);
  assert.equal(state.models[0].apiCalls, 3, '模型行「调用 N 次」要含子智能体的真实调用');
  assert.equal(state.models[0].credit, 2, '模型行积分同样不重复');
  assert.equal(state.turns[0].tokens, 1200 + 3950, '父请求匹配到的本轮要一起涨');
  assert.equal(state.turns[0].outputTokens, 200 + 450);
  assert.equal(state.turns[0].calls, 4);
  assert.equal(state.turns[0].apiCalls, 3, '本轮 API 调用次数要含子智能体步骤');
  assert.equal(state.turns[0].outputMs, baseOutputMs + 1500, '子智能体解码时长补进本轮速度分母');
  assert.equal(state.subagent.tokens, 3950, '摘要留给诊断用');
  assert.equal(state.subagent.outputTokens, 450, '子智能体输出随本轮 outputTokens 进会话速度');
  assert.equal(state.subagent.calls, 3);
  assert.equal(state.subagent.decodeMs, 1500);
  assert.equal(state.subagent.liveOutput, 0);
});

test('父请求不在当前消息窗口的子智能体不计入，避免和逐轮卡片对不上', () => {
  const api = usageApi();
  const state = subagentState(api);
  api.applySubagentUsage(state, { runs: [
    { modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash', parentRequestId: 'req-old',
      inputTokens: 800, outputTokens: 80, tokens: 880 },
  ] });
  assert.equal(state.tokens, 1200, '被裁剪轮次的子智能体不能拉高会话合计');
  assert.equal(state.calls, 1);
  assert.equal(state.turns[0].tokens, 1200);
  assert.equal(state.turns[0].calls, 1);
  assert.equal(state.subagent, undefined, '没有可归属轮次时不留摘要');
});

test('同一轮多次请求时，早期请求的子智能体也算进本轮', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: 1000, finishTime: 2000,
      usage: { outputTokens: 100 }, extra: { conversationRequestId: 'req-a' } },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: 2000, finishTime: 3000,
      usage: { outputTokens: 100 }, extra: { conversationRequestId: 'req-b' } },
  ]);
  api.applySubagentUsage(state, { runs: [
    { modelId: 'm1', modelName: 'M1', parentRequestId: 'req-a', inputTokens: 300, outputTokens: 30, tokens: 330 },
  ] });
  assert.equal(state.turns.length, 1, '同一用户轮里的多次请求仍是一轮');
  assert.equal(state.turns[0].tokens, 200 + 330, '按 requestIds 命中的早期请求也要补');
  assert.equal(state.tokens, 200 + 330);
});

test('流式本轮按请求 id 接收子智能体增量，空摘要不改状态', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: Date.now() - 5000 },
    { id: 'a1', messageType: 'assistant', complete: false, createTime: Date.now() - 4000,
      usage: { inputTokens: 1000, outputTokens: 100 },
      extra: { conversationRequestId: 'req-live', modelId: 'm1', modelName: 'M1' } },
  ]);
  assert.ok(state.liveTurn, '进行中必须有实时本轮');
  const before = state.tokens;
  api.applySubagentUsage(state, null);
  assert.equal(state.tokens, before, '没有摘要时返回原状态');
  api.applySubagentUsage(state, { runs: [
    { modelId: 'm1', modelName: 'M1', parentRequestId: 'req-live', inputTokens: 2000, outputTokens: 200, tokens: 2200, calls: 2, decodeMs: 2000 },
  ] });
  assert.equal(state.liveTurn.tokens, 1100 + 2200, '进行中的本轮要显示子智能体 Token');
  assert.equal(state.tokens, 2200, '会话终态合计先补上子智能体');
  assert.equal(state.tokens + state.liveSession.tokens, 1100 + 2200, '实时会话合计同步补，落定后由终态记录接管');
  assert.equal(state.models[0].tokens, 1100 + 2200);
  assert.equal(state.liveTurn.outputTokens, 100 + 200, '子智能体输出并进本轮的输出量');
  assert.equal(state.liveTurn.outputMs, 2000, '本轮速度分母同步补子智能体解码时长');
  assert.equal(state.liveSession.generationMs, 2000, '实时会话速度分母也要补，避免输出涨而耗时不变');
  assert.equal(state.liveTurn.apiCalls, 2);
  assert.equal(state.models[0].apiCalls, 2, '模型行调用次数含进行中的子智能体步骤');
  assert.equal(state.subagent.liveOutput, 200, '进行中的子智能体输出进实时速度样本');
  assert.equal(state.subagent.liveDecodeMs, 2000, '进行中的子智能体解码时长进实时速度分母');
});

// 会话速度必须和「本轮速度」同一个口径：输出 Token 除以实际输出时长（outputMs），
// 按轮次加权。墙钟耗时（含输入等待/工具间隙）只影响「耗时」展示，不进速度分母。
test('会话速度按轮次加权，长输出不丢样本', () => {
  const api = usageApi();
  const turns = [
    { outputTokens: 3000, outputMs: 60000, durationMs: 600000 },
    { outputTokens: 1000, outputMs: 10000, durationMs: 300000 },
  ];
  assert.equal(api.usageTurnWeightedSpeed(turns), 4000 / 70, '分子分母同取有效轮次，墙钟更长也不拉低速度');
  assert.equal(api.usageTurnWeightedSpeed([
    { outputTokens: 79030, outputMs: 1216000 },
    { outputTokens: 50107, outputMs: 5859000 },
  ]), (79030 + 50107) / (1216 + 5859), '十几分钟到一小时的长输出照样计入');
  assert.equal(api.usageTurnWeightedSpeed([
    { outputTokens: 9000, outputMs: 0, durationMs: 30000 },
    { outputTokens: 1000, outputMs: 10000 },
  ]), 100, '没有实际输出时长的轮次分子分母都不计，不会拿墙钟把输出除成低速');
  assert.equal(api.usageTurnWeightedSpeed([{ outputTokens: 9000, outputMs: 0, durationMs: 30000 }]), null,
    '全部轮次都缺输出时长才返回 null，界面显示「—」');
  assert.equal(api.usageTurnWeightedSpeed(turns, { output: 500, seconds: 5 }), 4500 / 75,
    '进行中的实时样本按同样的分子分母并进平均');
});

test('速度分母只认实际输出时长：输入等待与工具间隙不进速度，耗时仍是墙钟', () => {
  const api = usageApi();
  const now = Date.now();
  const messages = [
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 50000, finishTime: now - 10000,
      usage: { inputTokens: 1000, outputTokens: 200 } },
  ];
  const state = api.collectConversationUsage(messages, null, { a1: { outputMs: 2000 } });
  assert.equal(state.records[0].outputMs, 2000, '观察到输出 2s：速度分母只取 2s');
  assert.equal(state.records[0].durationMs, 40000, '耗时仍按回答起止墙钟算，不受影响');
  assert.equal(state.turns[0].outputMs, 2000, '轮次聚合带上实际输出时长');
  assert.equal(state.turns[0].durationMs, 40000, '轮次耗时口径不变');
  assert.equal(api.usageTurnWeightedSpeed(state.turns), 100, '速度 = 200 token / 2s，不被 40s 墙钟摊薄');

  // 没有观察结果时退宿主回报的生成耗时；再没有才退墙钟（历史会话兜底）。
  const byHost = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 50000, finishTime: now - 10000,
      usage: { inputTokens: 1000, outputTokens: 200, elapsedMs: 3000 } },
  ]);
  assert.equal(byHost.records[0].outputMs, 3000, '无观察时用宿主的生成耗时');
  const byWall = api.collectConversationUsage(messages);
  assert.equal(byWall.records[0].outputMs, 40000, '两者都没有才回退墙钟，历史会话不至于整列显示 —');
});

test('思考 Token 算输出：宿主 outputTokens 已含思考时速度分子不扣减也不重复加', () => {
  const api = usageApi();
  // 真实 CodeBuddy 记录里 completion_tokens 已含 completion_thinking_tokens
  // （例如 output=140 中 70 是思考）。速度分子必须用宿主输出口径 140，
  // 既不能扣成可见正文 70，也不能在 140 上再叠加一次思考。
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: 1000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: 1000, finishTime: 2000,
      usage: { inputTokens: 22159, outputTokens: 140, reasoning_tokens: 70 } },
  ], null, { a1: { outputMs: 1000 } });
  assert.equal(state.records[0].outputTokens, 140, '输出 Token 用宿主口径，本身已含思考 70');
  assert.equal(state.records[0].thinking, 70, '思考量只单独记录供展示，不从输出里扣除');
  assert.equal(state.turns[0].outputTokens, 140, '本轮速度分子是含思考的 140，不被扣成 70');
  assert.equal(api.usageTurnWeightedSpeed(state.turns), 140, '会话速度同样按含思考的 140 算');

  // 子智能体同一口径：output 已含思考的输出全量并入本轮，不二次叠加思考。
  const sub = api.collectConversationUsage([
    { id: 'u2', messageType: 'user', createTime: 3000 },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: 3000, finishTime: 4000,
      usage: { inputTokens: 1000, outputTokens: 10 }, extra: { conversationRequestId: 'req-think' } },
  ], null, { a2: { outputMs: 500 } });
  api.applySubagentUsage(sub, { runs: [
    { modelId: 'm', modelName: 'M', parentRequestId: 'req-think',
      inputTokens: 1000, outputTokens: 140, tokens: 1140, calls: 1, decodeMs: 1000 },
  ] });
  assert.equal(sub.turns[0].outputTokens, 150, '子智能体输出（含思考）+ 主输出全量进速度分子，不重复加思考');
});

test('流式本轮的速度分母取实时观察的输出时长', () => {
  const api = usageApi();
  const now = Date.now();
  const state = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 30000 },
    { id: 'a1', messageType: 'assistant', complete: false, createTime: now - 20000,
      usage: { inputTokens: 1000, outputTokens: 100, elapsedMs: 9000 } },
  ], null, { a1: { outputMs: 1500 } });
  assert.equal(state.liveTurn.outputMs, 1500, '进行中只累计真正在输出的 1.5s，不把输入等待算进去');
  assert.equal(state.liveSession.generationMs, 1500, '会话实时速度样本用同一份输出时长');
});

test('输出观察信号：思考与正文都算输出，工具调用块不算', () => {
  const api = usageApi();
  const chars = api.conversationUsageOutputChars({ content: [
    { type: 'thinking', text: '思考一二三' },
    { type: 'text', text: '正文' },
    { type: 'tool-call', tool: { name: 'read', arguments: '{"path":"C:/very/long/tool/payload.json"}' } },
    { type: 'image', url: 'https://example.com/a.png' },
  ] });
  assert.equal(chars, 7, '只统计思考与正文的字符，工具参数变化不会被误判成在输出');
});

test('输出起点只认首次产出：思考/正文/输出 Token 都算，终态才见到不补记', () => {
  const start = injectSource.indexOf('function noteUsageOutputObserved(');
  const end = injectSource.indexOf('// 只在内存里记', start);
  assert.ok(start > 0 && end > start, 'noteUsageOutputObserved 必须可定位');
  const api = usageApi();
  const sandbox = {
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    conversationUsageOutputChars: api.conversationUsageOutputChars,
    conversationUsageThinkingTokens: api.conversationUsageThinkingTokens,
    conversationUsageTimeStart: api.conversationUsageTimeStart,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__observe = noteUsageOutputObserved;', sandbox, { filename: 'usage-observe.extracted.js' });
  const msg = (text, outputTokens) => ({
    content: [{ type: 'thinking', text }],
    usage: outputTokens == null ? {} : { outputTokens },
  });
  // 首拍才第一次看到内容：此前是输入/prefill，起点从现在算，不能倒推到用户消息。
  const item = {};
  sandbox.__observe(item, msg('a'), 1000);
  assert.equal(item.outputFirstAt, 1000, '首次看到思考/正文即记为输出起点');
  sandbox.__observe(item, msg('ab'), 2000);
  assert.equal(item.outputFirstAt, 1000, '后续输出沿用同一段连续区间，不重置起点');
  sandbox.__observe(item, msg('ab'), 3000);
  assert.equal(item.outputFirstAt, 1000, '中间静默不切断区间（模型仍在思考/生成）');
  sandbox.__observe(item, msg(''), 4000);
  assert.equal(item.outputFirstAt, 1000, '没有产出的一拍不改起点');
  const tokenOnly = {};
  sandbox.__observe(tokenOnly, { usage: { outputTokens: 20 } }, 5000);
  assert.equal(tokenOnly.outputFirstAt, 5000, '正文未写但输出 Token 已大于 0 也当开始输出');
  const late = {};
  sandbox.__observe(late, msg('done'), 6000, true);
  assert.equal(late.outputFirstAt, undefined, '终态才第一次见到不能拿此刻当首输出，交给宿主耗时兜底');
  // 页面隐藏后恢复、重注入重建计时表、切回会话：首次看到时输出已经很大或已过很久，
  // 此刻不能当首输出，否则分母从 0 起步会算出几万 tok/s 再一路掉。
  const mid = {};
  sandbox.__observe(mid, {
    createTime: 1797409000000,
    content: [{ type: 'text', text: 'x'.repeat(1000) }],
    usage: { outputTokens: 5000 },
  }, 1797409060000);
  assert.equal(mid.outputFirstAt, undefined, '中途才接上的观察不能拿此刻当首输出');
  assert.equal(mid.outputLate, true, '标记为中途观察，交给宿主耗时/墙钟兜底');
  const freshStart = {};
  sandbox.__observe(freshStart, {
    createTime: 1797409059000,
    content: [{ type: 'text', text: 'a' }],
    usage: { outputTokens: 5 },
  }, 1797409060000);
  assert.equal(freshStart.outputFirstAt, 1797409060000, '刚开始不久的流式输出仍正常记录首输出');
});

test('计时记录按「首输出 → 终态」连续区间算 outputMs，不逐拍累加', () => {
  const start = injectSource.indexOf('function usageRequestKey(');
  const end = injectSource.indexOf('// 官方上下文口径', start);
  assert.ok(start > 0 && end > start, '计时函数段必须可定位');
  const api = usageApi();
  const conversationUsage = {
    timing: Object.create(null),
    timingSession: 's1',
    timingSnapshots: Object.create(null),
    lastDoneAt: 0,
  };
  const clock = { now: 0 };
  const sandbox = {
    conversationUsage,
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    conversationUsageRole: api.conversationUsageRole,
    conversationUsageOutputChars: api.conversationUsageOutputChars,
    conversationUsageThinkingTokens: api.conversationUsageThinkingTokens,
    conversationUsageTimeStart: api.conversationUsageTimeStart,
    conversationUsageTime: api.conversationUsageTime,
    Date: { now: () => clock.now },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__timing = { noteUsageTiming, usageTimingStats };', sandbox, { filename: 'usage-timing.extracted.js' });
  const streaming = (text, outputTokens) => ({
    id: 'a1', messageType: 'assistant', complete: false,
    content: [{ type: 'text', text }],
    usage: { outputTokens },
  });
  // 10s 看到首字：此前 8s 是输入/prefill，不进速度分母。
  const base = 1700000000000;
  clock.now = base + 10000;
  sandbox.__timing.noteUsageTiming([{ id: 'u1', messageType: 'user', createTime: base + 2000 }, streaming('a', 5)], 's1');
  assert.equal(conversationUsage.timing.a1.outputMs, 0, '刚看到输出，区间长度为 0');
  // 静默 3 秒（刷新慢/思考未吐字）仍属于同一段连续生成，不丢时间。
  clock.now = base + 13000;
  sandbox.__timing.noteUsageTiming([{ id: 'u1', messageType: 'user', createTime: base + 2000 }, streaming('ab', 40)], 's1');
  assert.equal(conversationUsage.timing.a1.outputMs, 3000, '流式输出时长 = 首输出 → 当前时刻的连续区间');
  // 终态落在 20s：输出区间的终点是真完成时间，不是轮询时刻。
  clock.now = base + 25000;
  sandbox.__timing.noteUsageTiming([{
    id: 'u1', messageType: 'user', createTime: base + 2000,
  }, {
    id: 'a1', messageType: 'assistant', complete: true, createTime: base + 3000, finishTime: base + 20000,
    content: [{ type: 'text', text: 'ab' }],
    usage: { outputTokens: 100 },
  }], 's1');
  assert.equal(conversationUsage.timing.a1.outputMs, 10000, '终态用首输出(10s) → finishTime(20s)，不把输入等待算进去');
  assert.equal(sandbox.__timing.usageTimingStats(conversationUsage.timing.a1).tps, 10, '速度 = 100 token / 10s');
  // 终态才第一次见到（例如重开历史会话）：没有首输出记录，不伪造 outputMs。
  sandbox.__timing.noteUsageTiming([{
    id: 'u2', messageType: 'user', createTime: base + 1000,
  }, {
    id: 'a2', messageType: 'assistant', complete: true, createTime: base + 2000, finishTime: base + 9000,
    content: [{ type: 'text', text: 'done' }],
    usage: { outputTokens: 80 },
  }], 's1');
  assert.equal(conversationUsage.timing.a2.outputMs, undefined, '错过的首输出不补记，交给宿主/墙钟兜底');
});

// 分类配色向 Claude 品牌 / Claude Code /context 收敛：低饱和同明度撞色，
// 浅色深色各一套且深色略提亮；颜色只落在色块与占用网格上，文字与数字回正文色。
test('子智能体用量刷新按会话记 pending，切会话后旧请求不能改新会话状态', () => {
  const start = injectSource.indexOf('function refreshUsageSubagentUsage() {');
  const end = injectSource.indexOf('function refreshUsageMessagesFromStore()', start);
  assert.ok(start > 0 && end > start, 'refreshUsageSubagentUsage 必须可定位');
  const body = injectSource.slice(start, end);
  assert.match(body, /conversationUsage\.subagentPending && conversationUsage\.subagentPendingFor === id/, 'pending 只挡同一会话');
  assert.match(body, /var requestSeq = \(conversationUsage\.subagentRequestSeq \|\| 0\) \+ 1;/, '每次请求带序号');
  assert.match(body, /if \(conversationUsage\.subagentRequestSeq !== requestSeq\) return;/, '旧序号响应直接丢弃');
  assert.match(body, /conversationUsage\.subagentPending = false;\s*\n\s*conversationUsage\.subagentPendingFor = '';/);
  assert.match(body, /if \(usageSubagentConversationId\(\) !== id\) return;/, '回来时已切走不能盖到新会话');
  const switchStart = injectSource.indexOf('conversationUsage.subagentRequestSeq = (conversationUsage.subagentRequestSeq || 0) + 1;');
  assert.ok(switchStart > 0, '切会话必须递增序号作废旧请求');
  const switchBody = injectSource.slice(switchStart, switchStart + 320);
  assert.match(switchBody, /subagentPending = false;/);
  assert.match(switchBody, /subagentPendingFor = '';/);
  assert.match(switchBody, /subagentPendingAt = 0;/);
});

test('上下文明细用 Claude 低饱和五色，浅深各一套且颜色只落在色块与网格上', () => {
  const lines = injectSource.split('\n').filter((line) => line.includes('--wbs-cat-1:'));
  assert.equal(lines.length, 2, '浅色与深色各一份定义');
  for (const line of lines) {
    const slots = line.match(/--wbs-cat-\d:#[0-9a-fA-F]{6}/g) || [];
    assert.equal(slots.length, 5, '五个色槽都写成固定色值');
    assert.doesNotMatch(line, /--wbs-cat-\d:color-mix\([^)]*--wbs-usage-accent/, '不再用主题色按透明度分档');
    const colors = new Set(slots.map((slot) => slot.split(':')[1].toLowerCase()));
    assert.equal(colors.size, 5, '五个色槽互不相同');
  }
  // 浅色：暖灰系统提示词、橄榄绿工具、赤陶对话消息、雾蓝 MCP、灰紫技能；深色同色相提亮。
  const light = { 1: '#8b8277', 2: '#788c5d', 3: '#d97757', 4: '#5d8fc4', 5: '#a37a9c' };
  const dark = { 1: '#b0aea5', 2: '#9db58a', 3: '#e99777', 4: '#7fa8d4', 5: '#c59bbd' };
  for (const [slot, color] of Object.entries(light)) {
    assert.ok(lines[0].includes(`--wbs-cat-${slot}:${color}`), `浅色色槽 ${slot} 必须是 ${color}`);
  }
  for (const [slot, color] of Object.entries(dark)) {
    assert.ok(lines[1].includes(`--wbs-cat-${slot}:${color}`), `深色色槽 ${slot} 必须是 ${color}`);
  }
  assert.notEqual(lines[0], lines[1], '深色不再沿用浅色高饱和色值');
  assert.doesNotMatch(injectSource, /pctNode\.style\.color = usageSeriesColor\(/, '占比数字不再染色');
  assert.match(injectSource, /\.wbs-session-usage-grid-row-pct\{[^']*color:var\(--wbs-usage-text-secondary\)/, '悬浮明细百分比回正文色');
  assert.match(injectSource, /\.wbs-session-usage-grid-row-value\{[^']*color:var\(--wbs-usage-text\)/, 'token 数回正文色');
});

// ===== 请求级真实用量（逐次 API 调用） =====
// 宿主 message.usage 只有「末次调用输入 + 整请求输出累加」，算出来的 Token 既不是
// 各次调用之和也没有真实解码时长；请求级数据（会话 JSONL providerData 汇总）取代它。
function requestUsageFixture(requests) {
  return { found: true, requests, total: { calls: requests.length } };
}

test('请求级真实用量：Token 按各次调用输入+输出+缓存写之和，速度用真实解码时长', () => {
  const api = usageApi();
  const now = 1797409000000;
  const messages = [
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 59000, finishTime: now - 1000,
      extra: { conversationRequestId: 'req-1', modelId: 'm1', modelName: 'M1' },
      usage: { inputTokens: 1000, outputTokens: 40000, lastTokens: 120000, maxAllowedSize: 300000, credit: 1.5 } },
  ];
  const requestUsage = requestUsageFixture([{
    requestId: 'req-1', modelId: 'm1', modelName: 'M1', calls: 3,
    inputTokens: 100000, outputTokens: 40000, cacheRead: 90000, cacheWrite: 500,
    credit: 0.9, decodeMs: 25000, thinkingTokens: 1200, firstAt: now - 58000, lastAt: now - 2000,
  }]);
  const state = api.collectConversationUsage(messages, null, null, requestUsage);
  const record = state.records[0];
  assert.equal(record.tokens, 140500, 'Token = 各次调用输入 + 输出 + 缓存写（与全局用量图表同一口径）');
  assert.equal(record.inputTokens, 100000, '输入是各次调用的 prompt 之和，不是末次上下文');
  assert.equal(record.outputTokens, 40000);
  assert.equal(record.cacheRead, 90000);
  assert.equal(record.cacheWrite, 500);
  assert.equal(record.promptTokens, 100000, '请求级 input 已含缓存命中，不能再把 cacheRead 叠加上去');
  assert.equal(record.lastTokens, 120000, '上下文占用仍取宿主回报的末次上下文，不被总输入覆盖');
  assert.equal(record.maxAllowedSize, 300000);
  assert.equal(record.outputMs, 25000, '速度分母只认每步真实解码时长');
  assert.equal(record.thinking, 1200, '思考 Token 同样来自请求级汇总');
  assert.equal(record.apiCalls, 3, '真实 API 调用次数');
  assert.equal(record.credit, 1.5, '积分仍以宿主官方值为准');
  assert.equal(state.tokens, 140500);
  assert.equal(state.apiCalls, 3);
  assert.equal(state.turns[0].tokens, 140500);
  assert.equal(state.turns[0].apiCalls, 3);
  assert.equal(state.models[0].tokens, 140500);
  assert.equal(state.models[0].apiCalls, 3);
  assert.equal(state.models[0].calls, 1, '对话请求数仍是 1 次');
  assert.equal(state.cacheReported, true, '请求级回报了缓存，明细可展示缓存命中');
  const tps = state.turns[0].outputTokens / (state.turns[0].outputMs / 1000);
  assert.ok(tps > 1500 && tps < 1700, '速度 = 输出 / 真实解码时长（40K / 25s = 1600 tok/s）');
});

test('请求 id 对不上时按消息创建时间就近认领，同一请求不重复计', () => {
  const api = usageApi();
  const now = 1797409000000;
  const messages = [
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 59000, finishTime: now - 1000,
      usage: { inputTokens: 900, outputTokens: 100 } },
    { id: 'u2', messageType: 'user', createTime: now - 500 },
    { id: 'a2', messageType: 'assistant', complete: true, createTime: now - 400, finishTime: now,
      usage: { inputTokens: 800, outputTokens: 80 } },
  ];
  const requestUsage = requestUsageFixture([
    { requestId: 'real-1', calls: 2, inputTokens: 6000, outputTokens: 600, decodeMs: 4000, firstAt: now - 58500 },
    { requestId: 'real-2', calls: 1, inputTokens: 5000, outputTokens: 500, decodeMs: 2000, firstAt: now - 350 },
  ]);
  const state = api.collectConversationUsage(messages, null, null, requestUsage);
  assert.equal(state.turns[0].tokens, 6600, '第一条回答按时间认领 real-1');
  assert.equal(state.turns[1].tokens, 5500, '第二条回答按时间认领 real-2');
  assert.equal(state.tokens, 12100);
  // 已认领过的请求不能再被下一条用一遍：对不上就退回宿主 usage。
  const fallback = api.collectConversationUsage(messages.slice(0, 2), null, null,
    requestUsageFixture([{ requestId: 'real-1', calls: 2, inputTokens: 6000, outputTokens: 600, decodeMs: 4000, firstAt: now - 58500 }]));
  assert.equal(fallback.turns[0].tokens, 6600);
  const unmatched = api.collectConversationUsage([
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: true, createTime: now - 59000, finishTime: now - 1000,
      usage: { inputTokens: 900, outputTokens: 100 } },
  ], null, null, requestUsageFixture([]));
  assert.equal(unmatched.turns[0].tokens, 1000, '没有请求级数据时保持宿主 usage 口径');
});

test('流式本轮用请求级累计与解码时长：Token 单调递增，速度不会先高后低', () => {
  const api = usageApi();
  const now = Date.now();
  const messages = [
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'a1', messageType: 'assistant', complete: false, createTime: now - 50000,
      extra: { conversationRequestId: 'req-live', modelId: 'm1', modelName: 'M1' },
      usage: { inputTokens: 1200, outputTokens: 300, credit: 0.5 } },
  ];
  const first = api.collectConversationUsage(messages, null, null, requestUsageFixture([{
    requestId: 'req-live', calls: 2, inputTokens: 60000, outputTokens: 2100, cacheRead: 50000,
    decodeMs: 10000, firstAt: now - 45000,
  }]));
  assert.equal(first.records.length, 0, '进行中不写进 records');
  assert.equal(first.liveTurn.tokens, 62100, '本轮 Token = 每次调用累计输入 + 输出，不再是宿主的 1.5K');
  assert.equal(first.liveTurn.apiCalls, 2);
  assert.equal(first.liveTurn.outputMs, 10000);
  assert.equal(first.liveTurn.credit, 0.5, '积分仍走宿主实时值');
  assert.equal(first.liveSession.tokens, 62100);
  assert.equal(first.liveSession.generationMs, 10000);
  assert.equal(first.live.requestUsage, true);
  const speedFirst = first.liveTurn.outputTokens / (first.liveTurn.outputMs / 1000);
  assert.ok(speedFirst > 150 && speedFirst < 260, '速度约 210 tok/s，不再出现两万 tok/s');
  // 又跑了 3 步：输入输出和解码时长同步增长，速度保持同一量级，不会线性掉到 0。
  const second = api.collectConversationUsage(messages, null, null, requestUsageFixture([{
    requestId: 'req-live', calls: 5, inputTokens: 100000, outputTokens: 3600, cacheRead: 85000,
    decodeMs: 15000, firstAt: now - 45000,
  }]));
  assert.ok(second.liveTurn.tokens > first.liveTurn.tokens, '进行中 Token 只增不减');
  assert.equal(second.liveTurn.tokens, 103600);
  const speedSecond = second.liveTurn.outputTokens / (second.liveTurn.outputMs / 1000);
  assert.ok(speedSecond > 150 && speedSecond < 320, '速度仍由真实解码时长决定，不随墙钟下落');
});

test('同一请求已有终态快照时，请求级数据不会把本轮/会话重复计两遍', () => {
  const api = usageApi();
  const now = 1797409000000;
  const messages = [
    { id: 'u1', messageType: 'user', createTime: now - 60000 },
    { id: 'snap', messageType: 'assistant', complete: true, createTime: now - 59000, finishTime: now - 10000,
      extra: { conversationRequestId: 'req-c', modelId: 'm1', modelName: 'M1' },
      usage: { inputTokens: 3000, outputTokens: 1000, credit: 1 } },
    { id: 'more', messageType: 'assistant', complete: false, createTime: now - 9000,
      extra: { conversationRequestId: 'req-c', modelId: 'm1', modelName: 'M1' },
      usage: { inputTokens: 4000, outputTokens: 1500, credit: 1.2 } },
  ];
  const requestUsage = requestUsageFixture([{
    requestId: 'req-c', calls: 4, inputTokens: 20000, outputTokens: 3000, cacheRead: 15000,
    decodeMs: 20000, firstAt: now - 59000,
  }]);
  const state = api.collectConversationUsage(messages, null, null, requestUsage);
  assert.equal(state.tokens, 23000, '会话合计只含终态记录里的一份真实合计');
  assert.equal(state.liveSession.tokens, 0, '同一请求的流式续写不再补一遍，落定后不会翻倍');
  assert.equal(state.liveTurn.tokens, 23000, '本轮当前显示的是同一请求的真实合计');
  assert.equal(state.turns[0].tokens, 23000);
  assert.equal(state.models[0].tokens, 23000, '模型行同样只计一份');
  assert.equal(state.models[0].apiCalls, 4);
});
