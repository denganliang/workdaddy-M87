'use strict';

// #60 自动化会话保留与空壳会话清理的回归。
//
// 两部分：
//   1. 纯逻辑（保留档位、记录去重、保留最近 N 次、空壳判定）用真实临时目录跑；
//   2. 接线（daemon 记录 session.create 回执、运行结束收敛、两个接口、面板控件）
//      用源码锚点断言，避免「函数存在但没人调用」的假覆盖。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const retention = require('../automation-session-retention.js');

const scriptsDir = path.join(__dirname, '..');
function readSource(name) {
  return fs.readFileSync(path.join(scriptsDir, name), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-retention-'));
}

test('保留档位只接受 0-5 的整数，缺省保留 1 次', () => {
  assert.equal(retention.normalizeKeep(0), 0);
  assert.equal(retention.normalizeKeep('0'), 0, '明确写出的字符串 0 才视为全部清理');
  assert.equal(retention.normalizeKeep(5), 5);
  assert.equal(retention.normalizeKeep(9), 5, '超过上限按上限收');
  assert.equal(retention.normalizeKeep(-3), 0, '负数按 0 收');
  assert.equal(retention.normalizeKeep(2.4), 2);
  assert.equal(retention.normalizeKeep('3'), 3);
  assert.equal(retention.normalizeKeep('abc'), retention.DEFAULT_KEEP);
  // null / 空串 / 布尔值经 Number() 会静默变成 0（全部清理），必须回落到缺省值。
  assert.equal(retention.normalizeKeep(undefined), retention.DEFAULT_KEEP);
  assert.equal(retention.normalizeKeep(null), retention.DEFAULT_KEEP);
  assert.equal(retention.normalizeKeep(''), retention.DEFAULT_KEEP);
  assert.equal(retention.normalizeKeep('   '), retention.DEFAULT_KEEP);
  assert.equal(retention.normalizeKeep(false), retention.DEFAULT_KEEP);
  assert.equal(retention.normalizeKeep(true), retention.DEFAULT_KEEP);
  assert.deepEqual(retention.normalizeSettings({ keep: null }), { enabled: false, keep: retention.DEFAULT_KEEP });
  assert.deepEqual(retention.normalizeSettings({ keep: false }), { enabled: false, keep: retention.DEFAULT_KEEP });
  assert.deepEqual(retention.normalizeSettings({ keep: '0' }), { enabled: false, keep: 0 });
});

test('设置缺省为关闭，读写往返保留开关与档位', () => {
  const dir = tempDir();
  assert.deepEqual(retention.readSettings(dir), { enabled: false, keep: retention.DEFAULT_KEEP });
  retention.writeSettings(dir, { enabled: true, keep: 4 });
  assert.deepEqual(retention.readSettings(dir), { enabled: true, keep: 4 });
  // 坏文件回落到缺省，不能让面板整块读不出来。
  fs.writeFileSync(path.join(dir, 'automation-session-retention.json'), '{oops');
  assert.deepEqual(retention.readSettings(dir), { enabled: false, keep: retention.DEFAULT_KEEP });
});

test('记录同一会话只留最新一条，并按时间排序', () => {
  const dir = tempDir();
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's1', at: 1000 });
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's2', at: 2000 });
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's1', at: 3000 });
  const tracking = retention.readTracking(dir);
  const list = tracking.sessions['task-a'];
  assert.deepEqual(list.map(item => item.sessionId), ['s2', 's1']);
  assert.equal(list[1].at, 3000, '重复记录以最新时间为准');
});

test('保留最近 N 次只丢弃更早的，0 次只清成功且非最近一次的旧会话', () => {
  const entries = [
    { sessionId: 's1', status: 'success', at: 1000 },
    { sessionId: 's2', status: 'success', at: 2000 },
    { sessionId: 's3', status: 'success', at: 3000 },
  ];
  assert.deepEqual(retention.planPrune(entries, 2), { drop: ['s1'], kept: ['s2', 's3'] });
  assert.deepEqual(retention.planPrune(entries, 0), { drop: ['s1', 's2'], kept: ['s3'] }, '保留 0 次时最近一次仍要保留');
  assert.deepEqual(retention.planPrune(entries, 5), { drop: [], kept: ['s1', 's2', 's3'] });
});

test('运行中与最近 5 条失败会话受保护，不占保留配额', () => {
  const entries = [
    { sessionId: 'ok1', status: 'success', at: 1000 },
    { sessionId: 'run', status: 'running', at: 2000 },
    { sessionId: 'fail1', status: 'failed', at: 3000 },
    { sessionId: 'cancel1', status: 'cancelled', at: 4000 },
    { sessionId: 'ok2', status: 'success', at: 5000 },
    { sessionId: 'ok3', status: 'success', at: 6000 },
  ];
  const plan = retention.planPrune(entries, 1);
  assert.deepEqual(plan.drop, ['ok1', 'ok2'], '只保留最近 1 次成功的旧会话');
  assert.deepEqual(plan.kept, ['run', 'fail1', 'cancel1', 'ok3'], '运行中、失败、停止与最近一次成功都留下');
  const zero = retention.planPrune(entries, 0);
  assert.deepEqual(zero.drop, ['ok1', 'ok2'], '0 次仍保留运行中、失败、停止与最近一次');
  assert.deepEqual(zero.kept, ['run', 'fail1', 'cancel1', 'ok3']);

  const seven = Array.from({ length: 7 }, (_, index) => ({ sessionId: 'f' + index, status: 'failed', at: 1000 + index }));
  const capped = retention.planPrune(seven, 3);
  assert.deepEqual(capped.drop, ['f0', 'f1'], '失败会话最多保护最近 5 条，更早的清理');
  assert.equal(capped.kept.length, 5);
});

