'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { executeTask, validateTask } = require('../automation.js');
const failure = require('../automation-failure.js');

const scriptsDir = path.join(__dirname, '..');
function readSource(name) {
  return fs.readFileSync(path.join(scriptsDir, name), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');

function taskWithSteps(steps) {
  return validateTask({
    schemaVersion: 3,
    id: 'failure-stage-test',
    name: '失败阶段测试',
    enabled: true,
    trigger: { type: 'manual' },
    steps,
    onSuccess: [],
    onFailure: [],
  });
}

test('失败阶段按操作归类并保留内层阶段', () => {
  assert.equal(failure.stageForOperation('session.create'), 'prepare_session');
  assert.equal(failure.stageForOperation('session.send'), 'prepare_session');
  assert.equal(failure.stageForOperation('session.wait'), 'model_call');
  assert.equal(failure.stageForOperation('session.waitReply'), 'model_call');
  assert.equal(failure.stageForOperation('logic.assert'), 'execute_task');
  assert.equal(failure.stageForOperation('http.request'), 'execute_task');
  assert.equal(failure.stageLabel('model_call'), '调用模型');
  const original = new Error('inner');
  failure.tagFailureStage(original, 'model_call');
  failure.tagFailureStage(original, 'execute_task');
  assert.equal(failure.failureStageOf(original), 'model_call', '外层不能覆盖内层已标记的阶段');
  assert.equal(Object.keys(original).includes('automationStage'), false, '附加阶段不污染错误序列化');
});

test('可读原因只给一句话，识别模型通道、无输出、网络与超时，保留未知错误首行', () => {
  assert.equal(
    failure.readableFailureReason(new Error('[ConversationProviderRouter] incomplete provider list')),
    '模型通道返回不完整 请检查模型配置或稍后重试'
  );
  assert.equal(
    failure.readableFailureReason(new Error('Automation run finished without output'), { stage: 'execute_task' }),
    '任务执行完成但没有输出内容 请展开日志查看'
  );
  assert.match(failure.readableFailureReason(new Error('fetch failed ECONNRESET\nsecond line')), /网络连接失败/);
  assert.match(failure.readableFailureReason(new Error('账号的会话回复等待超时')), /等待超时/);
  assert.match(failure.readableFailureReason(new Error('未确认会话发送回执 请检查客户端 不会自动重发')), /会话创建或发送失败/);
  assert.match(failure.readableFailureReason(new Error('HTTP 429 Too Many Requests')), /请求过于频繁/);
  assert.match(failure.readableFailureReason(new Error('HTTP 401 Unauthorized')), /登录状态失效/);
  assert.equal(failure.firstErrorLine('Error: 第一行错误\n第二行细节'), '第一行错误');
  assert.equal(failure.readableFailureReason({ message: '未知错误第一行\n第二行' }), '未知错误第一行');
  assert.equal(failure.readableFailureReason({ message: '' }, { stage: 'prepare_session' }), '准备会话失败 请检查客户端后重试');
  assert.equal(failure.failureStageOf({ message: '[ConversationProviderRouter] incomplete provider list' }), 'model_call');
});

test('executeTask 在失败错误上标注来源阶段，原始错误信息不变', async () => {
  const modelError = new Error('[ConversationProviderRouter] incomplete provider list');
  await assert.rejects(
    executeTask(taskWithSteps([{ op: 'logic.sequence', steps: [{ op: 'session.wait', receipt: 'x', timeoutMs: 1000 }] }]), {
      sessionAction: async () => { throw modelError; },
    }),
    (error) => {
      assert.equal(error, modelError, '不能替换原始错误对象');
      assert.equal(error.message, '[ConversationProviderRouter] incomplete provider list');
      assert.equal(error.automationStage, 'model_call');
      return true;
    }
  );
  await assert.rejects(
    executeTask(taskWithSteps([{ op: 'session.create', message: '你好' }]), {
      sessionAction: async () => { throw new Error('未确认会话发送回执 请检查客户端 不会自动重发'); },
    }),
    (error) => {
      assert.equal(error.automationStage, 'prepare_session');
      return true;
    }
  );
  await assert.rejects(
    executeTask(taskWithSteps([{ op: 'logic.assert', condition: { left: false, operator: 'truthy' }, message: '条件不满足' }]), {}),
    (error) => {
      assert.equal(error.automationStage, 'execute_task');
      assert.equal(error.message, '条件不满足');
      return true;
    }
  );
});

test('运行记录保存原始错误与失败阶段、可读原因，列表签名包含新字段', () => {
  const publicRun = daemonSource.match(/function automationPublicRun\(run\) \{[\s\S]*?\n\}/);
  assert.ok(publicRun, '缺少 automationPublicRun');
  assert.match(publicRun[0], /error: run\.error \|\| ''/, '原始错误必须保留');
  assert.match(publicRun[0], /failureStage: run\.failureStage \|\| ''/);
  assert.match(publicRun[0], /failureReason: run\.failureReason \|\| ''/);
  const catchAt = daemonSource.indexOf("run.error = run.superseded ? '页面已切换 重新检测新页面'");
  assert.ok(catchAt > 0, '找不到运行失败收尾');
  const catchBlock = daemonSource.slice(catchAt, catchAt + 1400);
  assert.match(catchBlock, /automationFailure\.failureStageOf\(reasonSource, 'execute_task'\)/);
  assert.match(catchBlock, /automationFailure\.readableFailureReason\(reasonSource, \{ stage: run\.failureStage \}\)/);
  assert.match(catchBlock, /appendRunLog\(run\.error\)/, '原始错误仍要写进运行日志');
  assert.match(daemonSource, /automationStateSignature[\s\S]{0,1400}run\.failureStage, run\.failureReason/);
  assert.match(daemonSource, /panelPrepare[\s\S]{0,900}tagFailureStage\(error, 'prepare_session'\)/, '准备阶段错误要标注准备会话');
});

test('自动化行展示失败阶段与可读原因，连续失败两次给出标记，日志弹窗同样展示', () => {
  const start = injectSource.indexOf('      function failureStageLabel(stage) {');
  const end = injectSource.indexOf('      function selectedIds() {', start);
  assert.ok(start > 0 && end > start, '找不到失败展示辅助函数');
  const sandbox = { automationState: { runs: [] } };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__api = { failureStageLabel, runFailureInfo, consecutiveFailureCount };', sandbox);
  const api = sandbox.__api;
  assert.deepEqual(JSON.parse(JSON.stringify(api.runFailureInfo({
    status: 'failed', failureStage: 'model_call', failureReason: '模型通道返回不完整 请检查模型配置或稍后重试',
  }))), { stage: '调用模型', reason: '模型通道返回不完整 请检查模型配置或稍后重试' });
  assert.deepEqual(JSON.parse(JSON.stringify(api.runFailureInfo({
    status: 'failed', error: '第一行错误\n第二行细节',
  }))), { stage: '', reason: '第一行错误' });
  assert.equal(api.runFailureInfo({ status: 'success', failureReason: '不应出现' }), null);
  sandbox.automationState.runs = [
    { taskId: 'a', status: 'failed', startedAt: 300 },
    { taskId: 'a', status: 'failed', startedAt: 200 },
    { taskId: 'a', status: 'success', startedAt: 100 },
    { taskId: 'a', status: 'failed', startedAt: 50 },
    { taskId: 'b', status: 'failed', startedAt: 400 },
  ];
  assert.equal(api.consecutiveFailureCount('a'), 2);
  assert.equal(api.consecutiveFailureCount('b'), 1, '只有一次失败不算连续失败');
  assert.match(injectSource, /class="wbs-auto-fail-line"/);
  assert.match(injectSource, /class="wbs-auto-fail-chip"/);
  assert.match(injectSource, /streak >= 2/);
  assert.match(injectSource, /wbs-auto-log-fail/);
  assert.match(injectSource, /run\.failureStage, run\.failureReason/, '列表签名要包含失败字段');
  for (const key of [
    '失败阶段 ', '准备会话', '调用模型', '执行任务', '连续失败 {n} 次',
    '模型通道返回不完整 请检查模型配置或稍后重试',
    '任务执行完成但没有输出内容 请展开日志查看',
  ]) {
    assert.ok(injectSource.includes("'" + key + "'"), '缺少英文词条: ' + key);
  }
});
