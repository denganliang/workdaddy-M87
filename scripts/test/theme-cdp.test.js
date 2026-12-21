'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const block = inject.match(/\/\/ __wbsThemeStateBlockStart([\s\S]*?)\/\/ __wbsThemeStateBlockEnd/);
assert.ok(block, 'inject theme state block must exist');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatchEvent(event) {
      const set = listeners.get(event.type);
      if (set) for (const fn of Array.from(set)) fn(event);
      return true;
    },
  };
}

function fakeClock() {
  let serial = 0;
  const timers = new Map();
  function add(fn, delay, repeat) {
    const id = ++serial;
    timers.set(id, { fn, delay: Number(delay) || 0, repeat: !!repeat });
    return id;
  }
  return {
    setTimeout: (fn, delay) => add(fn, delay, false),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, delay) => add(fn, delay, true),
    clearInterval: (id) => timers.delete(id),
    runNext() {
      const entry = Array.from(timers.entries()).sort((a, b) => a[1].delay - b[1].delay || a[0] - b[0])[0];
      if (!entry) return false;
      const [id, timer] = entry;
      if (timer.repeat) timers.set(id, timer);
      else timers.delete(id);
      timer.fn();
      return true;
    },
    size: () => timers.size,
  };
}

function createHarness(options = {}) {
  const clock = fakeClock();
  const window = fakeTarget();
  const document = fakeTarget();
  document.visibilityState = 'visible';
  const status = { textContent: '', dataset: {}, setAttribute(name, value) { this.dataset[name] = value; } };
  const inputs = ['system', 'default', 'dark', 'eye-care', 'cyber-purple', 'nebula'].map((value) => ({
    value,
    checked: false,
    closest() { return { classList: { toggle() {} } }; },
  }));
  const themePane = {
    querySelector(selector) { return selector === '#wbs-theme-status' ? status : null; },
    querySelectorAll(selector) { return selector.indexOf('input[name="wbs-theme"]') >= 0 ? inputs : []; },
  };
  const storage = new Map();
  const calls = [];
  const toasts = [];
  const dismissed = [];
  const disposers = [];
  let apiHandler = options.api || (() => Promise.resolve({ ok: true, current: 'default', themes: [] }));
  const sandbox = {
    CAPS: options.caps || { nativeComposer: false, themeTakeover: true },
    PROFILE_ID: options.profileId || 'codebuddy-cn',
    sessState: { themeTakeover: true },
    themePane,
    root: {},
    status,
    window,
    document,
    localStorage: {
      getItem: (key) => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    api(path, opts) {
      calls.push({ path, opts });
      return apiHandler(path, opts);
    },
    toast(message, isErr, targetRoot, level, id) {
      toasts.push({ message, isErr: !!isErr, level, id });
      return id || String(toasts.length);
    },
    dismissToast(id) { dismissed.push(id); },
    readNativeThemeId: () => null,
    syncGlassComposerTriggerBackgrounds() {},
    syncWallpaperCardVisibility() {},
    wbsTranslateString: (value) => value,
    WBS_LANGUAGE: 'zh',
    alive: true,
    setBuildTimeout: (fn, delay) => clock.setTimeout(fn, delay),
    setBuildInterval: (fn, delay) => clock.setInterval(fn, delay),
    clearTimeout: (id) => clock.clearTimeout(id),
    clearInterval: (id) => clock.clearInterval(id),
    listen(target, type, handler) {
      target.addEventListener(type, handler);
      disposers.push(() => target.removeEventListener(type, handler));
    },
    registerDisposer(fn) { disposers.push(fn); },
  };
  vm.createContext(sandbox);
  vm.runInContext(block[1] + `
    this.themeTest = {
      selectTheme: selectTheme,
      loadThemes: loadThemes,
      refreshThemeStatus: refreshThemeStatus,
      state: function () {
        return {
          currentThemeId: currentThemeId,
          themeSelectionSerial: themeSelectionSerial,
          themeApplyInFlight: themeApplyInFlight && themeApplyInFlight.id,
          themeQueuedThemeId: themeQueuedThemeId,
          themePendingThemeId: themePendingThemeId,
          themePendingPersisted: themePendingPersisted,
          themeSavedThemeId: themeSavedThemeId,
          themeAppliedThemeId: themeAppliedThemeId,
          themeStatus: themeStatus,
          themeToastPending: themeToastPending,
          themeRetryTimer: themeRetryTimer,
          themeSyncTimer: themeSyncTimer,
        };
      },
      pendingKey: THEME_PENDING_KEY,
    };
  `, sandbox);
  return {
    ...sandbox.themeTest,
    clock,
    window,
    document,
    status,
    storage,
    calls,
    toasts,
    dismissed,
    setApi(handler) { apiHandler = handler; },
    dispose() { for (const fn of disposers) fn(); },
  };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function applyCalls(harness) {
  return harness.calls.filter((call) => call.path === '/api/theme-apply');
}

function lastAppliedBody(harness) {
  const calls = applyCalls(harness);
  return JSON.parse(calls[calls.length - 1].opts.body);
}

test('快速连续选择合并为最新主题，旧响应不能报告成功', async () => {
  const first = deferred();
  const second = deferred();
  const requests = [first, second];
  const harness = createHarness({
    api(path, opts) {
      if (path === '/api/theme-apply') return requests.shift().promise;
      return Promise.resolve({ ok: true, current: 'default', themes: [] });
    },
  });

  harness.selectTheme('dark');
  harness.selectTheme('nebula');
  harness.selectTheme('eye-care');
  await flush();
  assert.equal(applyCalls(harness).length, 1);
  assert.equal(lastAppliedBody(harness).id, 'dark');
  assert.equal(harness.state().currentThemeId, 'eye-care');

  first.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
  await flush();
  assert.equal(applyCalls(harness).length, 2);
  assert.equal(lastAppliedBody(harness).id, 'eye-care');
  assert.deepEqual(harness.toasts, [], '过期主题不得弹出成功提示');

  second.resolve({ ok: true, id: 'eye-care', saved: true, applied: true });
  await flush();
  assert.equal(harness.state().currentThemeId, 'eye-care');
  assert.equal(harness.state().themeAppliedThemeId, 'eye-care');
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /已应用主题/);
});

test('相同主题在途时去重，旧请求失败不覆盖新选择', async () => {
  const first = deferred();
  const second = deferred();
  const requests = [first, second];
  const harness = createHarness({
    api(path) {
      if (path === '/api/theme-apply') return requests.shift().promise;
      return Promise.resolve({ ok: true, current: 'default', themes: [] });
    },
  });

  harness.selectTheme('dark');
  harness.selectTheme('dark');
  await flush();
  assert.equal(applyCalls(harness).length, 1);

  harness.selectTheme('nebula');
  first.reject(new Error('CDP 未连接'));
  await flush();
  assert.equal(harness.state().currentThemeId, 'nebula');
  assert.equal(harness.toasts.length, 0, '已被后续选择取代的 CDP 错误不得提示');
  assert.equal(applyCalls(harness).length, 2);

  second.resolve({ ok: true, id: 'nebula', saved: true, applied: true });
  await flush();
  assert.equal(harness.state().themeAppliedThemeId, 'nebula');
});

test('CDP 不可用时保存待应用主题，只提示一次并在重试成功后清除', async () => {
  let attempts = 0;
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      if (path === '/api/theme-apply') {
        attempts++;
        if (attempts === 1) {
          const error = new Error('CDP 未连接');
          error.payload = { ok: false, error: 'CDP 未连接' };
          return Promise.reject(error);
        }
        return Promise.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
      }
      throw new Error('unexpected path');
    },
  });

  harness.selectTheme('dark');
  await flush();
  let state = harness.state();
  assert.equal(state.currentThemeId, 'dark');
  assert.equal(state.themePendingThemeId, 'dark');
  assert.equal(state.themePendingPersisted, true);
  assert.equal(state.themeStatus, 'saved');
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /CDP 未连接/);
  assert.doesNotMatch(harness.toasts[0].message, /Error|stack|at /i);
  assert.ok(harness.storage.get(harness.pendingKey));

  harness.refreshThemeStatus();
  harness.refreshThemeStatus();
  await flush();
  assert.equal(harness.toasts.length, 1, '状态刷新不得重复弹出 CDP 提示');
  assert.ok(harness.clock.runNext(), '待应用主题必须安排自动重试');
  await flush();

  state = harness.state();
  assert.equal(state.themePendingThemeId, null);
  assert.equal(state.themeAppliedThemeId, 'dark');
  assert.equal(state.themeStatus, 'applied');
  assert.equal(harness.storage.has(harness.pendingKey), false);
  assert.deepEqual(harness.dismissed, ['wbs-theme-cdp-pending']);
  assert.match(harness.status.textContent, /已应用主题/);
});