test('运行结束后回写会话状态，重启时把遗留运行中记录收敛为失败', () => {
  const dir = tempDir();
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's1', runId: 'run1', status: 'running', at: 1000 });
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's2', runId: 'run2', status: 'running', at: 2000 });
  assert.equal(retention.readTracking(dir).sessions['task-a'][0].status, 'running');
  assert.deepEqual(retention.markRunResult(dir, { taskId: 'task-a', runId: 'run1', status: 'failed' }), { updated: 1 });
  assert.equal(retention.readTracking(dir).sessions['task-a'][0].status, 'failed');
  assert.equal(retention.readTracking(dir).sessions['task-a'][1].status, 'running', '未结束的运行保持 running');
  assert.deepEqual(retention.reconcileRunning(dir), { updated: 1 });
  assert.equal(retention.readTracking(dir).sessions['task-a'][1].status, 'failed', '重启后遗留运行中记录按失败保护');
  assert.equal(retention.markRunResult(dir, { taskId: 'task-a', runId: 'run1', status: 'running' }).updated, 0,
    '运行中不是终态，不能被回写成 running');
});

test('每个任务各自计算保留次数，互不连带', () => {
  const dir = tempDir();
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 'a1', at: 1000 });
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 'a2', at: 2000 });
  retention.recordSession(dir, { taskId: 'task-b', sessionId: 'b1', at: 1000 });
  const plans = retention.planAllPrune(retention.readTracking(dir), 1);
  assert.deepEqual(plans, [{ taskId: 'task-a', drop: ['a1'] }]);
});

test('清理成功后记录一起摘掉，不会重复处理', () => {
  const dir = tempDir();
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's1', at: 1000 });
  retention.recordSession(dir, { taskId: 'task-a', sessionId: 's2', at: 2000 });
  retention.forgetSessions(dir, 'task-a', ['s1']);
  assert.deepEqual(retention.readTracking(dir).sessions['task-a'].map(item => item.sessionId), ['s2']);
  retention.forgetSessions(dir, 'task-a', ['s2']);
  assert.equal(retention.readTracking(dir).sessions['task-a'], undefined, '清空后不留空数组');
});

test('记录有上限，长期运行的任务不会把文件越写越大', () => {
  const dir = tempDir();
  for (let index = 0; index < 70; index++) {
    retention.recordSession(dir, { taskId: 'task-a', sessionId: 's' + index, at: 1000 + index });
  }
  const list = retention.readTracking(dir).sessions['task-a'];
  assert.equal(list.length, 60);
  assert.equal(list[list.length - 1].sessionId, 's69', '保留最新的记录');
});

test('转录文本按实际消息行判定，忽略空行与 session-meta 行', () => {
  assert.equal(retention.classifyTranscriptText(''), 'empty');
  assert.equal(retention.classifyTranscriptText('  \n\r\n'), 'empty');
  assert.equal(retention.classifyTranscriptText('{"type":"session-meta","id":"s1"}\n'), 'empty');
  assert.equal(retention.classifyTranscriptText('\n{"type":"session-meta"}\n\n'), 'empty');
  assert.equal(retention.classifyTranscriptText('{"type":"user","content":"hi"}\n'), 'content');
  assert.equal(retention.classifyTranscriptText('{"type":"session-meta"}\n{"type":"assistant"}\n'), 'content');
  assert.equal(retention.classifyTranscriptText('not-json\n'), 'content', '解析不了的行也算剩余行，宁可留着');
  assert.equal(retention.classifyTranscriptText(null), 'unreadable');
  assert.equal(retention.classifyTranscriptText(undefined), 'unreadable');
});

test('空壳会话必须无标题、无实际消息、创建超过 24 小时且未删除', () => {
  const hour = 60 * 60 * 1000;
  const now = 30 * hour;
  const base = { id: 's1', title: '', custom_title: '', created_at: now - 25 * hour, updated_at: now - 25 * hour, is_background_automation: 0, deleted_at: null };
  assert.equal(retention.isEmptyShellSession(base, 'empty', now), true);
  assert.equal(retention.isEmptyShellSession(base, 'unreadable', now), false, '读不出内容时不能当成空会话');
  assert.equal(retention.isEmptyShellSession(base, 'content', now), false);
  assert.equal(retention.isEmptyShellSession(base, 'missing', now), false, '缺失状态由调用方归一为 empty 后再判定');
  assert.equal(retention.isEmptyShellSession({ ...base, title: '帮我查天气' }, 'empty', now), false);
  assert.equal(retention.isEmptyShellSession({ ...base, custom_title: '重命名过' }, 'empty', now), false);
  assert.equal(retention.isEmptyShellSession({ ...base, is_background_automation: 1 }, 'empty', now), false);
  assert.equal(retention.isEmptyShellSession({ ...base, deleted_at: 123 }, 'empty', now), false);
  const young = { ...base, created_at: now - 23 * hour, updated_at: now - 23 * hour };
  assert.equal(retention.isEmptyShellSession(young, 'empty', now), false, '创建不到 24 小时不参与清理');
  assert.equal(retention.SHELL_MIN_AGE_MS, 24 * hour);
});

test('软删的会话登记进回收站账本，满 7 天才永久删除', () => {
  const dir = tempDir();
  const day = 24 * 60 * 60 * 1000;
  retention.recordPruned(dir, ['s1', 's2'], 1000);
  retention.recordPruned(dir, ['s1'], 2000);
  assert.equal(retention.readTracking(dir).retired.length, 2, '重复登记不产生第二条');
  assert.deepEqual(retention.planRetiredPurge(retention.readTracking(dir), 1000 + day), [], '未满 7 天不动');
  assert.deepEqual(
    retention.planRetiredPurge(retention.readTracking(dir), 1000 + retention.RETIRED_KEEP_MS),
    ['s1', 's2'],
    '满 7 天的进入永久删除队列'
  );
  retention.forgetRetired(dir, ['s1']);
  assert.deepEqual(retention.readTracking(dir).retired.map(item => item.sessionId), ['s2']);
  assert.equal(retention.RETIRED_KEEP_MS, 7 * day);
});

