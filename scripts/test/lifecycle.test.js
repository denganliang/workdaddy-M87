'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const exitIntent = require('../daemon-exit.js');

const root = path.join(__dirname, '..');

// Windows 检出可能是 CRLF：源码断言的测试必须先归一化，否则只在 CI 上失败。
function readSource(...parts) {
  return fs.readFileSync(path.join(root, ...parts), 'utf8').replace(/\r\n/g, '\n');
}

function temporaryRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('停止意图只在 pid 匹配且未过期时阻止 watchdog 重启', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  const fresh = { reason: 'client-exit', pid: 4321, at: '2026-12-08T09:59:55Z' };
  assert.equal(exitIntent.shouldRestart(fresh, 4321, now), false);

  // pid 不同：是另一个实例留下的文件，不能影响本次重启判断
  assert.equal(exitIntent.shouldRestart(fresh, 9999, now), true);
  // 过期文件：崩溃后遗留，不能永久压制重启
  assert.equal(exitIntent.shouldRestart({ ...fresh, at: '2026-12-08T09:00:00Z' }, 4321, now), true);
  // 热重载：必须重启
  assert.equal(exitIntent.shouldRestart({ reason: 'reload', pid: 4321, at: '2026-12-08T09:59:55Z' }, 4321, now), true);
  // 没有意图 = 崩溃：必须重启
  assert.equal(exitIntent.shouldRestart(null, 4321, now), true);
  // 非法时间戳视为不可信
  assert.equal(exitIntent.shouldRestart({ reason: 'stop', pid: 4321, at: 'not-a-date' }, 4321, now), true);
});

test('意图文件可写入、读取、清理，损坏内容按崩溃处理', t => {
  const dir = temporaryRoot(t);
  const written = exitIntent.writeIntent(dir, 'stop', { source: 'api' });
  assert.equal(written.reason, 'stop');
  assert.equal(written.pid, process.pid);
  const read = exitIntent.readIntent(dir);
  assert.equal(read.reason, 'stop');
  assert.equal(read.pid, process.pid);

  fs.writeFileSync(exitIntent.intentFile(dir), '{not json', 'utf8');
  assert.equal(exitIntent.readIntent(dir), null);
  assert.equal(exitIntent.shouldRestart(exitIntent.readIntent(dir), process.pid, Date.now()), true);

  exitIntent.clearIntent(dir);
  assert.equal(exitIntent.readIntent(dir), null);
});

test('已有其它实例的停止意图时，不覆盖它', t => {
  const dir = temporaryRoot(t);
  fs.writeFileSync(exitIntent.intentFile(dir), JSON.stringify({
    reason: 'client-exit', pid: process.pid + 1, at: new Date().toISOString(),
  }), 'utf8');
  const kept = exitIntent.writeIntentIfAbsent(dir, 'duplicate-lock');
  assert.equal(kept.reason, 'client-exit');
  assert.equal(kept.pid, process.pid + 1);
});

test('客户端退出自停：从未见过客户端不启动计时，见过后按宽限期判定', () => {
  const t0 = Date.now();
  let state = { sawClient: false, absentSince: 0 };
  // 客户端从没出现过（探测不可信）：一直不自停
  state = exitIntent.nextClientAbsence(state, { clientAlive: false }, t0);
  assert.deepEqual(state, { sawClient: false, absentSince: 0 });
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 10 * 60 * 1000, 5000), false);

  // 见过客户端运行后关闭：开始计时
  state = exitIntent.nextClientAbsence(state, { clientAlive: true }, t0);
  assert.deepEqual(state, { sawClient: true, absentSince: 0 });
  state = exitIntent.nextClientAbsence(state, { clientAlive: false }, t0 + 2000);
  assert.equal(state.absentSince, t0 + 2000);
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 2000 + 4000, 5000), false);
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 2000 + 6000, 5000), true);

  // 宽限期内客户端又起来了：计时清零
  state = exitIntent.nextClientAbsence(state, { clientAlive: true }, t0 + 4000);
  assert.deepEqual(state, { sawClient: true, absentSince: 0 });

  // 宽限期设为 0 表示关闭该功能
  assert.equal(exitIntent.shouldStopForClientExit({ sawClient: true, absentSince: 1 }, t0 + 999999, 0), false);
});