test('daemon 已保存但未应用时显示双态，不虚报成功', async () => {
  let attempts = 0;
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'dark', saved: true, applied: false, state: 'saved', retryable: true, themes: [] });
      if (path === '/api/theme-apply') {
        attempts++;
        return Promise.resolve({ ok: true, id: 'dark', saved: true, applied: false, state: 'saved', reason: 'cdp-unavailable', retryable: true });
      }
      throw new Error('unexpected path');
    },
  });

  harness.selectTheme('dark');
  await flush();
  assert.equal(harness.state().themeStatus, 'saved');
  assert.equal(harness.state().themeAppliedThemeId, null);
  assert.match(harness.status.textContent, /已保存主题/);
  assert.match(harness.status.textContent, /未应用/);
  assert.equal(harness.toasts.length, 1);
  assert.doesNotMatch(harness.toasts[0].message, /已应用主题/);

  harness.refreshThemeStatus();
  await flush();
  assert.equal(attempts, 1, '单次状态刷新只应触发一个去重后的重试');
});

test('导航导致的上下文销毁按可恢复状态处理，不暴露内部异常', async () => {
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      const error = new Error('Execution context was destroyed at secret/internal/path.js:42');
      error.payload = { ok: false, error: error.message };
      return Promise.reject(error);
    },
  });

  harness.selectTheme('nebula');
  await flush();
  assert.equal(harness.state().themeStatus, 'saved');
  assert.equal(harness.state().themePendingThemeId, 'nebula');
  assert.equal(harness.toasts.length, 1);
  assert.doesNotMatch(harness.toasts[0].message, /secret|internal|path\.js|Execution context/i);
});

