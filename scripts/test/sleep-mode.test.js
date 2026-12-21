'use strict';

// 电脑休眠控制行为测试：三模式 / 显示器休眠 / 会话结束后自动睡眠（5 分钟空闲 + 非强制睡眠）/ 设置归一化。
// 直接抽取 daemon.js 的休眠控制段在 vm 沙箱里执行，不启动真实 daemon，也不触碰真实系统电源。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const START = '// ===== 电脑休眠控制';
const END = '\nfunction startServer()';
const startIdx = daemonSource.indexOf(START);
const endIdx = daemonSource.indexOf(END, startIdx);
assert.ok(startIdx > 0 && endIdx > startIdx, '必须能定位电脑休眠控制源码段');
const sleepSource = daemonSource.slice(startIdx, endIdx);

const BASE_TIME = 1760000000000;
const plain = (value) => JSON.parse(JSON.stringify(value));
const IDLE_5MIN = 5 * 60 * 1000;

function makeHarness(options = {}) {
  const files = new Map();
  if (options.sleepFile !== undefined) {
    files.set('sleep-mode.json', typeof options.sleepFile === 'string' ? options.sleepFile : JSON.stringify(options.sleepFile));
  }
  const spawns = [];
  const logs = [];
  const killed = [];
  const intervals = new Map();
  const timers = [];
  const execCalls = [];
  let timerSeq = 0;
  let now = options.now || BASE_TIME;
  const probe = options.sessionSyncBusy || (async () => true);
  // 默认系统空闲时长为 0（用户刚操作过）；测试可按需覆盖为具体毫秒数或自定义回调。
  const idleImpl = options.execFile || ((cmd, args) => ({ err: null, stdout: String(options.idleMs === undefined ? 0 : options.idleMs) }));
  const sandbox = {
    IS_WIN: !!options.win,
    IS_LINUX: !!options.linux,
    DATA_DIR: '/fake/data',
    os: { tmpdir: () => '/tmp' },
    path,
    fs: {
      existsSync: (p) => files.has(path.basename(String(p))),
      readFileSync: (p) => {
        const key = path.basename(String(p));
        if (!files.has(key)) {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        return files.get(key);
      },
      writeFileSync: (p, data) => { files.set(path.basename(String(p)), String(data)); },
    },
    process: {
      pid: 4242,
      env: Object.assign({}, options.env || {}),
      kill: (pid, sig) => { killed.push({ pid, sig }); return true; },
    },
    spawn: (cmd, args, opts) => {
      const child = {
        pid: 9000 + spawns.length,
        spawnargs: [cmd].concat(Array.isArray(args) ? args : []),
        handlers: {},
        killed: false,
        on(event, fn) { child.handlers[event] = fn; return child; },
        kill() { child.killed = true; },
      };
      spawns.push({ cmd, args: Array.isArray(args) ? args : [], opts: opts || {}, child });
      return child;
    },
    execFile: (cmd, args, opts, cb) => {
      execCalls.push({ cmd, args: Array.isArray(args) ? args : [], opts: opts || {} });
      const out = idleImpl(cmd, args) || {};
      cb(out.err || null, out.stdout === undefined ? '' : out.stdout, out.stderr || '');
    },
    log: (line) => { logs.push(String(line)); },
    sessionSyncBusy: (...args) => probe(...args),
    setInterval: (fn, ms) => {
      const id = { seq: ++timerSeq, fn, ms, cleared: false, unref() { this.unreffed = true; } };
      intervals.set(id.seq, id);
      return id;
    },
    clearInterval: (id) => {
      if (!id) return;
      id.cleared = true;
      intervals.delete(id.seq);
    },
    setTimeout: (fn, ms) => {
      const handle = { seq: ++timerSeq, fn, ms, cleared: false, unref() { this.unreffed = true; } };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (!handle) return;
      handle.cleared = true;
    },
    Date: { now: () => now },
  };
  vm.createContext(sandbox);
  vm.runInContext(sleepSource, sandbox, { filename: 'sleep-control.extracted.js' });
  return {
    sandbox,
    files,
    spawns,
    logs,
    killed,
    intervals,
    timers,
    execCalls,
    run: (code) => vm.runInContext(code, sandbox),
    tick: () => vm.runInContext('runSleepUntilDoneCheck()', sandbox),
    runTimers: async () => {
      const pending = timers.filter((t) => !t.cleared);
      timers.length = 0;
      for (const handle of pending) {
        handle.cleared = true;
        await handle.fn();
      }
    },
    setNow: (value) => { now = value; },
    getNow: () => now,
    setting: () => JSON.parse(files.get('sleep-mode.json')),
    sleepSpawns: () => spawns.filter((s) => s.cmd === 'rundll32.exe' || s.cmd === 'pmset' || s.cmd === 'systemctl'),
  };
}

test('休眠设置归一化：显示器休眠只在持续禁止休眠下生效', () => {
  const h = makeHarness();
  const normalize = (input) => plain(h.sandbox.normalizeSleepSettings(input));
  assert.deepEqual(normalize({ mode: 'keep', displaySleep: true }), { mode: 'keep', displaySleep: true });
  assert.deepEqual(normalize({ mode: 'keep', displaySleep: 1 }), { mode: 'keep', displaySleep: true });
  assert.deepEqual(normalize({ mode: 'keep' }), { mode: 'keep', displaySleep: false });
  assert.deepEqual(normalize({ mode: 'until-done', displaySleep: true }), { mode: 'until-done', displaySleep: false });
  assert.deepEqual(normalize({ mode: 'allow', displaySleep: true }), { mode: 'allow', displaySleep: false });
  assert.deepEqual(normalize({ mode: 'bogus', displaySleep: true }), { mode: 'allow', displaySleep: false });
  assert.deepEqual(normalize(null), { mode: 'allow', displaySleep: false });
});

test('Windows：三模式切换会重启或结束常驻 PowerShell 并传递正确标志位', () => {
  const h = makeHarness({ win: true });
  assert.equal(h.sandbox.applySleepMode('keep', true), true);
  assert.equal(h.spawns.length, 1);
  assert.equal(h.spawns[0].cmd, 'powershell');
  assert.ok(h.spawns[0].args.join(' ').includes('SetThreadExecutionState([uint32]2147483649)'), '允许显示器休眠只用 ES_SYSTEM_REQUIRED（0x80000001 必须用无符号 uint 传递）');
  const first = h.spawns[0].child;

  assert.equal(h.sandbox.applySleepMode('keep', false), true);
  assert.equal(first.killed, true, '切换显示器开关必须结束旧进程');
  assert.ok(h.spawns[1].args.join(' ').includes('SetThreadExecutionState([uint32]2147483651)'), '显示器保持唤醒同时带 ES_DISPLAY_REQUIRED（0x80000003 必须用无符号 uint 传递）');
  const second = h.spawns[1].child;

  assert.equal(h.sandbox.applySleepMode('allow', false), true);
  assert.equal(second.killed, true);
  assert.equal(h.spawns.length, 2);
  assert.equal(h.intervals.size, 0);
});

test('Linux：use sleep:idle 与 sleep 两种 inhibitor，允许休眠时结束进程组', () => {
  const h = makeHarness({ linux: true });
  assert.equal(h.sandbox.applySleepMode('keep', false), true);
  assert.equal(h.spawns[0].cmd, 'systemd-inhibit');
  assert.equal(h.spawns[0].args[0], '--what=sleep:idle');
  assert.equal(h.spawns[0].opts.detached, true);
  const first = h.spawns[0].child;

  assert.equal(h.sandbox.applySleepMode('keep', true), true);
  assert.deepEqual(h.killed[0], { pid: -first.pid, sig: 'SIGTERM' });
  assert.equal(h.spawns[1].args[0], '--what=sleep');
  const second = h.spawns[1].child;

  assert.equal(h.sandbox.applySleepMode('allow', false), true);
  assert.deepEqual(h.killed[1], { pid: -second.pid, sig: 'SIGTERM' });
});

test('macOS：防锁屏仅在显示器保持唤醒时运行，允许显示器休眠会关闭它', () => {
  const h = makeHarness();
  assert.equal(h.sandbox.applySleepMode('keep', false), true);
  assert.deepEqual(plain(h.spawns[0].args), ['-d', '-i', '-s', '-m']);
  assert.deepEqual(plain(h.spawns[1].args), ['-u', '-t', '300'], '显示器保持唤醒时启动防锁屏断言');
  assert.equal(h.intervals.size, 1, '防锁屏每 240s 续期');
  const antiLock = h.spawns[1].child;

  assert.equal(h.sandbox.applySleepMode('keep', true), true);
  assert.equal(antiLock.killed, true, '允许显示器休眠时停止防锁屏');
  const last = h.spawns[h.spawns.length - 1];
  assert.deepEqual(plain(last.args), ['-i', '-s', '-m'], '允许显示器休眠时去掉 -d');
  assert.equal(h.intervals.size, 0, '不再续期防锁屏');

  assert.equal(h.sandbox.applySleepMode('allow', false), true);
  assert.equal(last.child.killed, true);
});

test('用户空闲时长：三平台探测命令与输出解析', async () => {
  const win = makeHarness({ win: true, idleMs: 300000 });
  assert.equal(await win.run('getSystemIdleMs()'), 300000);
  assert.equal(win.execCalls[0].cmd, 'powershell');
  const ps = win.execCalls[0].args.join(' ');
  assert.ok(ps.includes('GetLastInputInfo') && ps.includes('WBSleepIdle'), 'Windows 通过 user32 GetLastInputInfo 读取最后输入时间');
  assert.ok(ps.includes('exit 3'), 'GetLastInputInfo 失败必须非零退出，不得当作空闲');
  assert.equal(win.run("parseSystemIdleMs('WARNING: demo\\n300000\\n')"), 300000, '允许 PowerShell 输出额外行，取最后一行整数');

  const mac = makeHarness({ execFile: () => ({ err: null, stdout: '+-o IOHIDSystem\n  "HIDIdleTime" = 12500000000\n' }) });
  assert.equal(await mac.run('getSystemIdleMs()'), 12500, 'ioreg HIDIdleTime 为纳秒');
  assert.equal(mac.execCalls[0].cmd, 'sh');
  assert.ok(mac.execCalls[0].args[1].includes('ioreg -c IOHIDSystem'));

  const linuxMs = makeHarness({ linux: true, idleMs: 42000 });
  assert.equal(await linuxMs.run('getSystemIdleMs()'), 42000, 'xprintidle 直接输出毫秒');
  assert.ok(linuxMs.execCalls[0].args[1].includes('xprintidle'));
  assert.ok(linuxMs.execCalls[0].args[1].includes('org.gnome.ScreenSaver.GetSessionIdleTime'), 'xprintidle 不可用时回退 GNOME ScreenSaver');

  const gnome = makeHarness({
    linux: true,
    execFile: () => ({ err: null, stdout: 'method return time=1 sender=:1.5 -> destination=:1.7\n   uint32 300\n' }),
  });
  assert.equal(await gnome.run('getSystemIdleMs()'), 300000, 'GNOME 返回秒，换算为毫秒');
});

test('用户空闲时长：命令失败或输出无法解析时返回 null 并按无法确认处理', async () => {
  const broken = makeHarness({ win: true, execFile: () => ({ err: new Error('timeout'), stdout: '' }) });
  assert.equal(await broken.run('getSystemIdleMs()'), null);
  assert.ok(broken.logs.filter((line) => line.includes('用户空闲时长探测失败')).length === 1, '连续失败只记一次日志');
  assert.equal(await broken.run('getSystemIdleMs()'), null);
  assert.equal(broken.logs.filter((line) => line.includes('用户空闲时长探测失败')).length, 1, '未恢复前不重复刷日志');

  const garbage = makeHarness({ win: true, idleMs: 'not-a-number' });
  assert.equal(await garbage.run('getSystemIdleMs()'), null);
});

test('会话结束后自动睡眠：全部会话结束且连续 5 分钟无操作才发起非强制睡眠并回到允许休眠', async () => {
  let idle = IDLE_5MIN - 1000;
  const h = makeHarness({ win: true, sessionSyncBusy: async () => false, execFile: () => ({ err: null, stdout: String(idle) }) });
  const base = h.getNow();
  assert.equal(h.sandbox.applySleepMode('until-done', false), true);
  assert.equal(h.intervals.size, 1, 'until-done 必须启动 daemon 看门狗');
  assert.equal(h.files.has('sleep-mode.json'), false, '未出结果前不写设置');
  assert.equal(h.spawns[0].child.killed, false);

  assert.equal(await h.tick(), 'waiting', '空闲未满 5 分钟只能等待，不得睡眠');
  assert.equal(h.timers.length, 0);
  assert.equal(h.sleepSpawns().length, 0);

  h.setNow(base + 1000);
  idle = IDLE_5MIN;
  assert.equal(await h.tick(), 'sleeping', '空闲满 5 分钟进入最终复核');
  assert.equal(h.intervals.size, 1, '复核完成前看门狗仍在运行');
  assert.equal(h.timers.length, 1);
  assert.equal(h.sleepSpawns().length, 0, '复核通过前不得发起睡眠');
  assert.equal(h.files.has('sleep-mode.json'), false);

  await h.runTimers();
  assert.equal(h.intervals.size, 0, '触发后停止看门狗');
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false }, '触发后落盘允许电脑休眠，唤醒后保持该模式');
  assert.equal(h.spawns[0].child.killed, true, '触发后释放防休眠进程');
  const sleep = h.sleepSpawns();
  assert.equal(sleep.length, 1);
  assert.deepEqual(plain([sleep[0].cmd, sleep[0].args]), ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,0,0']], 'Windows 使用非强制睡眠参数，尊重其他程序电源请求');
  assert.ok(h.logs.some((line) => line.includes('所有会话已结束且连续 300 秒无操作 自动进入睡眠并熄屏')));
});