test('daemon 只在 CDP 断开且真实进程探测确认后才自动收尾', () => {
  const daemon = readSource('daemon.js');
  // CDP 仍连着时不做任何进程探测
  assert.match(daemon, /if \(cdp\.connected \|\| cdp\.endpointReachable\)/);
  // 默认 5 秒确认，而不是原来的 2 分钟
  assert.match(daemon, /return 5000;\n\}\)\(\);/);
  assert.ok(!/return 120000;/.test(daemon));
  // 断线后必须走原始探测结果，不能读最长 60 秒的缓存值
  assert.match(daemon, /function probeClientRunningNow\(\)/);
  assert.match(daemon, /probeClientRunningNow\(\)\.then\(\(value\) =>/);
  assert.match(daemon, /settle\(value !== false \|\| needsRelaunch, false\)/);
  assert.match(daemon, /const held = alive \|\| daemonHasActiveWork\(\{ clientGone: true \}\) \|\| now < clientExitSuppressedUntil;/);
  assert.match(daemon, /nextClientAbsence\(state, \{ clientAlive: held \}, now\)/);
  // 客户端已关闭时，界面自动化/批量任务不再拖住退出；更新与账号切换仍必须做完。
  assert.match(daemon, /if \(clientGone\) return false;/);
  assert.match(daemon, /if \(accountSwitchInProgress\) return true;/);
  // CDP 关闭事件立刻踢一次探测
  assert.match(daemon, /if \(kickClientExitWatch\) kickClientExitWatch\(\)/);
  // 主动重启客户端期间豁免自动收尾
  assert.match(daemon, /clientExitSuppressedUntil = Date\.now\(\) \+ 120000/);
  // 但豁免不能无条件保留：退出失败时客户端可能已经关了，
  // 继续压 120 秒会让 daemon 在用户关掉客户端后再赖两分钟。
  assert.match(
    daemon,
    /catch \(error\) \{\n\s*clientExitSuppressedUntil = Math\.min\(previousSuppressedUntil, Date\.now\(\)\);/,
    '退出客户端失败必须撤销重启豁免'
  );
  const profiles = readSource('profiles.js');
  // Electron 实体进程名必须被探测到，否则 client.running 永远是 false
  assert.match(profiles, /binaryNames: \['WorkBuddy\.exe', 'WorkBuddy-app\.exe'\]/);
  assert.match(profiles, /WorkBuddyAI-app\.exe/);
});

test('watchdog 按意图决定停止还是重启，不再无条件拉起', () => {
  const watchdog = readSource('watchdog.js');
  assert.match(watchdog, /require\('\.\/daemon-exit\.js'\)/);
  assert.match(watchdog, /exitIntent\.readIntent\(DATA_DIR\)/);
  assert.match(watchdog, /if \(!exitIntent\.shouldRestart\(intent, exitedPid, Date\.now\(\)\)\)/);
  assert.match(watchdog, /watchdog 一并停止/);
  // 退出回调里必须先取 pid 再清空 child，否则意图校验永远拿不到 pid
  const exitBlock = watchdog.slice(watchdog.indexOf("child.on('exit'"), watchdog.indexOf("setTimeout(() => { restartDelay = 3000; }"));
  assert.ok(exitBlock.indexOf('const exitedPid') < exitBlock.indexOf('child = null;'));
});

test('daemon 在客户端退出、显式停止、热重载时写入对应意图', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /const daemonExitIntent = require\('\.\/daemon-exit\.js'\)/);
  assert.match(daemon, /function requestDaemonStop\(reason, detail\)/);
  assert.match(daemon, /requestDaemonStop\('client-exit'/);
  assert.match(daemon, /if \(req\.method === 'POST' && p === '\/api\/shutdown'\)/);
  assert.match(daemon, /writeIntent\(DATA_DIR, 'reload'\)/);
  assert.match(daemon, /writeIntent\(DATA_DIR, 'stop', \{ signal: 'SIGTERM' \}\)/);
  assert.match(daemon, /writeIntentIfAbsent\(DATA_DIR, 'duplicate-lock'\)/);
  // 客户端退出自动收尾仍要避开更新、账号切换与复制写库
  assert.match(daemon, /function daemonHasActiveWork\(options\)/);
  assert.match(daemon, /WORKDADDY_CLIENT_EXIT_STOP_MS/);
});