test('daemon 会定期把回收站里的自动化会话永久删除', () => {
  assert.match(daemonSource, /async function purgeRetiredAutomationSessions/, '缺少回收站到期清理');
  assert.match(daemonSource, /automationSessionRetention\.planRetiredPurge/, '清理必须按账本时间判断是否到期');
  assert.match(daemonSource, /DELETE FROM sessions WHERE id IN/, '到期后要真正删行，不能只写 deleted_at');
  assert.match(daemonSource, /deleteSessionFiles\(PROFILE\.dataRoot, id\)|codeBuddyFiles\.remove\(id\)/, '到期后要删消息文件');
  assert.match(daemonSource, /automationRetiredPurgeTimer = setInterval/, '要有周期清理定时器');
  assert.match(daemonSource, /automationRetiredPurgeStartup = setTimeout/, '启动后也要跑一次');
  assert.match(daemonSource, /recordPruned\(DATA_DIR, result\.ids/, '单任务软删后要登记账本');
  assert.match(daemonSource, /recordPruned\(DATA_DIR, all\.ids/, '批量收敛后要登记账本');
  assert.match(daemonSource, /\/api\/sessions\/cleanup-empty[\s\S]{0,6000}recordPruned\(DATA_DIR, result\.ids/, '空壳清理同样要进账本');
});

test('CodeDaddy 没有回收站时改为直接删除，不登记 7 天账本', () => {
  // 该产品的会话表没有 deleted_at，套用软删会每轮报错；必须走与面板删除同一条路径。
  assert.match(daemonSource, /PROFILE\.capabilities\.automationRecycleBin === false\) \{[\s\S]{0,300}deleteSessionCopies\(targetIds, verified/, 'CodeDaddy 要直接删除');
  assert.match(daemonSource, /hard: true/, '直接删除要标记 hard，避免登记回收站账本');
  assert.match(daemonSource, /!result\.hard\) \{[\s\S]{0,160}recordPruned/, '直接删除不登记账本');
  assert.match(daemonSource, /async function purgeRetiredAutomationSessions\(reason\) \{[\s\S]{0,160}PROFILE\.capabilities\.automationRecycleBin === false\) return \{ purged: 0 \}/, 'CodeDaddy 不需要回收站到期清理');
  // 界面文案按产品区分：没有回收站的产品不能写「7 天后永久删除」。
  assert.match(injectSource, /retentionIsCodeDaddy[\s\S]{0,220}该客户端没有回收站/, 'CodeDaddy 的提示要说明直接删除');
  assert.match(injectSource, /删除后无法恢复/, 'CodeDaddy 的清理确认要说明不可恢复');
});

test('回收站永久删除跳过归属不明的会话并继续，不把它加入级联', () => {
  const block = daemonSource.slice(
    daemonSource.indexOf('async function purgeSoftDeletedSessions'),
    daemonSource.indexOf('async function purgeSoftDeletedSessions') + 1600
  );
  assert.match(block, /跳过归属不明的回收站会话[\s\S]{0,160}?continue;/, '校验失败必须 continue，不能继续级联删除');
});

test('daemon 在发送回执后记录会话，并在运行结束时按档位收敛', () => {
  const at = daemonSource.indexOf("lastReceipt = {ok:true,accountUid");
  assert.ok(at > 0, '找不到会话发送回执');
  const block = daemonSource.slice(at, at + 1400);
  assert.match(block, /automationSessionRetention\.recordSession\(DATA_DIR/, '发送回执后必须登记会话');
  assert.match(block, /taskId: task\.id/, '按任务记录');
  assert.match(block, /sessionId: snapshot\.conversationId/, '记录新建会话的 id');
  const finishAt = daemonSource.indexOf("runNotifier.cleanup(); } finally { releaseRenderer();");
  assert.ok(finishAt > 0, '找不到运行收尾');
  const beforeFinish = daemonSource.slice(Math.max(0, finishAt - 1200), finishAt);
  assert.match(beforeFinish, /pruneAutomationSessionsForTask\(task\.id/, '运行结束必须按档位清理');
});

test('daemon 提供保留设置与空壳清理两个接口，并与切号互斥', () => {
  assert.match(daemonSource, /p === '\/api\/automations\/session-retention'/, '缺少保留设置接口');
  assert.match(daemonSource, /p === '\/api\/sessions\/cleanup-empty'/, '缺少空壳会话清理接口');
  const pruneAt = daemonSource.indexOf('async function pruneAutomationSessionsForTask');
  assert.ok(pruneAt > 0, '缺少按任务清理的实现');
  const pruneBlock = daemonSource.slice(pruneAt, pruneAt + 900);
  assert.match(pruneBlock, /withSessionSwitchGate/, '清理必须走切号互斥');
  const softAt = daemonSource.indexOf('async function softDeleteAutomationSessions');
  assert.ok(softAt > 0, '缺少软删实现');
  const softBlock = daemonSource.slice(softAt, softAt + 2600);
  assert.match(softBlock, /recordSessionDeletion\(DATA_DIR, verified, \{ preserveMembers: true, excludeLineageMembers: true \}\)/, '软删要写删除排除，防止切号复制回来');
  assert.match(softBlock, /UPDATE sessions SET deleted_at = \?/, '只写 deleted_at，不硬删');
  assert.doesNotMatch(softBlock, /DELETE FROM sessions/, '保留设置触发的清理不能硬删会话行');
  assert.match(daemonSource, /function findShellSessionIds/, '缺少空壳会话判定入口');
  const findAt = daemonSource.indexOf('function findShellSessionIds');
  const findBlock = daemonSource.slice(findAt, findAt + 900);
  assert.match(findBlock, /buildTranscriptFileIndex\(PROFILE\.dataRoot\)/, '按当前产品数据根建转录索引');
  assert.match(findBlock, /sessionTranscriptState\(id, transcriptIndex\)/, '只对候选读取转录内容判定');
  assert.match(findBlock, /isEmptyShellSession\(row, state, now\)/, '空壳判定必须用副作用为零的纯函数');
  assert.match(findBlock, /partial[\s\S]{0,160}unreadable/, '索引不完整时不能把未索引会话当成空壳');
  const stateAt = daemonSource.indexOf('async function sessionTranscriptState');
  const stateBlock = daemonSource.slice(stateAt, stateAt + 2000);
  assert.match(stateBlock, /transcriptFileState\(file\)/, '逐文件读取实际消息行');
  assert.match(stateBlock, /legacy-message/, 'CodeDaddy 旧版实际消息在 messages 文件');
  assert.match(stateBlock, /registered === false[\s\S]{0,80}unreadable/, '无法定位旧版会话时按读不出保留');
  assert.match(daemonSource, /markRunResult\(DATA_DIR, \{ taskId: task\.id, runId: id, status: run\.status \}\)/, '运行结束回写会话状态');
  assert.match(daemonSource, /reconcileRunning\(DATA_DIR\)/, '启动时把遗留运行中记录收敛为失败');
});

test('自动化面板有保留档位下拉与清理空壳会话按钮，且文案有英文译文', () => {
  assert.match(injectSource, /id="wbs-auto-retention-select"/, '缺少保留档位下拉');
  assert.match(injectSource, /id="wbs-auto-clean-empty"/, '缺少清理空壳会话按钮');
  for (const value of ['off', '0', '1', '2', '3', '4', '5']) {
    assert.match(injectSource, new RegExp('<option value="' + value + '">'), '缺少档位选项 ' + value);
  }
  assert.match(injectSource, /api\('\/api\/automations\/session-retention'\)/, '面板必须读取当前档位');
  assert.match(injectSource, /api\('\/api\/sessions\/cleanup-empty', \{/, '面板必须调用清理接口');
  // i18n：静态文案逐条有英文，避免英文界面回落到中文。
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsTranslateString');
  assert.ok(start > 0 && end > start, '找不到词典');
  const dictionary = injectSource.slice(start, end);
  for (const key of [
    '自动化会话', '自动化会话保留次数', '不自动清理', '清理空壳会话',
    '只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后先进入回收站 7 天后永久删除',
    '只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后无法恢复',
    '清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话',
  ]) {
    assert.ok(dictionary.includes("'" + key + "'"), '缺少 i18n 文案: ' + key);
  }
  // 界面必须说清软删不是终点：留在回收站 7 天后永久删除，否则用户会以为会一直占空间。
  assert.match(injectSource, /7 天后永久删除/, '保留档位提示要说明回收站保留期限');
  assert.match(dictionary, /移到回收站 7 天后永久删除/, '英文文案同样要写清保留期限');
  assert.match(dictionary, /保留 0 次时只清理成功且非最近一次的旧会话/, '0 次档位要有英文说明');
  assert.match(dictionary, /失败会话最多保留最近 5 条/, '失败保护要有英文说明');
});

// 把 /api/sessions/cleanup-empty 的处理器原样放进沙箱，验证只读预览与真实清理分叉。
function cleanupEmptySandbox(rows) {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/sessions/cleanup-empty') {");
  const end = daemonSource.indexOf("\n  }\n  // 永久清理官方客户端已软删除的会话", start);
  assert.ok(start > 0 && end > start, 'cleanup-empty 处理器必须可定位');
  const block = daemonSource.slice(start, end + 4);
  const responses = [];
  const calls = { softDelete: [], recordPruned: [], gate: 0, refresh: 0, search: 0 };
  const sandbox = {
    DATA_DIR: '/tmp/fake-data-dir',
    json: (res, code, obj) => { responses.push({ code, obj }); res.code = code; res.body = obj; },
    log: () => {},
    assertAccountSwitchIdle: async () => { calls.gate += 1; return () => {}; },
    sqliteQuery: async () => rows,
    findShellSessionIds: async (candidates) => candidates.filter((row) => row._shell === true).map((row) => row.id),
    softDeleteAutomationSessions: async (ids, reason) => {
      calls.softDelete.push({ ids: ids.slice(), reason });
      return { deleted: ids.length, ids: ids.slice(), hard: false };
    },
    automationSessionRetention: { recordPruned: (...args) => calls.recordPruned.push(args) },
    refreshWorkBuddySessionList: async () => { calls.refresh += 1; },
    SESSION_SEARCH: { initialize: async () => { calls.search += 1; } },
    currentAccount: () => ({ uid: 'uid-a' }),
  };
  vm.createContext(sandbox);
  vm.runInContext('this.handle = function (req, res, p, readBody) {' + block + '\n};', sandbox);
  return {
    calls,
    run: (body) => {
      const res = {};
      return sandbox.handle({ method: 'POST' }, res, '/api/sessions/cleanup-empty', async () => body)
        .then(() => responses[responses.length - 1] || { code: res.code, obj: res.body });
    },
  };
}

test('清理空壳会话：预览列出待清理条目，不占切号锁也不软删', async () => {
  const rows = [
    { id: 'sess-1', user_id: 'uid-a', title: '', custom_title: '', created_at: 1000, updated_at: 1100, _shell: true },
    { id: 'sess-2', user_id: 'uid-b', title: '有标题', custom_title: '', created_at: 900, updated_at: 950, _shell: false },
    { id: 'sess-3', user_id: 'uid-c', title: '', custom_title: '', created_at: 800, updated_at: 850, _shell: true },
  ];
  const box = cleanupEmptySandbox(rows);
  const refused = await box.run({});
  assert.equal(refused.code, 400, '没有预览也没有确认时必须拒绝');

  const preview = await box.run({ preview: true });
  assert.equal(preview.code, 200);
  assert.equal(preview.obj.preview, true);
  assert.equal(preview.obj.scanned, 3);
  assert.equal(preview.obj.total, 2);
  assert.equal(preview.obj.items.length, 2);
  assert.deepEqual(preview.obj.items.map((item) => item.id), ['sess-1', 'sess-3']);
  assert.equal(preview.obj.items[0].userId, 'uid-a');
  assert.equal(preview.obj.items[0].createdAt, 1000);
  assert.equal(preview.obj.items[0].updatedAt, 1100);
  assert.equal(preview.obj.listTruncated, false);
  assert.equal(preview.obj.hasMore, false);
  assert.equal(box.calls.gate, 0, '只读预览不应占用切号互斥锁');
  assert.equal(box.calls.softDelete.length, 0, '预览不能执行软删');
  assert.equal(box.calls.recordPruned.length, 0);
});

test('清理空壳会话：预览最多列出 100 条并标注截断，确认后才真正清理', async () => {
  const many = Array.from({ length: 101 }, (_, index) => ({
    id: 'sess-' + String(index).padStart(3, '0'), user_id: 'uid-a', title: '', custom_title: '', created_at: index + 1, updated_at: index + 2, _shell: true,
  }));
  const box = cleanupEmptySandbox(many);
  const preview = await box.run({ preview: true });
  assert.equal(preview.code, 200);
  assert.equal(preview.obj.total, 101);
  assert.equal(preview.obj.items.length, 100);
  assert.equal(preview.obj.listTruncated, true);
  assert.equal(box.calls.softDelete.length, 0);

  const confirmed = await box.run({ confirm: true });
  assert.equal(confirmed.code, 200);
  assert.equal(confirmed.obj.deleted, 101);
  assert.equal(box.calls.gate, 1, '真实清理必须与切号互斥');
  assert.equal(box.calls.softDelete.length, 1);
  assert.equal(box.calls.softDelete[0].reason, '清理空壳会话');
  assert.equal(box.calls.recordPruned.length, 1, '真实清理要登记回收站账本');
});

// 把 /api/automations/logs/clear 的处理器放进沙箱验证预览分支。
function logsClearSandbox(entries) {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/automations/logs/clear') {");
  const end = daemonSource.indexOf("\n  }\n\n  if (req.method === 'POST' && p === '/api/automations') {", start);
  assert.ok(start > 0 && end > start, 'logs/clear 处理器必须可定位');
  const block = daemonSource.slice(start, end + 4);
  const runs = new Map(entries);
  const responses = [];
  const sandbox = {
    automationRuns: runs,
    json: (res, code, obj) => { responses.push({ code, obj }); res.code = code; res.body = obj; },
  };
  vm.createContext(sandbox);
  vm.runInContext('this.handle = function (req, res, p, readBody) {' + block + '\n};', sandbox);
  return {
    runs,
    run: (body) => {
      const res = {};
      return sandbox.handle({ method: 'POST' }, res, '/api/automations/logs/clear', async () => body)
        .then(() => responses[responses.length - 1] || { code: res.code, obj: res.body });
    },
  };
}

test('清除运行日志：预览只列出已结束记录，确认后只清掉它们', async () => {
  const entries = [
    ['run-1', { taskId: 'task-a', status: 'running', startedAt: 300, finishedAt: 0, logs: [{}] }],
    ['run-2', { taskId: 'task-a', status: 'success', startedAt: 100, finishedAt: 150, logs: [{}, {}, {}] }],
    ['run-3', { taskId: 'task-a', status: 'failed', startedAt: 200, finishedAt: 250, logs: [{}] }],
    ['run-4', { taskId: 'task-b', status: 'success', startedAt: 50, finishedAt: 60, logs: [] }],
    ['run-5', { taskId: 'task-a', status: 'cancelled', startedAt: 150, finishedAt: 0, logs: [] }],
  ];
  const box = logsClearSandbox(entries);
  const preview = await box.run({ taskId: 'task-a', preview: true });
  assert.equal(preview.code, 200);
  assert.equal(preview.obj.preview, true);
  assert.equal(preview.obj.total, 3);
  assert.deepEqual(Array.from(preview.obj.items, (item) => item.runId), ['run-2', 'run-5', 'run-3'], '按开始时间排序且不含运行中记录');
  assert.equal(preview.obj.items[0].logCount, 3);
  assert.equal(preview.obj.items[1].finishedAt, 0, '未记录结束时间要如实回传，不能伪造');
  assert.equal(box.runs.size, 5, '预览不能删除任何记录');

  const cleared = await box.run({ taskId: 'task-a' });
  assert.equal(cleared.code, 200);
  assert.equal(cleared.obj.cleared, 3);
  assert.deepEqual(Array.from(box.runs.keys()).sort(), ['run-1', 'run-4']);
  assert.equal(box.runs.get('run-1').status, 'running', '运行中的记录必须保留');

  const empty = await logsClearSandbox([['only', { taskId: 'task-a', status: 'running', startedAt: 1, logs: [] }]]).run({ taskId: 'task-a', preview: true });
  assert.equal(empty.obj.total, 0);
  assert.equal(empty.obj.items.length, 0);
});

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function retentionUiSandbox(options = {}) {
  const calls = { api: [], toasts: [], confirms: [], refreshed: 0 };
  const select = { value: options.initial || 'off', disabled: false };
  const cleanBtn = { disabled: false };
  const automationState = { retentionValue: options.initial || 'off' };
  let apiImpl = () => Promise.resolve({ ok: true });
  const sandbox = {
    retentionSelect: select,
    cleanEmptyButton: cleanBtn,
    retentionBusy: false,
    retentionIsCodeDaddy: false,
    automationState: automationState,
    wbsCleanupTr: (value) => value,
    previewEnsureAccounts: () => Promise.resolve([{ uid: 'U1', nickname: '甲' }]),
    previewAccountLabel: (uid, accounts) => {
      const hit = accounts.find((item) => item.uid === uid);
      return hit ? hit.nickname : '未知账号';
    },
    wbsFormatListTime: (ms) => (ms ? '2026/12/01 10:00' : ''),
    wbsConfirm: (opts) => { calls.confirms.push(opts); },
    toast: (msg, isError) => calls.toasts.push({ msg: msg, isError: isError }),
    root: {},
    refreshSessionsSilently: () => { calls.refreshed += 1; },
    api: (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url: url, body: body });
      return apiImpl(url, body);
    },
    Promise, JSON, Error, Object, Number, String, Array,
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('      function applyRetentionState() {');
  const end = injectSource.indexOf("      if (retentionSelect) retentionSelect.addEventListener('change', saveAutomationRetention);", start);
  assert.ok(start > 0 && end > start, '自动化保留 UI 函数必须可定位');
  vm.runInContext(injectSource.slice(start, end), sandbox, { filename: 'inject-retention-ui.js' });
  sandbox.setApi = (fn) => { apiImpl = fn; };
  return { sandbox: sandbox, select: select, cleanBtn: cleanBtn, automationState: automationState, calls: calls };
}

test('自动化会话保留 UI：先预览再确认，取消恢复原档，确认后保存并清理', async () => {
  const h = retentionUiSandbox();
  h.sandbox.setApi((url, body) => {
    if (body && body.preview) {
      return Promise.resolve({
        ok: true,
        total: 12,
        items: [
          { id: 's1', userId: 'U1', updatedAt: 1764554400000, cascade: true },
          { id: 's2', userId: 'U1' },
        ],
      });
    }
    if (body && body.confirm) return Promise.resolve({ ok: true, pruned: 3 });
    return Promise.resolve({ ok: true });
  });
  h.select.value = '2';
  h.sandbox.saveAutomationRetention();
  assert.equal(h.sandbox.retentionBusy, true, '预览期间锁定控件');
  assert.equal(h.select.disabled, true);
  assert.equal(h.cleanBtn.disabled, true);
  await flush();
  assert.deepEqual(h.calls.api[0], {
    url: '/api/automations/session-retention',
    body: { enabled: true, keep: 2, preview: true },
  }, '先发只读预览');
  assert.equal(h.calls.confirms.length, 1);
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '调整自动化会话保留');
  assert.equal(confirm.okText, '清理并保存');
  assert.ok(confirm.lines.includes('自动化任务新建的会话只保留最近几次 更早的移到回收站 7 天后永久删除 最近一次与运行中的会话不自动清理 失败会话最多保留最近 5 条'));
  assert.ok(confirm.lines.includes('将清理 12 个旧会话'));
  assert.equal(confirm.list.length, 2);
  assert.equal(confirm.list[0].title, '自动化任务会话 s1');
  assert.match(confirm.list[0].sub, /所属账号 甲 修改于 2026\/12\/01 10:00 同源副本/);
  assert.equal(confirm.list[1].title, '自动化任务会话 s2');
  assert.equal(confirm.listMore, '仅列出前 2 个 共 12 个');
  assert.equal(h.calls.api.length, 1, '确认前不能提交保存');

  confirm.onCancel();
  assert.equal(h.select.value, 'off', '取消恢复原档位');
  assert.equal(h.sandbox.retentionBusy, false, '取消释放控件');
  assert.equal(h.select.disabled, false);
  assert.equal(h.cleanBtn.disabled, false);

  h.select.value = '2';
  h.sandbox.saveAutomationRetention();
  await flush();
  assert.equal(h.calls.confirms.length, 2);
  const confirmPromise = h.calls.confirms[1].onConfirm();
  assert.ok(confirmPromise && typeof confirmPromise.then === 'function', '确认回调返回保存 Promise，确认框等控件恢复后再归还焦点');
  await confirmPromise;
  await flush();
  assert.deepEqual(h.calls.api[1], {
    url: '/api/automations/session-retention',
    body: { enabled: true, keep: 2, preview: true },
  });
  assert.deepEqual(h.calls.api[2], {
    url: '/api/automations/session-retention',
    body: { enabled: true, keep: 2, confirm: true },
  });
  assert.equal(h.automationState.retentionValue, '2');
  assert.equal(h.sandbox.retentionBusy, false);
  assert.equal(h.select.disabled, false);
  assert.equal(h.calls.toasts[0].msg, '自动化会话保留最近 2 次');
  assert.equal(h.calls.toasts[1].msg, '已清理 3 个旧会话');
  assert.equal(h.calls.refreshed, 1);
});

test('自动化会话保留 UI：无待清理项直接保存，忙碌跳过与失败都给出明确状态', async () => {
  const direct = retentionUiSandbox();
  direct.sandbox.setApi((url, body) => {
    if (body && body.preview) return Promise.resolve({ ok: true, items: [], total: 0 });
    return Promise.resolve({ ok: true });
  });
  direct.select.value = '3';
  direct.sandbox.saveAutomationRetention();
  await flush();
  assert.equal(direct.calls.confirms.length, 0, '没有待清理项不弹确认');
  assert.deepEqual(direct.calls.api[0].body, { enabled: true, keep: 3, preview: true });
  assert.deepEqual(direct.calls.api[1].body, { enabled: true, keep: 3 }, '直接保存不带预览与确认字段');
  assert.equal(direct.calls.toasts[0].msg, '自动化会话保留最近 3 次');
  assert.equal(direct.automationState.retentionValue, '3');

  const busy = retentionUiSandbox();
  busy.sandbox.setApi((url, body) => {
    if (body && body.preview) return Promise.resolve({ ok: true, items: [{ id: 's1', userId: 'U1' }], total: 1 });
    return Promise.resolve({ ok: true, skipped: 'busy' });
  });
  busy.select.value = '2';
  busy.sandbox.saveAutomationRetention();
  await flush();
  busy.calls.confirms[0].onConfirm();
  await flush();
  assert.equal(busy.calls.toasts[0].msg, '自动化会话保留最近 2 次');
  assert.equal(busy.calls.toasts[1].msg, '当前正在切换账号或同步会话 设置已保存 稍后会自动清理');
  assert.equal(busy.calls.refreshed, 0);

  const failed = retentionUiSandbox();
  failed.sandbox.setApi(() => Promise.reject(new Error('网络断开')));
  failed.select.value = '2';
  failed.sandbox.saveAutomationRetention();
  await flush();
  assert.equal(failed.calls.confirms.length, 0);
  assert.equal(failed.select.value, 'off', '预览失败恢复原档位');
  assert.equal(failed.sandbox.retentionBusy, false);
  assert.equal(failed.calls.toasts.length, 1);
  assert.equal(failed.calls.toasts[0].isError, true);
  assert.match(failed.calls.toasts[0].msg, /^读取清理清单失败/);

  // 预览接口返回失败但没有错误详情：兜底用中性词，不能拼出“读取清理清单失败 读取清理清单失败”。
  const previewNoDetail = retentionUiSandbox();
  previewNoDetail.sandbox.setApi(() => Promise.resolve({ ok: false }));
  previewNoDetail.select.value = '2';
  previewNoDetail.sandbox.saveAutomationRetention();
  await flush();
  assert.equal(previewNoDetail.calls.toasts.length, 1);
  assert.equal(previewNoDetail.calls.toasts[0].msg, '读取清理清单失败 请稍后重试', '预览失败兜底不重复前缀');
  assert.equal((previewNoDetail.calls.toasts[0].msg.match(/读取清理清单失败/g) || []).length, 1);

  const saveFailed = retentionUiSandbox();
  saveFailed.sandbox.setApi((url, body) => {
    if (body && body.preview) return Promise.resolve({ ok: true, items: [{ id: 's1', userId: 'U1' }], total: 1 });
    return Promise.reject(new Error('网络断开'));
  });
  saveFailed.select.value = '2';
  saveFailed.sandbox.saveAutomationRetention();
  await flush();
  saveFailed.calls.confirms[0].onConfirm();
  await flush();
  assert.equal(saveFailed.select.value, 'off', '保存失败恢复原档位');
  assert.equal(saveFailed.sandbox.retentionBusy, false);
  assert.equal(saveFailed.calls.toasts[0].isError, true);
  assert.match(saveFailed.calls.toasts[0].msg, /^保存自动化会话保留设置失败/);

  // 保存接口返回失败但没有错误详情：兜底不能拼出“保存自动化会话保留设置失败 保存失败”。
  const saveNoDetail = retentionUiSandbox();
  saveNoDetail.sandbox.setApi((url, body) => {
    if (body && body.preview) return Promise.resolve({ ok: true, items: [{ id: 's1', userId: 'U1' }], total: 1 });
    return Promise.resolve({ ok: false });
  });
  saveNoDetail.select.value = '2';
  saveNoDetail.sandbox.saveAutomationRetention();
  await flush();
  await saveNoDetail.calls.confirms[0].onConfirm();
  await flush();
  assert.equal(saveNoDetail.calls.toasts.length, 1);
  assert.equal(saveNoDetail.calls.toasts[0].msg, '保存自动化会话保留设置失败 请稍后重试', '保存失败兜底不重复前缀');
  assert.equal((saveNoDetail.calls.toasts[0].msg.match(/保存自动化会话保留设置失败/g) || []).length, 1);

  const locked = retentionUiSandbox({ initial: '2' });
  locked.sandbox.retentionBusy = true;
  locked.automationState.retentionValue = '2';
  locked.select.value = '4';
  locked.sandbox.saveAutomationRetention();
  assert.equal(locked.select.value, '2', '忙碌时把下拉复位到已保存档位');
  assert.equal(locked.calls.api.length, 0, '忙碌时不发保存请求');
});

test('自绘确认框先执行回调恢复控件再归还焦点，异步确认等落定后聚焦', async () => {
  const start = injectSource.indexOf('    function wbsConfirm(opts) {');
  const end = injectSource.indexOf('    var alive = true;', start);
  assert.ok(start > 0 && end > start, 'wbsConfirm 必须可定位');
  const slice = injectSource.slice(start, end);
  assert.ok(slice.indexOf('o.onCancel()') > 0 && slice.indexOf('returnFocus.focus()') > slice.indexOf('o.onCancel()'),
    'finish 先执行取消回调恢复控件再归还焦点');

  const focusLog = [];
  const select = {
    disabled: false,
    isConnected: true,
    focus() { focusLog.push({ disabled: select.disabled }); },
  };
  const listeners = {};
  const makeButton = (act) => ({
    getAttribute(name) { return name === 'data-wbs-confirm' ? act : null; },
    focus() {},
  });
  const okBtn = makeButton('ok');
  const cancelBtn = makeButton('cancel');
  const mask = {
    innerHTML: '', className: '', removed: false,
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelector(selector) {
      if (selector === '[data-wbs-confirm="ok"]') return okBtn;
      if (selector === '[data-wbs-confirm="cancel"]') return cancelBtn;
      return null;
    },
    remove() { mask.removed = true; },
  };
  const document = {
    activeElement: select,
    body: { appendChild() {} },
    createElement() { return mask; },
    addEventListener() {},
    removeEventListener() {},
  };
  let pendingConfirm = null;
  const sandbox = {
    document,
    panel: null,
    root: { appendChild() {} },
    esc: (value) => String(value == null ? '' : value),
    applyI18n() {},
    onCancelCalls: 0,
    onConfirmCalls: 0,
  };
  sandbox.onCancel = () => { sandbox.onCancelCalls += 1; select.disabled = false; };
  vm.createContext(sandbox);
  vm.runInContext(slice + '\nthis.confirm = wbsConfirm;', sandbox);

  // 取消：回调里恢复 enabled 后，焦点才回到原控件。
  select.disabled = true;
  sandbox.confirm({ title: 't', onCancel: sandbox.onCancel });
  listeners.click({ target: cancelBtn });
  assert.equal(sandbox.onCancelCalls, 1);
  assert.deepEqual(focusLog, [{ disabled: false }], '取消后焦点落在已恢复可用的控件上');
  assert.equal(mask.removed, true);

  // 确认：回调返回 Promise（保存请求在飞），落定恢复控件后才归还焦点。
  focusLog.length = 0;
  select.disabled = true;
  sandbox.confirm({
    title: 't',
    onConfirm() {
      sandbox.onConfirmCalls += 1;
      return Promise.resolve().then(() => { select.disabled = false; });
    },
  });
  listeners.click({ target: okBtn });
  assert.equal(sandbox.onConfirmCalls, 1);
  assert.deepEqual(focusLog, [], '保存请求未落定前不把焦点塞给 disabled 控件');
  await flush();
  await flush();
  assert.deepEqual(focusLog, [{ disabled: false }], '异步确认落定并恢复控件后才归还焦点');
});

// 把 daemon 的转录判定函数放进沙箱，用真实临时文件验证 #68 的判定口径。
function transcriptStateSandbox(options = {}) {
  const start = daemonSource.indexOf('async function transcriptFileState(file) {');
  const end = daemonSource.indexOf('function startAutomationRun(task, event = null) {', start);
  assert.ok(start > 0 && end > start, '转录判定函数必须可定位');
  const slice = daemonSource.slice(start, end);
  const sandbox = {
    fs: fs,
    readline: require('node:readline'),
    codeBuddyFiles: options.codeBuddyFiles || null,
    PROFILE: { dataRoot: options.dataRoot || '/nonexistent' },
    log: () => {},
    automationSessionRetention: retention,
    buildTranscriptFileIndex: options.buildTranscriptFileIndex || (async () => new Map()),
  };
  vm.createContext(sandbox);
  vm.runInContext(slice + '\nthis.__api = { transcriptFileState, sessionTranscriptState, findShellSessionIds };', sandbox, { filename: 'daemon-transcript-state.js' });
  return sandbox.__api;
}

test('空壳会话按实际消息行判定：只有 session-meta 算空壳，缺失转录算空壳，读不出保留', async () => {
  const dir = tempDir();
  const root = path.join(dir, 'data');
  const project = path.join(root, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const metaOnly = path.join(project, 'meta-only.jsonl');
  fs.writeFileSync(metaOnly, '\n{"type":"session-meta","id":"meta-only"}\n\n', 'utf8');
  const real = path.join(project, 'real.jsonl');
  fs.writeFileSync(real, '{"type":"session-meta"}\n{"type":"user","content":"hi"}\n', 'utf8');
  const malformed = path.join(project, 'malformed.jsonl');
  fs.writeFileSync(malformed, 'not-json\n', 'utf8');
  const dirAsFile = path.join(project, 'dir.jsonl');
  fs.mkdirSync(dirAsFile);
  const api = transcriptStateSandbox();
  const index = new Map([
    ['meta-only', [metaOnly]],
    ['real', [real]],
    ['malformed', [malformed]],
    ['dir', [dirAsFile]],
  ]);
  assert.equal(await api.sessionTranscriptState('meta-only', index), 'empty');
  assert.equal(await api.sessionTranscriptState('real', index), 'content');
  assert.equal(await api.sessionTranscriptState('malformed', index), 'content');
  assert.equal(await api.sessionTranscriptState('dir', index), 'unreadable', '目录或符号链接不能当转录读取');
  assert.equal(await api.sessionTranscriptState('missing', index), 'empty', '没有转录文件按无正文处理');
  assert.equal(await api.sessionTranscriptState('gone', new Map([['gone', [path.join(project, 'nope.jsonl')]]])), 'empty', '转录文件已消失按无正文处理');
});

test('CodeDaddy 旧版索引只算元数据，实际消息看 messages 文件', async () => {
  const dir = tempDir();
  const legacyBase = path.join(dir, 'legacy');
  fs.mkdirSync(path.join(legacyBase, 'messages'), { recursive: true });
  const indexPath = path.join(legacyBase, 'index.json');
  fs.writeFileSync(indexPath, JSON.stringify({ messages: [] }), 'utf8');
  const messagePath = path.join(legacyBase, 'messages', 'm1.json');
  fs.writeFileSync(messagePath, JSON.stringify({ id: 'm1', type: 'user', content: 'hi' }), 'utf8');
  let located = {
    registered: true,
    files: [{ source: indexPath, role: 'legacy-index' }],
    transcripts: [],
  };
  const api = transcriptStateSandbox({ codeBuddyFiles: { locateSessionRecordFiles: () => located } });
  assert.equal(await api.sessionTranscriptState('legacy-empty', new Map()), 'empty', '只有空消息索引的旧会话算空壳');
  fs.writeFileSync(indexPath, JSON.stringify({ messages: [{ id: 'm1' }] }), 'utf8');
  assert.equal(await api.sessionTranscriptState('legacy-dangling', new Map()), 'unreadable', '索引里列有消息但消息文件缺失时保留');
  located = {
    registered: true,
    files: [{ source: indexPath, role: 'legacy-index' }, { source: messagePath, role: 'legacy-message' }],
    transcripts: [],
  };
  assert.equal(await api.sessionTranscriptState('legacy-content', new Map()), 'content', '有实际消息文件不能算空壳');
  located = { registered: false, files: [], transcripts: [] };
  assert.equal(await api.sessionTranscriptState('legacy-unregistered', new Map()), 'unreadable', '未登记工作区无法定位旧版会话时保留');
});

test('空壳清理：索引不完整时跳过未索引会话，完整索引下缺失转录仍按空壳', async () => {
  const dir = tempDir();
  const project = path.join(dir, 'data', 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const metaFile = path.join(project, 'shell.jsonl');
  fs.writeFileSync(metaFile, '{"type":"session-meta"}\n', 'utf8');
  const contentFile = path.join(project, 'busy.jsonl');
  fs.writeFileSync(contentFile, '{"type":"assistant","text":"ok"}\n', 'utf8');
  const old = Date.now() - retention.SHELL_MIN_AGE_MS - 60 * 1000;
  const rows = [
    { id: 'shell', title: '', custom_title: '', created_at: old, updated_at: old, is_background_automation: 0, deleted_at: null },
    { id: 'busy', title: '', custom_title: '', created_at: old, updated_at: old, is_background_automation: 0, deleted_at: null },
    { id: 'unindexed', title: '', custom_title: '', created_at: old, updated_at: old, is_background_automation: 0, deleted_at: null },
  ];
  const complete = new Map([['shell', [metaFile]], ['busy', [contentFile]]]);
  const full = transcriptStateSandbox({ buildTranscriptFileIndex: async () => complete });
  assert.deepEqual(Array.from(await full.findShellSessionIds(rows)), ['shell', 'unindexed'], '完整索引下缺失转录文件也算空壳');
  const partial = new Map([['shell', [metaFile]], ['busy', [contentFile]]]);
  Object.defineProperty(partial, 'partial', { value: true, enumerable: false });
  const partialApi = transcriptStateSandbox({ buildTranscriptFileIndex: async () => partial });
  assert.deepEqual(Array.from(await partialApi.findShellSessionIds(rows)), ['shell'], '索引不完整时未索引会话不能当空壳删掉');
});
