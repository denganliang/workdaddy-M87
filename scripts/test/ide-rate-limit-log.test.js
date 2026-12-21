'use strict';

// CodeDaddy 在 CodeBuddy IDE 里运行时，面板（workbench）与聊天 webview 跨进程隔离，
// renderer 侧限速观察器找不到会话 controller，限速永远进不了账号卡片。
// 这里锁定替代数据源：读取宿主日志里的 429 行 → 模型 + 重置时间 → 落库并刷新面板。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  createCodeBuddyRateLimitLogWatcher,
  createRateLimitLogParser,
  localDateKey,
  parseLineTime,
  parseResetAt,
} = require('../codebuddy-rate-limit-log.js');

// 取自本机 CodeBuddy CN 08:18 的真实日志：先 qua.end(429)，再 stream loop failed(429 + 重置时间)。
const QUA_END_429 = '[2026/12/9 08:18:17.818] [Info] [pid=8168] [SseMonitor#01a25829] qua.end: ' +
  '{"conversation_id":"33a6733d-ff87-46f3-bad4-ac4d77f89cec","conversation_request_id":"01a25829b229764db14fa9cf758bdf0c",' +
  '"trace_id":"c5487c29ab7f204bfb30ce556aa8e9c3","model":"deepseek-v4.1-flash","http_begin_status_code":"0",' +
  '"http_end_status_code":"429","finish_flag":"interrupt"}';
const STREAM_FAILED_429 = '[2026/12/9 08:18:17.832] [Info] [pid=8168] [AgentService] stream loop failed: ' +
  '429 您的使用量已超出频率限制，将在 2026-12-09 19:20:02 UTC+8 重置，您也可以切换其他模型继续使用。 ' +
  '(01a2582a4d707406842cf3b79a64a717/33a6733d-ff87-46f3-bad4-ac4d77f89cec)';

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function tempLogsRoot(t, now) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-rate-limit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, localDateKey(new Date(now)));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'WorkDaddy__test.log');
}

test('真实 429 日志先给模型、后补重置时间', () => {
  const parse = createRateLimitLogParser();
  const first = parse(QUA_END_429);
  assert.equal(first.modelId, 'deepseek-v4.1-flash');
  assert.equal(first.modelName, 'deepseek-v4.1-flash');
  assert.equal(first.resetAt, null, 'qua.end 行没有重置时间，不能编造');
  const second = parse(STREAM_FAILED_429);
  assert.equal(second.modelId, 'deepseek-v4.1-flash', 'stream loop 行没有模型名，要用同会话上一次 429 的模型');
  assert.equal(second.resetAt, Date.UTC(2026, 11, 9, 11, 20, 2), 'UTC+8 19:20:02 必须换算成 UTC 毫秒');
});

test('非 429、无模型名的行不产生限流事件', () => {
  const parse = createRateLimitLogParser();
  assert.equal(parse('[2026/12/9 08:12:22.773] [Info] [pid=8168] [SseMonitor#01a25824] qua.end: ' +
    '{"conversation_id":"c1","model":"deepseek-v4.1-flash","http_end_status_code":"200"}'), null);
  assert.equal(parse('[2026/12/9 08:18:17.818] [Error] [pid=8168] [ModelProvider] Error response: ' +
    'status=429, code=undefined, message=Request failed with status code 429'), null,
    '只有状态码、没有模型名的行无法归属 跳过而不是写 unknown-model');
  assert.equal(parse(STREAM_FAILED_429), null, '独立解析器看不到会话模型时不能瞎猜');
});

test('时间与重置时间解析兼容显式时区和默认上海墙钟', () => {
  const lineTime = parseLineTime(STREAM_FAILED_429);
  assert.equal(lineTime, new Date(2026, 11, 9, 8, 18, 17, 832).getTime());
  assert.equal(parseResetAt(lineTime, '将在 2026-12-09 19:20:02 UTC+8 重置'), Date.UTC(2026, 11, 9, 11, 20, 2));
  assert.equal(parseResetAt(lineTime, '将在 2026-12-09 19:20:02 重置'), Date.UTC(2026, 11, 9, 11, 20, 2));
  assert.equal(parseResetAt(lineTime, '将在 2026-12-09 19:20:02 UTC-5 重置'), Date.UTC(2026, 11, 10, 0, 20, 2));
  assert.equal(parseResetAt(lineTime, '没有重置时间'), null);
  assert.equal(parseResetAt(lineTime, '将在 2020-01-01 00:00:00 UTC+8 重置'), null, '历史时间不能当解封时间');
});