test('停止后台服务不再出现在关于页，接口本身仍受 token 保护', () => {
  const daemon = readSource('daemon.js');
  const publicPaths = daemon.slice(daemon.indexOf('const PUBLIC_API_PATHS'), daemon.indexOf('function isAllowedApiOrigin'));
  assert.ok(!publicPaths.includes('/api/shutdown'), 'shutdown 不能放进公开路径');
  assert.match(daemon, /更新正在进行中 请等待完成后再停止后台服务/);
  const inject = readSource('inject.js');
  // 后台服务改为客户端退出即自动收尾，关于页不再提供手动停止入口。
  assert.ok(!inject.includes('wbs-service-stop-btn'));
  assert.ok(!inject.includes('wbs-service-card'));
  assert.ok(!inject.includes("api('/api/shutdown'"));
  assert.ok(!inject.includes('客户端完全退出 2 分钟后自动停止'));
});

test('下载与安装都有进度：总大小未知时用不确定动画，安装阶段用 STAGE 百分比', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /applyStage: updateState\.applyStage \|\| null/);
  assert.match(daemon, /\\bSTAGE\\s\+\(\[a-z\]\[a-z-\]\*\)/);

  const inject = readSource('inject.js');
  assert.match(inject, /function renderUpdateBar\(bar, barFill, pct, indeterminate\)/);
  assert.match(inject, /renderUpdateBar\(bar, barFill, pct, totalBytes <= 0\)/);
  assert.match(inject, /wbs-update-bar-indeterminate/);
  assert.match(inject, /wbs-update-indeterminate/);
  assert.match(inject, /APPLY_STAGE_PCT = \{ stop: 8, backup: 18/);
  assert.match(inject, /renderUpdateBar\(bar, barFill, stagePct, false\)/);

  const apply = readSource('apply-update.ps1');
  for (const stage of ['stop', 'backup', 'install', 'extract', 'copy', 'restart', 'verify']) {
    assert.match(apply, new RegExp('STAGE ' + stage + ' attempt='), stage);
  }
});

test('Windows 防休眠进程随 daemon 退出，不留下永久阻止休眠的 powershell', () => {
  const daemon = readSource('daemon.js');
  assert.match(daemon, /while\(Get-Process -Id " \+ process\.pid \+ " -ErrorAction SilentlyContinue\)/);
  assert.ok(!daemon.includes('while($true){ [WB.WSleep]'));
});
test('客户端退出后重启不再撞旧实例权限错误', () => {
  const launcher = readSource('win-launcher.js');
  assert.match(launcher, /async function waitForNativeWorkBuddyGone\(timeoutMs\)/, '新增等待旧客户端退出的轮询');
  assert.match(launcher, /if \(result\.status === 11\) return true;/, '权限不足按运行中处理，交给等待重试');
  assert.match(launcher, /result\.status === 11 && await waitForNativeWorkBuddyGone\(15000\)/, '权限错误后先等旧实例自行退出');
  assert.match(launcher, /waitForNativeWorkBuddyGone\(2000\)/, '重启前先给正在退出的客户端留出收尾时间');
  assert.match(launcher, /await stopNativeWorkBuddy\(\);/, '停止流程改为异步等待');
  assert.ok(!/^\s*stopNativeWorkBuddy\(\);/m.test(launcher), '不能再有未等待的同步停止调用');
});