test('会话结束后自动睡眠：会话重新运行会中止等待，结束后重新按空闲时长判定', async () => {
  let busy = true;
  let idle = 0;
  const h = makeHarness({ win: true, sessionSyncBusy: async () => busy, execFile: () => ({ err: null, stdout: String(idle) }) });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'busy');
  assert.equal(h.execCalls.length, 0, '会话运行中无需读取空闲时长');

  busy = false;
  idle = 2 * 60 * 1000;
  assert.equal(await h.tick(), 'waiting', '会话刚结束但用户 2 分钟前刚操作，需继续等到满 5 分钟');

  h.setNow(base + 10 * 1000);
  busy = true;
  assert.equal(await h.tick(), 'busy', '等待期间出现新会话，保持唤醒');
  assert.equal(h.timers.length, 0);

  busy = false;
  idle = IDLE_5MIN + 2000;
  assert.equal(await h.tick(), 'sleeping', '会话再次全部结束后，空闲已满 5 分钟可直接进入复核');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 1);
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false });
});

test('会话结束后自动睡眠：等待期间用户恢复操作会推迟触发，复核发现新操作则取消本次睡眠', async () => {
  let idle = 60 * 1000;
  const h = makeHarness({ win: true, sessionSyncBusy: async () => false, execFile: () => ({ err: null, stdout: String(idle) }) });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'waiting', '空闲仅 1 分钟只能等待');

  idle = IDLE_5MIN + 5000;
  assert.equal(await h.tick(), 'sleeping');
  idle = 1000; // 复核前用户移动鼠标
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 0, '复核发现新的用户操作必须取消本次睡眠');
  assert.equal(h.intervals.size, 1, '取消后继续监控');
  assert.equal(h.files.has('sleep-mode.json'), false, '取消后不改写设置，仍为会话结束后自动睡眠');
  assert.ok(h.logs.some((line) => line.includes('自动睡眠前复核未通过 检测到新的用户操作')));

  idle = IDLE_5MIN;
  h.setNow(base + 60 * 1000);
  assert.equal(await h.tick(), 'sleeping');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 1, '恢复满足条件后重新触发');
});