test('watcher 增量读取日志，只上报一次并接收后到的重置时间', async t => {
  const now = new Date(2026, 11, 9, 8, 18, 30).getTime();
  const file = tempLogsRoot(t, now);
  fs.writeFileSync(file, [QUA_END_429, STREAM_FAILED_429].join('\n') + '\n', 'utf8');
  const events = [];
  const watcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.dirname(path.dirname(file)),
    now: () => now,
    onRateLimit: (event) => { events.push(event); },
    log: () => {},
  });
  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 2, 'qua.end 与 stream loop 各自第一次出现都要上报');
  assert.equal(events[0].resetAt, null);
  assert.equal(events[1].resetAt, Date.UTC(2026, 11, 9, 11, 20, 2));

  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 2, '没有新行时不能重复上报');

  fs.appendFileSync(file, STREAM_FAILED_429 + '\n', 'utf8');
  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 2, '同一会话同一模型 5 秒内的重复行要抑制');
  watcher.stop();
});

test('watcher 跨天目录也能读到刚发生的限速', async t => {
  const now = new Date(2026, 11, 9, 0, 1, 0).getTime();
  // 文件落在「昨天」的日期目录里，但事件只过去 70 秒。
  const file = tempLogsRoot(t, now - 86400000);
  const qua = QUA_END_429.replace('[2026/12/9 08:18:17.818]', '[2026/12/8 23:59:50.000]');
  const failed = STREAM_FAILED_429
    .replace('[2026/12/9 08:18:17.832]', '[2026/12/8 23:59:50.010]')
    .replace('2026-12-09 19:20:02', '2026-12-09 08:20:02');
  fs.writeFileSync(file, [qua, failed].join('\n') + '\n', 'utf8');
  const events = [];
  const watcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.dirname(path.dirname(file)),
    now: () => now,
    onRateLimit: (event) => { events.push(event); },
    log: () => {},
  });
  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 2);
  assert.equal(events[1].resetAt, Date.UTC(2026, 11, 9, 0, 20, 2));
  watcher.stop();
});

test('首次扫描补记最近半小时的限速，运行后只接受两分钟内的事件', async t => {
  const now = new Date(2026, 11, 9, 8, 40, 0).getTime();
  const file = tempLogsRoot(t, now);
  const qua = QUA_END_429
    .replace('[2026/12/9 08:18:17.818]', '[2026/12/9 08:18:00.000]');
  const failed = STREAM_FAILED_429
    .replace('[2026/12/9 08:18:17.832]', '[2026/12/9 08:18:00.010]');
  fs.writeFileSync(file, [qua, failed].join('\n') + '\n', 'utf8');
  const events = [];
  const watcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.dirname(path.dirname(file)),
    now: () => now,
    onRateLimit: (event) => { events.push(event); },
    log: () => {},
  });
  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 2, 'daemon 重启后要能补记 20 分钟前的限速（客户端重启常发生在刚限速之后）');

  // 后续扫描追加 20 分钟前、另一个会话的 429：超过运行期窗口，不能当成新事件。
  const late = QUA_END_429
    .replace('[2026/12/9 08:18:17.818]', '[2026/12/9 08:20:00.000]')
    .replace('33a6733d-ff87-46f3-bad4-ac4d77f89cec', 'session-after-start');
  fs.appendFileSync(file, late + '\n', 'utf8');
  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 2);
  watcher.stop();
});