// ── F13：daemon 重启退避只在稳定运行 60 秒后重置，定时器句柄必须可清理 ──────
function watchdogBackoffSandbox() {
  const vm = require('node:vm');
  const source = readSource('watchdog.js');
  const start = source.indexOf('let child = null;');
  const end = source.indexOf('// 与 daemon 的 armInstallingWatchdog 同一上限');
  assert.ok(start >= 0 && end > start, 'watchdog 退避定时器必须可定位');
  const timers = new Map();
  let nextId = 1;
  const sandbox = {
    timers,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    source.slice(start, end) +
      '\nthis.armStableRunReset = armStableRunReset;' +
      '\nthis.clearStableRunTimer = clearStableRunTimer;' +
      '\nthis.clearRestartTimer = clearRestartTimer;' +
      '\nthis.armRestartTimer = (delay) => { clearRestartTimer(); restartTimer = setTimeout(() => {}, delay); };' +
      '\nthis.getRestartDelay = () => restartDelay;' +
      '\nthis.setRestartDelay = (value) => { restartDelay = value; };' +
      '\nthis.pendingTimers = () => Array.from(timers.values());' +
      '\nthis.RESTART_DELAY_BASE = RESTART_DELAY_BASE;' +
      '\nthis.RESTART_DELAY_MAX = RESTART_DELAY_MAX;' +
      '\nthis.RESTART_STABLE_MS = RESTART_STABLE_MS;',
    sandbox
  );
  return sandbox;
}

test('watchdog 退避只在稳定运行 60 秒后重置，且定时器不叠加、可清理', () => {
  const source = readSource('watchdog.js');
  const sandbox = watchdogBackoffSandbox();
  assert.equal(sandbox.RESTART_DELAY_BASE, 3000);
  assert.equal(sandbox.RESTART_DELAY_MAX, 60000);
  assert.equal(sandbox.RESTART_STABLE_MS, 60000, '稳定运行阈值必须是 60 秒');

  // 未满 60 秒：退避保持当前值。
  sandbox.setRestartDelay(24000);
  sandbox.armStableRunReset();
  let pending = sandbox.pendingTimers();
  assert.equal(pending.length, 1, '启动时只允许有一个稳定运行计时器');
  assert.equal(pending[0].ms, 60000);
  assert.equal(sandbox.getRestartDelay(), 24000, '未到 60 秒不得重置退避');
  sandbox.timers.delete(pending[0].id);
  pending[0].fn();
  assert.equal(sandbox.getRestartDelay(), 3000, '满 60 秒才回到基准值');

  // 连续启动不叠加定时器；未满 60 秒就退出时必须撤销。
  sandbox.armStableRunReset();
  sandbox.armStableRunReset();
  assert.equal(sandbox.pendingTimers().length, 1, '重复启动不得叠加稳定运行计时器');
  sandbox.clearStableRunTimer();
  assert.equal(sandbox.pendingTimers().length, 0, 'daemon 提前退出必须撤掉稳定运行计时器');
  sandbox.clearStableRunTimer();
  sandbox.clearRestartTimer();

  // 重启定时器同样只保留一个句柄。
  sandbox.armRestartTimer(3000);
  sandbox.armRestartTimer(6000);
  assert.equal(sandbox.pendingTimers().length, 1, '重启定时器不得叠加');
  assert.equal(sandbox.pendingTimers()[0].ms, 6000);
  sandbox.clearRestartTimer();
  assert.equal(sandbox.pendingTimers().length, 0);

  // 源码接线：exit 回调先撤销稳定运行计时再判重启；shutdown 同时清理两个句柄。
  const exitBlock = source.slice(source.indexOf("child.on('exit'"), source.indexOf('function shutdown'));
  assert.ok(exitBlock.indexOf('clearStableRunTimer();') > 0, 'daemon 退出必须撤销稳定运行计时');
  assert.ok(
    exitBlock.indexOf('clearStableRunTimer();') < exitBlock.indexOf('reconcileUpdateAttempt()'),
    '撤销动作必须发生在重启判定之前'
  );
  assert.match(source, /clearRestartTimer\(\);\n\s*restartTimer = setTimeout\(startDaemon, delay\);/);
  assert.match(source, /armStableRunReset\(\);\n\}/);
  assert.match(source, /restartDelay = Math\.min\(restartDelay \* 2, RESTART_DELAY_MAX\)/);
  assert.match(source, /function shutdown\(\) \{[\s\S]{0,300}clearRestartTimer\(\);[\s\S]{0,100}clearStableRunTimer\(\);/);
  // 旧的「启动即排 60 秒重置」必须消失，watchdog 里也不允许残留 interval。
  assert.doesNotMatch(source, /setTimeout\(\(\) => \{ restartDelay = 3000; \}, 60000\);/);
  assert.doesNotMatch(source, /setInterval\(/);
});
