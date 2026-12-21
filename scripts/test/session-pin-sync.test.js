'use strict';

// 会话/工作区置顶跨账号同步：模块状态机、渲染进程官方 SDK 调用、
// daemon 中的目标解析/落库校验与 CodeDaddy 置顶字段写回。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createSessionPinSync, readPinsInRenderer, applyPinsInRenderer } = require('../session-pin-sync.js');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-pin-sync-'));
  return { dir, file: path.join(dir, 'session-pin-sync-test.json') };
}

function runRenderer(wb, fn, expected, actions) {
  return vm.runInNewContext('(' + fn.toString() + ')(expected, actions)', { window: { wb }, expected, actions });
}

function withRenderer(wb, fn) {
  return fn();
}

const clone = value => JSON.parse(JSON.stringify(value));

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replace(/\r\n/g, '\n');
}

// ── 渲染进程官方 SDK ──────────────────────────────────────────────
function makeRenderer({ profile, pinned = [], nextProfile, pinError, unpinMissing = false }) {
  const state = { profile: { ...profile }, pinned: pinned.slice(), calls: [] };
  const wb = {
    account: {
      profile: async () => {
        if (nextProfile) { const next = nextProfile(state.calls); if (next) state.profile = next; }
        return { ...state.profile };
      },
    },
    conversations: {
      listPinned: async () => state.pinned.map(id => ({ id })),
      pin: async id => {
        state.calls.push(['pin', id]);
        if (pinError) return { errorCode: pinError };
        state.pinned.unshift(id);
        return { success: true };
      },
    },
  };
  if (!unpinMissing) {
    wb.conversations.unpin = async id => {
      state.calls.push(['unpin', id]);
      state.pinned = state.pinned.filter(item => item !== id);
      return { success: true };
    };
  }
  return { wb, state };
}

const PROFILE_A = { uid: 'uid-a', type: 'personal', enterpriseId: '' };

test('渲染进程读取只认官方置顶列表且账号上下文一致', async () => {
  const { wb } = makeRenderer({ profile: PROFILE_A, pinned: ['s1', 's2'] });
  const ids = await runRenderer(wb, readPinsInRenderer, PROFILE_A, null);
  assert.deepEqual(ids, ['s1', 's2']);
  // 账号不一致（切号后渲染进程还停在旧账号）必须拒绝，不能把别人的置顶当基线。
  const mismatch = await runRenderer(wb, readPinsInRenderer, { ...PROFILE_A, uid: 'uid-b' }, null);
  assert.equal(mismatch, null);
  // 缺少官方接口返回 null，由上层保留待处理记录。
  const missing = await runRenderer({ account: { profile: async () => PROFILE_A } }, readPinsInRenderer, PROFILE_A, null);
  assert.equal(missing, null);
});

test('渲染进程置顶按源顺序反向插入，取消置顶与失败回读都能识别', async () => {
  const { wb, state } = makeRenderer({ profile: PROFILE_A, pinned: ['keep'] });
  const ok = await runRenderer(wb, applyPinsInRenderer, PROFILE_A, {
    pinSessions: ['a', 'b'], unpinSessions: ['keep'],
  });
  assert.equal(ok, true);
  assert.deepEqual(state.calls, [['pin', 'b'], ['pin', 'a'], ['unpin', 'keep']]);
  assert.deepEqual(state.pinned, ['a', 'b']);

  const failing = makeRenderer({ profile: PROFILE_A, pinned: [], pinError: 'PIN_FAILED' });
  const failed = await runRenderer(failing.wb, applyPinsInRenderer, PROFILE_A, { pinSessions: ['x'], unpinSessions: [] });
  assert.equal(failed, false, '官方接口返回错误码不能当作已置顶');

  const noUnpin = makeRenderer({ profile: PROFILE_A, pinned: ['x'], unpinMissing: true });
  const blocked = await runRenderer(noUnpin.wb, applyPinsInRenderer, PROFILE_A, { pinSessions: [], unpinSessions: ['x'] });
  assert.equal(blocked, false, '缺少官方取消置顶接口时不能假装成功');

  // 写入中途账号切换（用户切号）：立刻中止，不能把置顶写到另一个账号。
  const switching = makeRenderer({
    profile: PROFILE_A,
    pinned: [],
    nextProfile: calls => (calls.length ? { ...PROFILE_A, uid: 'uid-b' } : null),
  });
  const switched = await runRenderer(switching.wb, applyPinsInRenderer, PROFILE_A, {
    pinSessions: ['a', 'b'], unpinSessions: [],
  });
  assert.equal(switched, false);
  assert.equal(switching.state.calls.length, 1, '账号切换后不能继续写第二个会话');
});