test('会话结束后自动睡眠：复核时会话重新运行同样取消本次睡眠', async () => {
  let busy = false;
  const h = makeHarness({ win: true, sessionSyncBusy: async () => busy, idleMs: IDLE_5MIN });
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'sleeping');
  busy = true;
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 0);
  assert.equal(h.intervals.size, 1);
  assert.equal(h.files.has('sleep-mode.json'), false);
  assert.ok(h.logs.some((line) => line.includes('自动睡眠前复核未通过 会话状态=运行中')));
});

test('会话结束后自动睡眠：切换模式会取消已排队的复核且不再发起睡眠', async () => {
  const h = makeHarness({ win: true, sessionSyncBusy: async () => false, idleMs: IDLE_5MIN });
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'sleeping');
  assert.equal(h.timers.length, 1);

  h.sandbox.applySleepMode('keep', false);
  assert.equal(h.intervals.size, 0);
  assert.equal(h.timers[0].cleared, true, '切换模式必须取消待执行的复核');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 0, '取消后不得再发起睡眠');
  assert.equal(h.files.has('sleep-mode.json'), false);
  assert.equal(await h.tick(), 'stopped');
});

test('会话结束后自动睡眠：空闲时长支持环境变量覆盖，设为 0 时满足条件即进入复核', async () => {
  const h = makeHarness({
    win: true,
    env: { WBS_SLEEP_UNTIL_DONE_IDLE_MS: '0' },
    sessionSyncBusy: async () => false,
  });
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'sleeping');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 1);
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false });
});