test('非 CDP 未知失败回退选择且只显示通用错误', async () => {
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      return Promise.reject(new Error('secret/internal/path.js:42'));
    },
  });

  harness.selectTheme('dark');
  await flush();
  assert.equal(harness.state().currentThemeId, 'default');
  assert.equal(harness.state().themePendingThemeId, null);
  assert.equal(harness.state().themeStatus, 'error');
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /主题应用失败 请重试/);
  assert.doesNotMatch(harness.toasts[0].message, /secret|internal|path\.js/);
});

test('daemon 取消过期主题时静默刷新，不误报为应用失败', async () => {
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      const error = new Error('主题切换已被后续操作取消');
      error.payload = { ok: false, error: error.message, code: 'THEME_SUPERSEDED' };
      return Promise.reject(error);
    },
  });

  harness.selectTheme('dark');
  await flush();
  assert.equal(harness.state().currentThemeId, 'default');
  assert.equal(harness.state().themePendingThemeId, null);
  assert.equal(harness.toasts.length, 0);
});

test('过期主题列表响应不能覆盖用户正在选择的新主题', async () => {
  const themes = deferred();
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return themes.promise;
      return Promise.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
    },
  });

  const loading = harness.loadThemes();
  harness.selectTheme('dark');
  themes.resolve({ ok: true, current: 'default', themes: [] });
  await Promise.all([loading, flush()]);
  assert.equal(harness.state().currentThemeId, 'dark');
  assert.equal(harness.state().themeAppliedThemeId, 'dark');
});

test('旧 daemon 的浅色 applied=false 仍视为已恢复官方浅色', async () => {
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      return Promise.resolve({ ok: true, id: 'default', applied: false, dark: false });
    },
  });

  harness.selectTheme('default');
  await flush();
  assert.equal(harness.state().themeStatus, 'applied');
  assert.equal(harness.state().themeAppliedThemeId, 'default');
  assert.equal(harness.state().themePendingThemeId, null);
});

test('在途重复选择同一主题只发送一次，响应后不产生额外重试', async () => {
  const request = deferred();
  let attempts = 0;
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      attempts++;
      return request.promise;
    },
  });

  harness.selectTheme('dark');
  harness.selectTheme('dark');
  await flush();
  assert.equal(attempts, 1);
  request.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
  await flush();
  assert.equal(attempts, 1);
  assert.equal(harness.state().themePendingThemeId, null);
  assert.equal(harness.state().themeStatus, 'applied');
  assert.equal(harness.clock.size(), 0);
});

test('CDP 请求挂起时先显示单条保存提示，但不重复发送请求', async () => {
  const request = deferred();
  let attempts = 0;
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      attempts++;
      return request.promise;
    },
  });

  harness.selectTheme('dark');
  await flush();
  assert.equal(harness.toasts.length, 0);
  assert.ok(harness.clock.runNext());
  await flush();
  assert.equal(attempts, 1);
  assert.equal(harness.state().themeStatus, 'saved');
  assert.equal(harness.toasts.length, 1);
  assert.match(harness.toasts[0].message, /主题已保存/);

  request.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true });
  await flush();
  assert.equal(harness.state().themeStatus, 'applied');
  assert.equal(harness.state().themePendingThemeId, null);
});

test('重连事件会刷新状态并恢复导航前保存的主题', async () => {
  const harness = createHarness({
    api(path) {
      if (path === '/api/themes') return Promise.resolve({ ok: true, current: 'default', themes: [] });
      return Promise.reject(new Error('本地 API 尚未连接'));
    },
  });
  harness.selectTheme('dark');
  await flush();
  assert.equal(harness.state().themePendingThemeId, 'dark');

  harness.setApi(() => Promise.resolve({ ok: true, id: 'dark', saved: true, applied: true, dark: true }));
  harness.window.dispatchEvent({ type: 'workdaddy:cdp-status', detail: { connected: true } });
  await flush();
  assert.ok(harness.clock.runNext());
  await flush();
  assert.equal(harness.state().themeAppliedThemeId, 'dark');
  assert.equal(harness.state().themePendingThemeId, null);
});