// ── 同步状态机 ────────────────────────────────────────────────────
function makeCloud() {
  const store = {};
  const applied = [];
  let failApply = false;
  let readBlocked = new Set();
  let resolveImpl = async (source, target, ids) => ({
    sessions: ids.sessionIds.map(id => ({ sourceId: id, targetId: id })),
    spaces: ids.spaceIds.map(id => ({ sourceId: id, targetId: id })),
  });
  const clone = value => (value == null ? value : JSON.parse(JSON.stringify(value)));
  return {
    store,
    applied,
    setFail(value) { failApply = value; },
    blockRead(uid) { readBlocked.add(uid); },
    unblockRead(uid) { readBlocked.delete(uid); },
    setResolve(fn) { resolveImpl = fn; },
    read: async uid => {
      if (readBlocked.has(uid)) return null;
      return clone(store[uid] || { sessions: [], spaces: [] });
    },
    resolve: (source, target, ids) => resolveImpl(source, target, ids),
    apply: async (uid, actions) => {
      applied.push([uid, clone(actions)]);
      if (failApply) return false;
      const row = store[uid] || (store[uid] = { sessions: [], spaces: [] });
      for (const id of actions.unpinSessions) row.sessions = row.sessions.filter(item => item !== id);
      for (const id of actions.pinSessions) if (!row.sessions.includes(id)) row.sessions.push(id);
      for (const id of actions.unpinSpaces) row.spaces = row.spaces.filter(item => item !== id);
      for (const id of actions.pinSpaces) if (!row.spaces.includes(id)) row.spaces.push(id);
      return true;
    },
  };
}