test('会话结束后自动睡眠：无法确认会话状态时保持唤醒，超过 10 分钟回退为允许休眠且不主动睡眠', async () => {
  let failBusy = true;
  const h = makeHarness({
    win: true,
    sessionSyncBusy: async () => {
      if (failBusy) throw new Error('无法确认会话状态 请连接客户端后重试');
      return false;
    },
    idleMs: IDLE_5MIN,
  });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);

  assert.equal(await h.tick(), 'unknown');
  assert.equal(h.intervals.size, 1, '无法确认时不能立刻放开休眠');
  assert.equal(h.files.has('sleep-mode.json'), false);

  h.setNow(base + 5 * 60 * 1000);
  assert.equal(await h.tick(), 'unknown');
  assert.equal(h.intervals.size, 1);
  assert.equal(h.sleepSpawns().length, 0);

  h.setNow(base + 10 * 60 * 1000);
  assert.equal(await h.tick(), 'allow');
  assert.equal(h.intervals.size, 0);
  assert.equal(h.sleepSpawns().length, 0, '无法确认时不得主动睡眠');
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false });
  assert.equal(h.spawns[0].child.killed, true);
  assert.ok(h.logs.some((line) => line.includes('无法确认会话状态或用户空闲超过 10 分钟 已恢复允许电脑睡眠 不主动睡眠')));
  assert.equal(h.run('sleepLastChange.type'), 'fallback', '无法确认回退必须与真正自动睡眠区分，供前端提示');
  assert.equal(h.run('sleepWatchPhase'), 'idle');
});

test('会话结束后自动睡眠：无法确认用户空闲时不得当作空闲，超过 10 分钟回退为允许休眠且不主动睡眠', async () => {
  const h = makeHarness({
    win: true,
    sessionSyncBusy: async () => false,
    execFile: () => ({ err: new Error('powershell 不可用'), stdout: '' }),
  });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);

  assert.equal(await h.tick(), 'unknown');
  assert.equal(h.timers.length, 0, '空闲无法确认时不得安排睡眠');
  assert.equal(h.files.has('sleep-mode.json'), false);
  assert.equal(h.spawns[0].child.killed, false, '无法确认期间保持防休眠');

  h.setNow(base + 10 * 60 * 1000);
  assert.equal(await h.tick(), 'allow');
  assert.equal(h.sleepSpawns().length, 0);
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false });
  assert.ok(h.logs.some((line) => line.includes('不主动睡眠')));
});