test('watcher 不回放超出回看窗口的历史 429', async t => {
  const now = new Date(2026, 11, 9, 8, 18, 30).getTime();
  const file = tempLogsRoot(t, now);
  const qua = QUA_END_429.replace('[2026/12/9 08:18:17.818]', '[2026/12/9 07:28:00.000]');
  const failed = STREAM_FAILED_429
    .replace('[2026/12/9 08:18:17.832]', '[2026/12/9 07:28:00.010]')
    .replace('2026-12-09 19:20:02', '2026-12-09 08:20:02');
  fs.writeFileSync(file, [qua, failed].join('\n') + '\n', 'utf8');
  const events = [];
  const watcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.dirname(path.dirname(file)),
    now: () => now,
    onRateLimit: (event) => { events.push(event); },
    log: () => {},
  });
  await watcher.scanOnce();
  await flush();
  assert.equal(events.length, 0, '50 分钟前的 429 不能当成新限速');
  watcher.stop();
});

// 把 daemon 的事件归属函数原样放进沙箱：账号未知、事件早于最后一次切号都必须
// 跳过并留下诊断日志，正常事件则落库并刷新面板。
function rateLimitEventSandbox() {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
    .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = daemon.indexOf('async function handleIdeRateLimitEvent(event) {');
  const end = daemon.indexOf('\n}\n\nlet codeBuddyRateLimitWatcher', start);
  assert.ok(start > 0 && end > start, 'handleIdeRateLimitEvent 必须可定位');
  const fnSource = daemon.slice(start, end + 2);
  const sandbox = {
    account: { uid: 'uid-new' },
    logs: [],
    saved: [],
    notified: 0,
    accountSwitchWatermark: 0,
    RATE_LIMIT_REASON_CODE: 6004,
    MODEL_QUOTA_EXHAUST_REASON: 6004,
    MODEL_QUOTA_PERIOD_MS: 86400000,
    Date,
    currentAccount: () => sandbox.account,
    log: (line) => sandbox.logs.push(line),
    notifyAccountsUpdated: () => { sandbox.notified++; },
    refreshAccountBilling: async () => { sandbox.billingRefreshed = (sandbox.billingRefreshed || 0) + 1; },
    saveModelQuotaEstimateForLimit: async (value) => {
      sandbox.estimates = sandbox.estimates || [];
      sandbox.estimates.push(value);
      if (sandbox.estimateThrows) throw new Error('反推失败');
    },
    CREDIT_USAGE_STORE: {
      saveModelRateLimit: async (value) => { sandbox.saved.push(value); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSource + '\nthis.handle = handleIdeRateLimitEvent;', sandbox);
  return sandbox;
}

test('IDE 限速事件按切号水位归属：早于水位或账号未知都跳过并写诊断日志', async () => {
  const sandbox = rateLimitEventSandbox();
  const event = { modelId: 'deepseek-v4.1-flash', observedAt: 1000, resetAt: null };

  // 账号未知：不能静默丢弃，日志要带模型与时间。
  sandbox.account = null;
  assert.equal(await sandbox.handle(event), false);
  assert.equal(sandbox.saved.length, 0);
  assert.match(sandbox.logs.at(-1), /账号未识别/);
  assert.match(sandbox.logs.at(-1), /deepseek-v4\.1-flash/);
  assert.match(sandbox.logs.at(-1), /1970-01-01T00:00:01\.000Z/);

  // 事件发生在切号之前：属于上一个账号，必须丢弃。
  sandbox.account = { uid: 'uid-new' };
  sandbox.accountSwitchWatermark = 2000;
  assert.equal(await sandbox.handle(event), false);
  assert.equal(sandbox.saved.length, 0);
  assert.match(sandbox.logs.at(-1), /切号前/);

  // 切号之后的新事件照常落库。
  assert.equal(await sandbox.handle({ ...event, observedAt: 3000, resetAt: 4000 }), true);
  assert.equal(sandbox.saved.length, 1);
  assert.equal(sandbox.saved[0].uid, 'uid-new');
  assert.equal(sandbox.saved[0].observedAt, 3000);
  assert.equal(sandbox.saved[0].source, 'ide-log');
  assert.equal(sandbox.notified, 1);
});

test('IDE 6004 当场反推额度落库，与 renderer 路径同源；反推失败不影响限流记录', async () => {
  const sandbox = rateLimitEventSandbox();
  // 6004 额度耗尽：限流记录 + 账单刷新 + 额度反推缺一不可。
  assert.equal(await sandbox.handle({ modelId: 'hy4flash-free', observedAt: 3000, resetAt: 4000 }), true);
  assert.equal(sandbox.saved.length, 1, '限流记录照常写');
  assert.equal(sandbox.billingRefreshed, 1, '反推前先刷新当前账号账单，拿迟到修订');
  assert.equal(sandbox.estimates.length, 1, '6004 当场反推一次额度');
  assert.equal(sandbox.estimates[0].modelId, 'hy4flash-free');
  assert.equal(sandbox.estimates[0].uid, 'uid-new');
  assert.equal(sandbox.estimates[0].resetAt, 4000);
  assert.equal(sandbox.notified, 1);

  // 反推抛错不能影响限流记录与面板刷新。
  const failing = rateLimitEventSandbox();
  failing.estimateThrows = true;
  assert.equal(await failing.handle({ modelId: 'hy4flash-free', observedAt: 3000, resetAt: 4000 }), true);
  assert.equal(failing.saved.length, 1, '额度反推失败，限流记录仍落库');
  assert.equal(failing.notified, 1, '面板照常刷新');
  assert.match(failing.logs.at(-1), /反推额度失败/, '失败写诊断日志');
});

test('切号成功会更新限速水位，事件归属使用该水位', () => {
  const root2 = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root2, 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal((daemon.match(/noteAccountSwitchWatermark\(switchStartedAt\);/g) || []).length, 2,
    'WorkBuddy 与原生分支切号成功后都要更新水位');
  assert.match(daemon, /if \(observedAt < accountSwitchWatermark\)/);
});

test('daemon 在 CodeDaddy 下启用日志观察器，并通知 IDE 面板刷新', () => {
  const root = path.join(__dirname, '..');
  const daemon = fs.readFileSync(path.join(root, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const profiles = fs.readFileSync(path.join(root, 'profiles.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  assert.match(daemon, /const \{ createCodeBuddyRateLimitLogWatcher, RATE_LIMIT_REASON_CODE \} = require\('\.\/codebuddy-rate-limit-log\.js'\)/,
    'daemon 必须接入 CodeDaddy 日志观察器');
  // 宿主差异必须由 capabilities 驱动：直接在 daemon 里判断 PROFILE.kind 会让
  // 四产品的差异变得不可查（项目须知第 1 节）。
  assert.match(daemon, /if \(PROFILE\.capabilities\.modelRateLimitSource === 'ide-log'\)[\s\S]{0,320}createCodeBuddyRateLimitLogWatcher\(\{/,
    '日志观察器必须由 modelRateLimitSource 能力驱动，不能散落 PROFILE.kind 判断');
  assert.match(profiles, /modelRateLimitSource: \{[\s\S]{0,500}defaultValue: 'renderer'[\s\S]{0,500}'codebuddy-cn': 'ide-log'[\s\S]{0,500}reason:/,
    '来源差异必须登记在 CAPABILITY_MATRIX.differences 并写明原因');
  assert.match(daemon, /logsRoot: path\.join\(PROFILE\.dataRoot, 'logs'\)/, '日志根目录必须来自 profile 的 dataRoot');
  assert.match(daemon, /source: 'ide-log'/, '限流记录必须标记来源，便于诊断');

  // 事件必须覆盖 idePages：主 CDP 在 CodeDaddy 下通常没连，只发主连接等于没刷新。
  assert.match(daemon, /function notifyAccountsUpdated\(\) \{[\s\S]{0,400}activeIdePages\(\)/,
    'notifyAccountsUpdated 必须遍历所有已挂载 IDE 窗口');
  assert.match(daemon, /for \(const entry of activeIdePages\(\)\) \{\s*jobs\.push\(ideSend\(entry, 'Runtime\.evaluate', \{ expression \}\)\.catch\(\(\) => \{\}\)\);[\s\S]{0,80}\}/,
    'IDE 窗口必须逐个收到账号更新事件');

  const legacyDispatch = /window\.dispatchEvent\(new CustomEvent\('workdaddy:accounts-updated'\)\)/g;
  assert.equal((daemon.match(legacyDispatch) || []).length, 1,
    '账号更新事件只允许出现在 notifyAccountsUpdated 内，业务代码必须调用该入口');

  assert.match(profiles, /'codebuddy-rate-limit-log\.js'/, '新运行时文件必须进入构建清单，否则发布包缺模块');
});