test('共享池同 ID：置顶会话与工作区同步，取消置顶也能反向传播', async () => {
  const { dir, file } = tempFile();
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1', 's2'], spaces: ['sp1', 'sp2'] };
  cloud.store.B = { sessions: [], spaces: [] };
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });

  await sync.capture('A');
  assert.deepEqual(await sync.snapshot('A'), { sessions: ['s1', 's2'], spaces: ['sp1', 'sp2'] });
  assert.equal(await sync.sync('A', 'B'), true);
  assert.deepEqual(cloud.applied.at(-1), ['B', {
    pinSessions: ['s1', 's2'], unpinSessions: [], pinSpaces: ['sp1', 'sp2'], unpinSpaces: [],
  }]);
  assert.deepEqual(cloud.store.B, { sessions: ['s1', 's2'], spaces: ['sp1', 'sp2'] });
  assert.deepEqual(await sync.snapshot('B'), { sessions: ['s1', 's2'], spaces: ['sp1', 'sp2'] });

  // 在 B 取消 s1 与 sp1 的置顶，切回 A 时 A 也必须取消（双向，而不是只同步置顶）。
  cloud.store.B = { sessions: ['s2'], spaces: ['sp2'] };
  await sync.capture('B');
  assert.equal(await sync.sync('B', 'A'), true);
  assert.deepEqual(cloud.applied.at(-1), ['A', {
    pinSessions: [], unpinSessions: ['s1'], pinSpaces: [], unpinSpaces: ['sp1'],
  }]);
  assert.deepEqual(cloud.store.A, { sessions: ['s2'], spaces: ['sp2'] });
  // 目标已经是期望状态时重复同步不产生写操作。
  const before = cloud.applied.length;
  await sync.capture('A');
  await sync.sync('A', 'B');
  assert.equal(cloud.applied.length, before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('同步会话模式：按 lineage 映射到副本 ID，取消置顶映射回源账号', async () => {
  const { dir, file } = tempFile();
  const cloud = makeCloud();
  cloud.setResolve(async (source, target, ids) => {
    const map = source === 'A' && target === 'B' ? { a1: 'b1', a2: 'b2' } : source === 'B' && target === 'A' ? { b1: 'a1', b2: 'a2' } : {};
    const pair = (id) => (map[id] ? { sourceId: id, targetId: map[id] } : null);
    return { sessions: ids.sessionIds.map(pair).filter(Boolean), spaces: [] };
  });
  cloud.store.A = { sessions: ['a1', 'a2'], spaces: [] };
  cloud.store.B = { sessions: [], spaces: [] };
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });

  await sync.capture('A');
  assert.equal(await sync.sync('A', 'B'), true);
  assert.deepEqual(cloud.store.B.sessions, ['b1', 'b2'], '目标账号写的是副本 ID');

  cloud.store.B = { sessions: ['b2'], spaces: [] };
  await sync.capture('B');
  assert.equal(await sync.sync('B', 'A'), true);
  assert.deepEqual(cloud.applied.at(-1), ['A', {
    pinSessions: [], unpinSessions: ['a1'], pinSpaces: [], unpinSpaces: [],
  }]);
  assert.deepEqual(cloud.store.A.sessions, ['a2']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('目标未就绪或写入失败保留待处理记录，跨重启/恢复后继续投递', async () => {
  const { dir, file } = tempFile();
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1'], spaces: [] };
  cloud.store.B = { sessions: [], spaces: [] };
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');

  cloud.blockRead('B');
  assert.equal(await sync.sync('A', 'B'), false);
  assert.equal(cloud.applied.length, 0);
  let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.pending.B.sessions, ['s1'], '目标未就绪时必须落盘待处理');

  cloud.unblockRead('B');
  cloud.setFail(true);
  assert.equal(await sync.sync('A', 'B'), false);
  saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.pending.B.sessions, ['s1'], '写入失败不能清掉队列');
  assert.equal(cloud.store.B.sessions.length, 0);

  // 重新加载状态文件（模拟 daemon 重启）后仍能补投。
  cloud.setFail(false);
  const reloaded = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  assert.equal(await reloaded.flush('B'), true);
  assert.deepEqual(cloud.store.B.sessions, ['s1']);
  saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.pending.B, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A→B→C 连续切换时 B 未挂载也能用待处理目标 ID 把置顶传给 C', async () => {
  const { dir, file } = tempFile();
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1'], spaces: ['sp1'] };
  cloud.store.C = { sessions: [], spaces: [] };
  cloud.blockRead('B');
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  assert.equal(await sync.sync('A', 'B'), false);
  assert.equal(await sync.sync('B', 'C'), true);
  assert.deepEqual(cloud.store.C, { sessions: ['s1'], spaces: ['sp1'] });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('首次捕获不把历史状态当作取消置顶，损坏的状态文件按空状态启动', async () => {
  const { dir, file } = tempFile();
  fs.writeFileSync(file, '{bad json', { mode: 0o600 });
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1'], spaces: [] };
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.removals.A, { sessions: [], spaces: [] }, '没有历史基线时不能把别人的置顶记为取消');
  assert.deepEqual(saved.snapshots.A.sessions, ['s1']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── daemon 目标解析/写入校验（真实源码执行） ──────────────────────
function loadDaemonPinBlock({ kind, pool, rows, run, query, currentUid, ambiguous, mapTarget, cdpSend }) {
  const daemon = readSource('daemon.js');
  const start = daemon.indexOf('let sessionPinSync = null;');
  const end = daemon.indexOf('async function captureSessionPins()', start);
  assert.ok(start > 0 && end > start, 'daemon 置顶同步代码块必须存在');
  const context = {
    createSessionPinSync, readPinsInRenderer, applyPinsInRenderer, path,
    DATA_DIR: os.tmpdir(),
    PROFILE: { kind },
    cdp: { connected: true },
    log: () => {},
    currentAccount: () => ({ uid: currentUid, rawUid: currentUid, type: 'personal', enterpriseId: '' }),
    sessionAccountAmbiguous: uid => !!ambiguous,
    sqliteQuery: query,
    sqliteRun: run || (async () => ({ changes: 0 })),
    sqlPlaceholders: values => values.map(() => '?').join(','),
    isValidSessionId: id => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id),
    invalidateSpaceIndexCache: () => {},
    workspaceKeyOf: value => String(value || '').replace(/\\/g, '/').toLowerCase(),
    sharedSessionPoolEnabled: () => !!pool,
    resolveAutoCopyTargetId: (source, target, id) => (mapTarget ? mapTarget(source, target, id) : ''),
    cdpSend: cdpSend || (async () => ({ result: { value: null } })),
    setTimeout, clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(daemon.slice(start, end) +
    '\n__pin = { getSessionPinSync, sessionPinAccountReady, readPinSnapshotForAccount, resolveSpacePinTargets, resolvePinTargets, verifyPinState, applyPinActions };', context);
  return context.__pin;
}

test('共享池解析：同一会话/工作区 ID 在归属任一侧都映射到目标', async () => {
  const queries = [];
  const pin = loadDaemonPinBlock({
    kind: 'workbuddy', pool: true, currentUid: 'target',
    query: async (sql, params) => {
      queries.push([sql, params]);
      if (/FROM sessions WHERE id IN/.test(sql)) return [{ id: 's1', user_id: 'target' }, { id: 's2', user_id: 'target' }];
      if (/FROM spaces WHERE id IN/.test(sql)) return [{ id: 'sp1', user_id: 'source', name: 'WorkDaddy', primary_folder_path: 'E:/WorkDaddy' }];
      return [];
    },
  });
  const resolved = await pin.resolvePinTargets('source', 'target', { sessionIds: ['s1'], spaceIds: ['sp1'] });
  assert.deepEqual(clone(resolved.sessions), [{ sourceId: 's1', targetId: 's1' }]);
  assert.deepEqual(clone(resolved.spaces), [{ sourceId: 'sp1', targetId: 'sp1' }]);
});

test('同步会话模式解析：会话走自动复制映射，工作区按同目录匹配且排除非源账号行', async () => {
  const pin = loadDaemonPinBlock({
    kind: 'workbuddy', pool: false, currentUid: 'target',
    mapTarget: (source, target, id) => (source === 'source' && target === 'target' && id === 's1' ? 'copy1' : ''),
    query: async (sql, params) => {
      if (/FROM sessions WHERE id IN/.test(sql)) return [{ id: 's1', user_id: 'source' }, { id: 'copy1', user_id: 'target' }];
      if (/FROM spaces WHERE id IN/.test(sql)) {
        return [
          { id: 'sp1', user_id: 'source', name: 'WorkDaddy', primary_folder_path: 'E:/WorkDaddy' },
          { id: 'sp2', user_id: 'other', name: '课程', primary_folder_path: 'E:/课程' },
        ];
      }
      if (/FROM spaces WHERE user_id = \?/.test(sql)) {
        return [
          { id: 'tsp1', user_id: 'target', name: 'WorkDaddy 副本', primary_folder_path: 'e:/workdaddy' },
          { id: 'tsp2', user_id: 'target', name: '课程', primary_folder_path: 'E:/课程' },
        ];
      }
      return [];
    },
  });
  const resolved = await pin.resolvePinTargets('source', 'target', { sessionIds: ['s1', 'missing'], spaceIds: ['sp1', 'sp2'] });
  assert.deepEqual(clone(resolved.sessions), [{ sourceId: 's1', targetId: 'copy1' }]);
  assert.deepEqual(clone(resolved.spaces), [{ sourceId: 'sp1', targetId: 'tsp1' }], '不同目录大小写同一工作区可匹配；非源账号工作区不映射');
});

test('写入校验：目标行不存在或归属不对时不能算成功，CodeDaddy 置顶落库后可回读', async () => {
  const rows = new Map([['s1', { id: 's1', user_id: 'target', pinned: 0, pinned_at: null }], ['s2', { id: 's2', user_id: 'other', pinned: 0, pinned_at: null }]]);
  const runs = [];
  const pin = loadDaemonPinBlock({
    kind: 'codebuddy', pool: true, currentUid: 'target',
    query: async (sql, params) => {
      if (/pinned = 1 AND deleted_at IS NULL/.test(sql)) return [...rows.values()].filter(r => r.user_id === params[0] && r.pinned === 1);
      if (/SELECT id, pinned FROM sessions WHERE id IN/.test(sql)) {
        const ids = params.slice(0, -1);
        const who = params.at(-1);
        return [...rows.values()].filter(r => ids.includes(r.id) && r.user_id === who).map(r => ({ id: r.id, pinned: r.pinned }));
      }
      return [];
    },
    run: async (sql, params) => {
      runs.push([sql, params]);
      if (/pinned = 0, pinned_at = NULL/.test(sql)) {
        const row = rows.get(params[0]); if (row && row.user_id === params[1]) { row.pinned = 0; row.pinned_at = null; }
      } else if (/pinned = 1, pinned_at = \?/.test(sql)) {
        const row = rows.get(params[1]); if (row && row.user_id === params[2]) { row.pinned = 1; row.pinned_at = params[0]; }
      }
    },
  });
  assert.equal(await pin.applyPinActions('target', { pinSessions: ['s1'], unpinSessions: [], pinSpaces: [], unpinSpaces: [] }), true);
  assert.equal(rows.get('s1').pinned, 1);
  assert.ok(Number.isFinite(rows.get('s1').pinned_at));
  assert.equal(await pin.applyPinActions('target', { pinSessions: [], unpinSessions: ['s1'], pinSpaces: [], unpinSpaces: [] }), true);
  assert.equal(rows.get('s1').pinned, 0);
  assert.equal(rows.get('s1').pinned_at, null);
  // 行还属于旧账号（共享池归属尚未迁移）时更新 0 行，必须判失败并保留待处理。
  assert.equal(await pin.applyPinActions('target', { pinSessions: ['s2'], unpinSessions: [], pinSpaces: [], unpinSpaces: [] }), false);
  assert.equal(await pin.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: ['sp1'], unpinSpaces: [] }), false, 'CodeDaddy 没有工作区置顶');
  const snap = await pin.readPinSnapshotForAccount('target');
  assert.deepEqual(clone(snap), { sessions: [], spaces: [] });
  assert.ok(runs.length >= 2);
});

test('WorkBuddy 工作区置顶写入 spaces.pinned 并校验，渲染进程会话置顶走官方接口', async () => {
  const spaces = new Map([['sp1', { id: 'sp1', user_id: 'source', pinned: 0 }]]);
  const cdpExpressions = [];
  const pin = loadDaemonPinBlock({
    kind: 'workbuddy', pool: true, currentUid: 'target',
    query: async (sql, params) => {
      if (/SELECT id FROM spaces WHERE user_id/.test(sql)) return [...spaces.values()].filter(r => r.user_id === params[0] && r.pinned !== 0).map(r => ({ id: r.id }));
      if (/SELECT id, pinned FROM spaces WHERE id IN/.test(sql)) {
        const ids = params.slice(0, -1); const who = params.at(-1);
        return [...spaces.values()].filter(r => ids.includes(r.id) && r.user_id === who).map(r => ({ id: r.id, pinned: r.pinned }));
      }
      return [];
    },
    run: async (sql, params) => {
      if (/UPDATE spaces SET pinned/.test(sql)) {
        const row = spaces.get(params[2]);
        if (row && row.user_id === params[3]) row.pinned = params[0];
      }
    },
    cdpSend: async (method, payload) => {
      cdpExpressions.push(payload.expression);
      return { result: { value: /applyPinsInRenderer/.test(payload.expression) ? true : [] } };
    },
  });
  // 归属未迁移时写 spaces 0 行 → 校验必须失败，不能吞掉待处理。
  assert.equal(await pin.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: ['sp1'], unpinSpaces: [] }), false);
  spaces.get('sp1').user_id = 'target';
  assert.equal(await pin.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: ['sp1'], unpinSpaces: [] }), true);
  assert.equal(spaces.get('sp1').pinned, 1);
  const snap = await pin.readPinSnapshotForAccount('target');
  assert.deepEqual(clone(snap), { sessions: [], spaces: ['sp1'] });
  assert.equal(await pin.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: [], unpinSpaces: ['sp1'] }), true);
  assert.equal(spaces.get('sp1').pinned, 0);
  assert.equal(await pin.applyPinActions('target', { pinSessions: ['s1'], unpinSessions: [], pinSpaces: [], unpinSpaces: [] }), true);
  assert.match(cdpExpressions.at(-1), /applyPinsInRenderer/);
  assert.match(cdpExpressions.at(-1), /"pinSessions":\["s1"\]/);
});