test('会话结束后自动睡眠：探测确认忙碌会重置无法确认计时', async () => {
  let phase = 'throw';
  const h = makeHarness({
    win: true,
    idleMs: IDLE_5MIN,
    sessionSyncBusy: async () => {
      if (phase === 'throw') throw new Error('无法确认会话状态');
      return true;
    },
  });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'unknown');

  h.setNow(base + 6 * 60 * 1000);
  phase = 'busy';
  assert.equal(await h.tick(), 'busy');

  phase = 'throw';
  h.setNow(base + 12 * 60 * 1000);
  assert.equal(await h.tick(), 'unknown', '忙碌后重新计时，6 分钟不应兜底');
  assert.equal(h.intervals.size, 1);

  h.setNow(base + 22 * 60 * 1000);
  assert.equal(await h.tick(), 'allow');
  assert.equal(h.intervals.size, 0);
});

test('会话结束后自动睡眠：探测未返回时不会并发重入', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = makeHarness({ win: true, sessionSyncBusy: () => pending });
  h.sandbox.applySleepMode('until-done', false);
  const first = h.tick();
  assert.equal(await h.tick(), 'skipped');
  release(true);
  assert.equal(await first, 'busy');
  assert.equal(h.intervals.size, 1);
});

test('restoreSleepMode：恢复 until-done 时归一化并启动看门狗', () => {
  const h = makeHarness({
    win: true,
    sleepFile: { mode: 'until-done', displaySleep: true },
    sessionSyncBusy: async () => true,
  });
  h.sandbox.restoreSleepMode();
  assert.equal(h.spawns.length, 1);
  assert.ok(h.spawns[0].args.join(' ').includes('SetThreadExecutionState([uint32]2147483651)'), 'until-done 不继承 displaySleep');
  assert.deepEqual(h.setting(), { mode: 'until-done', displaySleep: false });
  assert.equal(h.intervals.size, 1);
});

test('restoreSleepMode：keep 保留显示器设置，非法模式与缺失文件安全兜底', () => {
  const keep = makeHarness({ win: true, sleepFile: { mode: 'keep', displaySleep: true } });
  keep.sandbox.restoreSleepMode();
  assert.ok(keep.spawns[0].args.join(' ').includes('SetThreadExecutionState([uint32]2147483649)'));
  assert.equal(keep.intervals.size, 0);

  const bogus = makeHarness({ win: true, sleepFile: { mode: 'bogus', displaySleep: true } });
  bogus.sandbox.restoreSleepMode();
  assert.equal(bogus.spawns.length, 0);
  assert.deepEqual(bogus.setting(), { mode: 'allow', displaySleep: false });

  const empty = makeHarness({ win: true });
  empty.sandbox.restoreSleepMode();
  assert.equal(empty.spawns.length, 0);
  assert.equal(empty.files.has('sleep-mode.json'), false);

  const broken = makeHarness({ win: true, sleepFile: '{bad json' });
  broken.sandbox.restoreSleepMode();
  assert.equal(broken.spawns.length, 0);
  assert.deepEqual(broken.setting(), { mode: 'allow', displaySleep: false });
});

test('requestSystemSleep：三平台分别调用系统睡眠命令，Windows 不带强制参数', () => {
  const win = makeHarness({ win: true });
  assert.equal(win.sandbox.requestSystemSleep(), true);
  assert.deepEqual(plain([win.spawns[0].cmd, win.spawns[0].args]), ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,0,0']]);

  const linux = makeHarness({ linux: true });
  assert.equal(linux.sandbox.requestSystemSleep(), true);
  assert.deepEqual(plain([linux.spawns[0].cmd, linux.spawns[0].args]), ['systemctl', ['suspend']]);

  const mac = makeHarness();
  assert.equal(mac.sandbox.requestSystemSleep(), true);
  assert.deepEqual(plain([mac.spawns[0].cmd, mac.spawns[0].args]), ['pmset', ['sleepnow']]);
});

test('立即休眠已下线：无手动接口与调用入口', () => {
  assert.ok(!daemonSource.includes('/api/sleep-now'), 'daemon 不得保留手动立即休眠接口');
  assert.ok(!/function sleepNow\b/.test(daemonSource), 'daemon 不得保留手动立即休眠函数');
  const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
  assert.ok(!injectSource.includes('wbs-sleep-now'), '前端不得保留立即休眠按钮');
  assert.ok(!injectSource.includes('/api/sleep-now'), '前端不得调用立即休眠接口');
  assert.ok(!injectSource.includes('立即休眠'), '前端不得残留立即休眠文案');
});

test('休眠 API 读写统一走归一化设置并可查询 until-done 看门狗状态', () => {
  assert.match(daemonSource, /if \(req\.method === 'GET' && p === '\/api\/sleep-mode'\) \{\s*const st = readSleepModeSetting\(\);/);
  assert.match(daemonSource, /const setting = normalizeSleepSettings\(body\);\s*cancelSleepPendingProbe\(\);\s*if \(!applySleepMode\(setting\.mode, setting\.displaySleep\)\)/);
  assert.match(daemonSource, /writeSleepModeSetting\(setting\.mode, setting\.displaySleep\)/);
  assert.ok(daemonSource.includes('antiLock: !!sleepUserActivityTimer, untilDoneWatching: !!sleepUntilDoneTimer'));
  for (const field of ['pendingSleep: !!sleepPendingProbeTimer', 'keepAwakeError: sleepKeepAwakeError || null',
    'lastChange: sleepLastChange', 'status: sleepStatusSnapshot(Date.now())']) {
    assert.ok(daemonSource.includes(field), `休眠状态接口必须返回 ${field}`);
  }
});

test('Windows：防休眠命令使用无符号参数，子进程异常退出会落日志并记录界面可见原因', () => {
  // 回归：PowerShell 将 0x80000003 解析为有符号 Int32(-2147483645)，传给 uint 参数会抛
  // 转换异常但循环继续，SetThreadExecutionState 从未成功执行，导致 keep 模式仍会睡眠。
  const h = makeHarness({ win: true });
  assert.equal(h.sandbox.applySleepMode('keep', false), true);
  const spawnInfo = h.spawns[0];
  const ps = spawnInfo.args[spawnInfo.args.length - 1];
  assert.ok(ps.includes('SetThreadExecutionState([uint32]2147483651)'), '0x80000003 必须以无符号 uint 传递');
  assert.ok(!/SetThreadExecutionState\(0x/.test(ps), '不得再把十六进制字面量直接传给 uint 参数');
  assert.ok(ps.includes("$ErrorActionPreference='Stop'"), '异常必须终止脚本并回传失败');
  assert.ok(ps.includes('exit 2'), '首次设置返回 0 必须退出并回传失败');

  spawnInfo.child.handlers.exit(2);
  assert.ok(h.logs.some((line) => line.includes('保持唤醒进程异常退出 powershell code=2')), '异常退出必须写入日志');
  assert.equal(h.run('sleepPowershell'), null, '异常退出后释放持有进程引用');
  assert.equal(h.run('sleepKeepAwakeError'), 'powershell 异常退出 code=2', '异常退出原因必须暴露给界面');
});

test('Windows：防休眠进程异常退出后自动重启一次并清除错误提示', () => {
  const h = makeHarness({ win: true });
  assert.equal(h.sandbox.applySleepMode('keep', false), true);
  h.sandbox.writeSleepModeSetting('keep', false);
  const first = h.spawns[0].child;
  first.handlers.exit(2);
  assert.equal(h.run('sleepKeepAwakeError'), 'powershell 异常退出 code=2');
  assert.equal(h.timers.filter((t) => !t.cleared).length, 1, '异常退出后安排一次自动重启');
  assert.equal(h.spawns.length, 1);

  h.runTimers();
  assert.equal(h.spawns.length, 2, '自动重启拉起新的防休眠进程');
  assert.equal(h.spawns[1].cmd, 'powershell');
  assert.ok(h.spawns[1].args.join(' ').includes('SetThreadExecutionState([uint32]2147483651)'));
  assert.equal(h.run('sleepKeepAwakeError'), '', '重启成功后清除错误提示');
  assert.ok(h.logs.some((line) => line.includes('保持唤醒进程异常退出 已自动重启')));

  // 第二次再异常退出不再无限重试，只保留错误提示
  h.spawns[1].child.handlers.exit(2);
  assert.equal(h.run('sleepKeepAwakeError'), 'powershell 异常退出 code=2');
  assert.equal(h.timers.filter((t) => !t.cleared).length, 0, '自动重启只做一次，避免持续失败时反复拉起进程');
});

test('自动睡眠唤醒校验：真正挂起过才确认自动睡眠并保留允许电脑休眠', async () => {
  const h = makeHarness({ win: true, sessionSyncBusy: async () => false, idleMs: IDLE_5MIN });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'sleeping');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 1);
  assert.equal(h.run('sleepWatchPhase'), 'sleeping');
  const probe = h.timers.filter((t) => !t.cleared);
  assert.equal(probe.length, 1, '发起睡眠后安排唤醒校验');

  h.setNow(base + 2 * 60 * 1000); // 系统真正挂起，2 分钟后唤醒
  await h.runTimers();
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false }, '睡醒后保持允许电脑休眠');
  assert.equal(h.run('sleepLastChange.type'), 'auto-sleep');
  assert.equal(h.run('sleepWatchPhase'), 'idle');
  assert.equal(h.spawns.length, 2, '确认睡眠后不重启防休眠进程，只保留此前拉起的进程与睡眠请求');
  assert.equal(h.spawns.filter((s) => s.cmd === 'powershell').length, 1);
  assert.equal(h.intervals.size, 0);
  assert.ok(h.logs.some((line) => line.includes('已从自动睡眠恢复 当前为允许电脑睡眠')));
});