// ── CodeDaddy 会话存储与原生 catalog 置顶字段 ─────────────────────
test('CodeDaddy 会话存储视图暴露 pinned/pinned_at 并把置顶差异写回', async () => {
  const { createCodeBuddySessionStore } = require('../codebuddy-session-store.js');
  const changes = [];
  const store = createCodeBuddySessionStore({
    readItems: async () => [{
      key: 'session:one',
      value: JSON.stringify({ conversationId: 'one', userId: 'u1', title: '会话', status: 'Done', pinned: 0 }),
    }],
    writeChanges: async list => { changes.push(...list); return { changed: list.length, skipped: 0, moved: 0, outcomes: [] }; },
  });
  const before = await store.all('SELECT id, pinned FROM sessions WHERE user_id = ?;', ['u1']);
  assert.equal(before.length, 1);
  assert.equal(before[0].pinned, 0);
  await store.run('UPDATE sessions SET pinned = 1, pinned_at = ? WHERE id = ? AND user_id = ?;', [1700000000000, 'one', 'u1']);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].before.pinned, 0);
  assert.equal(changes[0].after.pinned, 1);
  assert.equal(changes[0].after.pinnedAt, 1700000000000);
});

// ── 复制工作区继承置顶状态 ────────────────────────────────────────
test('同步/导入在目标账号登记工作区时沿用源工作区的置顶状态', async () => {
  const daemon = readSource('daemon.js');
  const start = daemon.indexOf('async function ensureAccountSpaceForWorkspace(');
  const end = daemon.indexOf('async function assignSessionSpace(', start);
  const inserted = [];
  const context = {
    codeBuddyFiles: null,
    path,
    log: () => {},
    workspaceKeyOf: value => String(value || '').replace(/\\/g, '/').toLowerCase(),
    probeSpacesColumns: async () => new Set(['id', 'user_id', 'name', 'primary_folder_path', 'create_folder_path', 'pinned', 'sort_order', 'created_at', 'updated_at', 'last_activity_at']),
    sqliteQuery: async (sql, params) => {
      if (/WHERE user_id = \?/.test(sql)) return [];
      if (/FROM spaces;/.test(sql)) {
        return [{ id: 'sp1', user_id: 'source', name: 'WorkDaddy', primary_folder_path: 'E:/WorkDaddy', create_folder_path: 'E:/WB/spaces/1', pinned: 1, sort_order: 2 }];
      }
      return [];
    },
    sqliteRun: async (sql, params) => {
      inserted.push(Object.fromEntries(sql.match(/\(([^)]+)\)/)[1].split(',').map((col, index) => [col.trim(), params[index]])));
      return { changes: 1 };
    },
    sqlPlaceholders: values => values.map(() => '?').join(','),
    crypto: { randomUUID: () => 'new-space-id' },
  };
  vm.createContext(context);
  vm.runInContext(daemon.slice(start, end) + '\n__ensure = ensureAccountSpaceForWorkspace;', context);
  const result = await context.__ensure('target', 'E:/WorkDaddy');
  assert.deepEqual(clone(result), { id: 'new-space-id', created: true });
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].pinned, 1, '源工作区已置顶时新建副本也要置顶');
  assert.equal(inserted[0].user_id, 'target');
});