test('自动睡眠未生效：定时器准时触发说明系统没睡，恢复保持唤醒与监控并在冷却后重试', async () => {
  const h = makeHarness({ win: true, sessionSyncBusy: async () => false, idleMs: IDLE_5MIN });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'sleeping');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 1);
  assert.equal(h.run('sleepWatchPhase'), 'sleeping');

  h.setNow(base + 16000); // 15 秒校验准时触发：系统并未挂起
  await h.runTimers();
  assert.deepEqual(h.setting(), { mode: 'until-done', displaySleep: false }, '未生效时恢复会话结束后自动睡眠');
  assert.equal(h.run('sleepLastChange.type'), 'sleep-failed');
  assert.equal(h.run('sleepWatchPhase'), 'cooldown');
  assert.equal(h.intervals.size, 1, '恢复看门狗');
  assert.equal(h.spawns.length, 3, '重新拉起防休眠进程');
  assert.equal(h.spawns[2].cmd, 'powershell');
  assert.ok(h.logs.some((line) => line.includes('自动睡眠未生效 系统未进入睡眠 保持唤醒并将在 60 秒后重试')));

  h.setNow(base + 17000);
  assert.equal(await h.tick(), 'cooldown', '冷却期内不重复请求睡眠');
  assert.equal(h.sleepSpawns().length, 1);

  h.setNow(base + 16000 + 60000 + 1000);
  assert.equal(await h.tick(), 'sleeping', '冷却结束后重新进入复核');
  await h.runTimers();
  assert.equal(h.sleepSpawns().length, 2, '再次发起睡眠请求');
  assert.deepEqual(h.setting(), { mode: 'allow', displaySleep: false });
});

test('监控状态快照：忙碌 等待倒计时 无法确认与睡眠阶段', async () => {
  let busy = true;
  let idle = 2 * 60 * 1000;
  const h = makeHarness({ win: true, sessionSyncBusy: async () => busy, execFile: () => ({ err: null, stdout: String(idle) }) });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  const snap = () => plain(h.run('sleepStatusSnapshot(Date.now())'));

  assert.equal(snap().phase, 'idle', '刚开启尚未探测时为初始阶段');
  assert.equal(await h.tick(), 'busy');
  assert.equal(snap().phase, 'busy');
  assert.equal(snap().idleRemainingMs, null);

  busy = false;
  h.setNow(base + 1000);
  assert.equal(await h.tick(), 'waiting');
  let s = snap();
  assert.equal(s.phase, 'ended-waiting');
  assert.equal(s.idleMs, 2 * 60 * 1000);
  assert.equal(s.idleRemainingMs, 3 * 60 * 1000);
  h.setNow(base + 31000);
  s = snap();
  assert.equal(s.idleRemainingMs, 2 * 60 * 1000 + 30 * 1000, '两次探测之间按墙钟外推剩余等待时间');

  idle = IDLE_5MIN;
  h.setNow(base + 36000);
  assert.equal(await h.tick(), 'sleeping');
  s = snap();
  assert.equal(s.phase, 'sleeping');
  assert.equal(s.idleRemainingMs, null);
  await h.runTimers();
  assert.equal(snap().phase, 'sleeping', '等待唤醒校验期间仍显示正在进入睡眠');
  assert.equal(h.run('sleepPendingProbeTimer !== null'), true);
});

test('监控状态快照：无法确认时返回回退倒计时', async () => {
  const h = makeHarness({
    win: true,
    sessionSyncBusy: async () => { throw new Error('无法确认会话状态'); },
    idleMs: IDLE_5MIN,
  });
  const base = h.getNow();
  h.sandbox.applySleepMode('until-done', false);
  assert.equal(await h.tick(), 'unknown');
  let s = plain(h.run('sleepStatusSnapshot(Date.now())'));
  assert.equal(s.phase, 'unknown');
  assert.equal(s.unknownRemainingMs, 10 * 60 * 1000);
  h.setNow(base + 4 * 60 * 1000);
  s = plain(h.run('sleepStatusSnapshot(Date.now())'));
  assert.equal(s.unknownRemainingMs, 6 * 60 * 1000);
});

test('休眠界面新增文案在英文界面有完整译文', () => {
  const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '必须能定位英文词典与翻译函数');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const samples = [
    '不干预 由系统电源设置决定',
    '任一会话运行中保持唤醒 全部结束后且距最后一次操作满 5 分钟 自动睡眠并熄屏',
    '本页睡眠均指系统睡眠 不会进入硬盘休眠',
    '允许电脑睡眠',
    '持续禁止睡眠',
    '允许显示器睡眠',
    '禁止睡眠时 是否允许显示器单独黑屏',
    '监控中 会话运行中 保持唤醒',
    '全部会话已结束 距自动睡眠还差 2 分 10 秒',
    '全部会话已结束 即将自动睡眠',
    '无法确认会话状态或空闲 保持唤醒 将在 8 分 0 秒 后回退',
    '无法确认会话状态或空闲 保持唤醒',
    '自动睡眠未生效 保持唤醒 将在 50 秒 后重试',
    '条件已满足 正在进入睡眠',
    '监控中',
    '保持唤醒未生效 请重新选择模式',
    '保持唤醒进程异常退出 请重新选择模式',
    '无法确认会话状态或用户空闲 已恢复允许电脑睡眠 本次未主动睡眠',
    '已自动睡眠 当前为允许电脑睡眠',
  ];
  for (const text of samples) {
    const en = sandbox.wbsTranslateString(text, 'en');
    assert.ok(!/[\u4e00-\u9fff]/.test(en), `英文界面不得残留中文：${text} → ${en}`);
    assert.notEqual(en, text, `必须配置英文译文：${text}`);
  }
});

test('休眠状态行：按 daemon 返回阶段渲染文字、显隐与告警样式', () => {
  const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const s = injectSource.indexOf('function formatSleepRemain(ms) {');
  const e = injectSource.indexOf('// 同步防休眠状态：三模式 radio', s);
  assert.ok(s > 0 && e > s, '必须能定位状态行渲染函数');
  const el = { textContent: '', style: {}, classList: { classes: {}, toggle(name, on) { this.classes[name] = !!on; } } };
  const sandbox = {
    pcPane: { querySelector: (sel) => (sel === '#wbs-sleep-status' ? el : null) },
    wbsTranslateString: (t) => t,
    WBS_LANGUAGE: 'zh',
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(s, e), sandbox, { filename: 'sleep-status.extracted.js' });
  const render = (d) => {
    el.textContent = '';
    el.style = {};
    el.classList.classes = {};
    sandbox.updateSleepStatus(d);
    return { text: el.textContent, shown: el.style.display !== 'none', warn: !!el.classList.classes['is-warn'] };
  };

  let r = render({ mode: 'allow', pendingSleep: true, active: false, status: { phase: 'idle' } });
  assert.equal(r.text, '条件已满足 正在进入睡眠', '等待唤醒校验期间优先显示正在进入睡眠，不得报保持唤醒失效');
  assert.equal(r.warn, false);

  r = render({ mode: 'until-done', active: true, status: { phase: 'busy' } });
  assert.equal(r.text, '监控中 会话运行中 保持唤醒');
  assert.equal(r.warn, false);

  r = render({ mode: 'until-done', active: true, status: { phase: 'ended-waiting', idleRemainingMs: 130000 } });
  assert.equal(r.text, '全部会话已结束 距自动睡眠还差 2 分 10 秒');
  r = render({ mode: 'until-done', active: true, status: { phase: 'ended-waiting', idleRemainingMs: 0 } });
  assert.equal(r.text, '全部会话已结束 即将自动睡眠');

  r = render({ mode: 'until-done', active: true, status: { phase: 'unknown', unknownRemainingMs: 500000 } });
  assert.equal(r.text, '无法确认会话状态或空闲 保持唤醒 将在 8 分 20 秒 后回退');
  r = render({ mode: 'until-done', active: true, status: { phase: 'unknown', unknownRemainingMs: null } });
  assert.equal(r.text, '无法确认会话状态或空闲 保持唤醒');

  r = render({ mode: 'until-done', active: true, status: { phase: 'cooldown', cooldownRemainingMs: 48000 } });
  assert.equal(r.text, '自动睡眠未生效 保持唤醒 将在 48 秒 后重试');
  assert.equal(r.warn, true);

  r = render({ mode: 'until-done', active: true, status: { phase: 'sleeping' } });
  assert.equal(r.text, '条件已满足 正在进入睡眠');
  r = render({ mode: 'until-done', active: true, status: { phase: 'idle' } });
  assert.equal(r.text, '监控中');

  r = render({ mode: 'until-done', active: false, keepAwakeError: null, status: { phase: 'idle' } });
  assert.equal(r.text, '保持唤醒未生效 请重新选择模式');
  assert.equal(r.warn, true);
  r = render({ mode: 'until-done', active: false, keepAwakeError: 'powershell 异常退出 code=2', status: { phase: 'idle' } });
  assert.equal(r.text, '保持唤醒进程异常退出 请重新选择模式');
  assert.equal(r.warn, true);

  r = render({ mode: 'keep', active: true, keepAwakeError: null, status: { phase: 'idle' } });
  assert.equal(r.text, '', '持续禁止休眠正常生效时不额外占位');
  assert.equal(r.shown, false);
  r = render({ mode: 'keep', active: false, keepAwakeError: null, status: { phase: 'idle' } });
  assert.equal(r.text, '保持唤醒未生效 请重新选择模式');
  assert.equal(r.warn, true);

  r = render({ mode: 'allow', active: false, status: { phase: 'idle' } });
  assert.equal(r.text, '');
  assert.equal(r.shown, false);
});
