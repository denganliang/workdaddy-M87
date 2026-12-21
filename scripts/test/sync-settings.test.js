'use strict';

// 同步设置的三档模式与目标账号：只测 lib 层，不启 daemon，不占端口。
// 三档只存两档，pool 由共享池开关表达；目标账号按 会话 > 工作区 > default 解析。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../lib.js');

function temporaryDataDir(t, autoCopy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (autoCopy !== undefined) {
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy: autoCopy }, null, 2));
  }
  return root;
}

function readRawAutoCopy(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')).autoCopy;
}

// 一份只有四个集合字段的 version 2 配置：模拟升级前写下的 meta。
function legacyVersionTwo(overrides) {
  return Object.assign({
    version: 2,
    allSessions: false,
    sessions: {
      'lineage-a': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-a' }] },
      'lineage-b': { enabled: false, createdAt: 2, members: [{ uid: 'uid-a', id: 'sess-b' }] },
    },
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-a', 'sess-b': 'lineage-b' } },
    workspaces: {},
    copies: {},
  }, overrides || {});
}

test('全新目录读配置默认 off 且目标账号不限', (t) => {
  const dataDir = temporaryDataDir(t);
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.mode, 'off');
  assert.equal(config.targets.default, null);
  assert.deepEqual(config.targets.workspaces, {});
  assert.deepEqual(config.targets.sessions, {});
});

test('旧 meta 补齐 mode 与 targets 后回写一次', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  const first = lib.readAutoCopyConfig(dataDir);
  assert.equal(first.mode, 'off');
  assert.equal(first.targets.default, null);
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.version, 2);
  assert.equal(written.mode, 'off');
  assert.deepEqual(written.targets, { default: null, workspaces: {}, sessions: {} });
  // 补齐字段不能丢掉已有规则。
  assert.ok(written.sessions['lineage-a']);
  // 已经把 mtime 拨到过去；再读一次仍然不回写，说明补齐只发生一次。
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(dataDir, 'meta.json'), past, past);
  const before = fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs;
  lib.readAutoCopyConfig(dataDir);
  assert.equal(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs, before);
});

// 没有任何规则的老配置（升级前从没配过东西）：modeChosen 缺省仍补成 false。
function legacyVersionTwoWithoutRules(overrides) {
  return legacyVersionTwo(Object.assign({ sessions: {}, sessionIndex: {}, workspaces: {} }, overrides || {}));
}

test('旧 meta 补齐 modeChosen 只写一次，选档即视为做过首次选择', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwoWithoutRules());
  // 首次读：modeChosen 缺省补成 false，并触发一次回写。
  assert.equal(lib.readAutoCopyConfig(dataDir).modeChosen, false);
  assert.equal(readRawAutoCopy(dataDir).modeChosen, false);
  // 补齐过一次后不再回写。
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(dataDir, 'meta.json'), past, past);
  const before = fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs;
  lib.readAutoCopyConfig(dataDir);
  assert.equal(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs, before);
  // 选档（带 mode）自动置 true：首次进入的卡片不再出现。
  lib.setAutoCopySettings(dataDir, { mode: 'session' });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.mode, 'session');
  assert.equal(config.modeChosen, true);
  // 只有显式传 false 才写回未选择。
  lib.setAutoCopySettings(dataDir, { modeChosen: false });
  assert.equal(lib.readAutoCopyConfig(dataDir).modeChosen, false);
});

test('模式只接受 off 与 session', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  assert.throws(() => lib.setAutoCopyMode(dataDir, 'bogus'), /无效的同步模式/);
  assert.throws(() => lib.setAutoCopyMode(dataDir, 'pool'), /无效的同步模式/);
  lib.setAutoCopyMode(dataDir, 'session');
  assert.equal(lib.readAutoCopyConfig(dataDir).mode, 'session');
  lib.setAutoCopyMode(dataDir, 'off');
  assert.equal(lib.readAutoCopyConfig(dataDir).mode, 'off');
});

test('default 为 null 时任何目标账号都允许', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: null });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.targets.default, null);
  assert.equal(lib.resolveAutoCopyTargets(config, {}), null);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-x', {}), true);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-y', { workspace: 'D:/proj' }), true);
});

test('default 为空数组时任何目标账号都不允许', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: [] });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.deepEqual(config.targets.default, []);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, {}), []);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-x', {}), false);
});

test('工作区名单只覆盖本工作区', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:\\work\\proj', uids: ['uid-b'] });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.deepEqual(config.targets.workspaces['D:/work/proj'], ['uid-b']);
  // 工作区会话只允许 uid-b。
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'D:/work/proj/' }), true);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-a', { workspace: 'D:/work/proj' }), false);
  // 其他工作区回到 default，只允许 uid-a。
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-a', { workspace: 'D:/other' }), true);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'D:/other' }), false);
});

test('会话名单压过工作区与 default', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'session', key: 'lineage-a', uids: ['uid-c'] });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.deepEqual(config.targets.sessions['lineage-a'], ['uid-c']);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-c', { lineageId: 'lineage-a', workspace: 'D:/work/proj' }), true);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { lineageId: 'lineage-a', workspace: 'D:/work/proj' }), false);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-a', { lineageId: 'lineage-a', workspace: 'D:/work/proj' }), false);
  // 没有会话名单的会话仍按工作区解析。
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { lineageId: 'lineage-b', workspace: 'D:/work/proj' }), true);
});

test('会话名单不接受不存在的会话规则', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  assert.throws(
    () => lib.setAutoCopyTargets(dataDir, { scope: 'session', key: 'lineage-missing', uids: ['uid-a'] }),
    /会话同步规则不存在/
  );
  assert.throws(() => lib.setAutoCopyTargets(dataDir, { scope: 'other', uids: ['uid-a'] }), /无效的目标账号范围/);
  assert.deepEqual(lib.readAutoCopyConfig(dataDir).targets.sessions, {});
});

test('全量同步档下单条关闭生效', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  // enabled:false 只是「非显式开启」的哨兵；用户关闭必须显式写到 userDisabled 上。
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-b', enabled: false });
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.equal(rules.allSessions, true);
  assert.deepEqual(rules.disabledSessionIds, ['sess-b']);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-a', cwd: 'D:/x' }), true);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-b', cwd: 'D:/x' }), false);
  // 未登记在索引里的会话在全量档下仍然同步。
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-new', cwd: 'D:/y' }), true);
  assert.equal(lib.isAutoCopySessionSelected(rules, null), false);
});

test('规则对象带回 mode 与 targets 且可安全修改', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ mode: 'session' }));
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.equal(rules.mode, 'session');
  assert.deepEqual(rules.targets.default, ['uid-a']);
  rules.targets.default.push('uid-mutated');
  assert.deepEqual(lib.readAutoCopyConfig(dataDir).targets.default, ['uid-a']);
});

// ---- userDisabled：用户显式关闭与 enabled 哨兵是两件事 ----

test('enabled:false 是哨兵，不等于用户关闭', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  // lineage-b 只有 enabled:false（无 userDisabled），仍是「非显式开启」而非禁用。
  assert.deepEqual(rules.disabledSessionIds, []);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-b', cwd: 'D:/x' }), true);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-branch', cwd: 'D:/y' }), true);
});

test('用户关闭只写 userDisabled，不改 enabled', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  // sess-a 的 lineage 原本是 enabled:true（用户显式开启），关掉后 enabled 必须保持 true。
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: false });
  const lineage = readRawAutoCopy(dataDir).sessions['lineage-a'];
  assert.equal(lineage.userDisabled, true);
  assert.equal(lineage.enabled, true);
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual(rules.disabledSessionIds, ['sess-a']);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-a', cwd: 'D:/x' }), false);
});

test('关闭再开启是对称的', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: false });
  assert.equal(lib.isAutoCopySessionSelected(lib.getAutoCopyRules(dataDir, 'uid-a'), { id: 'sess-a', cwd: 'D:/x' }), false);
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  const lineage = readRawAutoCopy(dataDir).sessions['lineage-a'];
  assert.equal(lineage.userDisabled, false);
  assert.equal(lineage.enabled, true);
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual(rules.disabledSessionIds, []);
  assert.equal(lib.isAutoCopySessionSelected(rules, { id: 'sess-a', cwd: 'D:/x' }), true);
});

test('全量档下从未建过 lineage 的会话也能显式关闭并重新连接', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  const before = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.equal(lib.isAutoCopySessionSelected(before, { id: 'sess-new', cwd: 'D:/x' }), true, '全量档默认同步新会话');
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-new', enabled: false });
  const after = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual(after.disabledSessionIds, ['sess-new'], '首次关闭也必须进禁用名单');
  assert.equal(lib.isAutoCopySessionSelected(after, { id: 'sess-new', cwd: 'D:/x' }), false);
  const config = lib.readAutoCopyConfig(dataDir);
  const lineageId = config.sessionIndex['uid-a']['sess-new'];
  assert.ok(lineageId, '关闭要建立索引，否则后续重连找不到规则');
  const lineage = config.sessions[lineageId];
  assert.equal(lineage.userDisabled, true);
  assert.equal(lineage.enabled, false, '新建时 enabled 用非显式开启哨兵');
  assert.ok(lineage.members.some((member) => member.uid === 'uid-a' && member.id === 'sess-new'));
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-new', enabled: true });
  const reopened = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual(reopened.disabledSessionIds, []);
  assert.equal(lib.isAutoCopySessionSelected(reopened, { id: 'sess-new', cwd: 'D:/x' }), true);
  assert.equal(readRawAutoCopy(dataDir).sessions[lineageId].userDisabled, false);
});

test('按 sessionId 解析 lineageId 后写会话名单', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  // POST 层的 scope:'session' 用 sessionId + uid 解析 lineageId，这里测 lib 层的解析与写入。
  const resolved = lib.getAutoCopySession(dataDir, 'uid-a', 'sess-a');
  assert.equal(resolved.lineageId, 'lineage-a');
  lib.setAutoCopyTargets(dataDir, { scope: 'session', key: resolved.lineageId, uids: ['uid-b'] });
  assert.deepEqual(lib.readAutoCopyConfig(dataDir).targets.sessions, { 'lineage-a': ['uid-b'] });
  // 没有 lineage 的会话解析不到，直接写 sessionId 会被当成不存在的规则拒绝。
  assert.equal(lib.getAutoCopySession(dataDir, 'uid-a', 'sess-missing').lineageId, null);
  assert.throws(
    () => lib.setAutoCopyTargets(dataDir, { scope: 'session', key: 'sess-missing', uids: ['uid-b'] }),
    /会话同步规则不存在/
  );
});

test('工作区空名单不回落 default', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: [] });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.deepEqual(config.targets.workspaces['D:/work/proj'], []);
  // 空数组表示明确不同步任何账号，不能被当成「未设置」回落 default。
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-a', { workspace: 'D:/work/proj' }), false);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-a', { workspace: 'D:/other' }), true);
});

test('重建 v1 配置时清掉失效的会话名单', (t) => {
  const dataDir = temporaryDataDir(t, {
    version: 1,
    mode: 'session',
    targets: { default: ['uid-a'], workspaces: { 'D:/work/proj': ['uid-b'] }, sessions: { 'old-lineage': ['uid-c'] } },
    sessions: { 'uid-a': { 'sess-a': { enabled: true } } },
    workspaces: {},
    copies: {},
  });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.mode, 'session');
  assert.deepEqual(config.targets.default, ['uid-a']);
  assert.deepEqual(config.targets.workspaces['D:/work/proj'], ['uid-b']);
  // 重建后 lineageId 全部重生，旧会话名单的键必然失效，必须清空。
  assert.deepEqual(config.targets.sessions, {});
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.version, 2);
  assert.deepEqual(written.targets.sessions, {});
  assert.ok(Object.keys(written.sessions).length >= 1);
});

test('setAutoCopySettings 一次写盘，档位与全量开关同时生效', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  const result = lib.setAutoCopySettings(dataDir, { mode: 'session', allSessions: true });
  assert.deepEqual(result, { mode: 'session', allSessions: true, modeChosen: true });
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.mode, 'session');
  assert.equal(written.allSessions, true);
  assert.throws(() => lib.setAutoCopySettings(dataDir, { mode: 'pool' }), /无效的同步模式/);
  // 只给一半字段时另一半保持原值。
  lib.setAutoCopySettings(dataDir, { mode: 'off' });
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.mode, 'off');
  assert.equal(config.allSessions, true);
});

test('同步会话档读配置时按全量生效，旧版本的中途态不会停成已连接 0', (t) => {
  // 旧版本可能写下「档位已切、全量开关未跟」：界面停在同步会话，但一行都没连。
  // 同步会话档的语义就是所有已有会话和新会话都同步，读取时以档位为准。
  const stale = Object.assign(legacyVersionTwo(), {
    mode: 'session',
    modeChosen: true,
    targets: { default: null, workspaces: {}, sessions: {} },
  });
  const dataDir = temporaryDataDir(t, stale);
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.mode, 'session');
  assert.equal(config.allSessions, true);
  assert.equal(lib.getAutoCopyRules(dataDir, 'uid-a').allSessions, true);

  // 关闭档不继承这个推论：关掉同步后档位是 off，全量开关按盘上原值。
  const offDir = temporaryDataDir(t, Object.assign(legacyVersionTwo(), {
    mode: 'off',
    modeChosen: true,
    targets: { default: null, workspaces: {}, sessions: {} },
  }));
  assert.equal(lib.readAutoCopyConfig(offDir).allSessions, false);
});

test('非法 mode 读配置时回写修正', (t) => {
  const dataDir = temporaryDataDir(t, Object.assign(legacyVersionTwo(), { mode: 'bogus', targets: { default: null, workspaces: {}, sessions: {} } }));
  assert.equal(lib.readAutoCopyConfig(dataDir).mode, 'off');
  assert.equal(readRawAutoCopy(dataDir).mode, 'off');
  // 修正过一次后不再反复回写。
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(dataDir, 'meta.json'), past, past);
  const before = fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs;
  lib.readAutoCopyConfig(dataDir);
  assert.equal(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs, before);
});

// ---- 列表行 / 计划判定 / 孤儿名单：与 isAutoCopySessionSelected 保持同一口径 ----

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

test('会话列表行用 isAutoCopySessionSelected 判定，不再用 sessionIds 集合', () => {
  // 列表行必须和计划判定同源：全量档下 enabled:false 的哨兵显示「未同步」、
  // 用户显式关闭的会话显示「已同步」都是这两处口径分叉造成的。
  const start = daemonSource.indexOf('const allSessions = dedupeAutoCopySessionRows(');
  assert.ok(start > 0, '会话列表构建段必须可定位');
  const end = daemonSource.indexOf('const sessions = rangeMs', start);
  assert.ok(end > start, '会话列表构建段必须有明确结束位置');
  const slice = daemonSource.slice(start, end);
  assert.match(slice, /autoCopySession: isAutoCopySessionSelected\(/);
  assert.match(slice, /disabledSessionIds: rules\.disabledSessionIds/);
  // 同一段里不得再有第二处按 sessionIds 集合写 autoCopySession。
  assert.ok(!slice.includes('rules.sessions.has('), '列表行不得再用 rules.sessions.has( 判定 autoCopySession');
  assert.equal((slice.match(/autoCopySession:/g) || []).length, 1, 'autoCopySession 只能被赋值一次');
});

test('GET /api/sessions/sync-settings 的 payload 带 disabledSessionIds', () => {
  const start = daemonSource.indexOf('const syncSettingsPayload = () => {');
  assert.ok(start > 0, 'syncSettingsPayload 必须可定位');
  const end = daemonSource.indexOf('if (req.method === \'GET\') return json(res, 200, syncSettingsPayload());', start);
  assert.ok(end > start);
  const slice = daemonSource.slice(start, end);
  // 前端只靠这份名单把 userDisabled 的会话纠正成「未同步」。
  assert.match(slice, /disabledSessionIds/);
  assert.match(slice, /userDisabled !== true/);
  assert.match(slice, /^\s*disabledSessionIds,$/m);
});

// daemon 是启动脚本，不能被 require；把函数体原样放进沙箱执行，验证真实行为。
function loadHasRunnableAutoCopy() {
  const start = daemonSource.indexOf('function hasRunnableAutoCopy(rules) {');
  assert.ok(start > 0, 'hasRunnableAutoCopy 必须存在');
  const end = daemonSource.indexOf('\n}\n', start);
  assert.ok(end > start);
  const body = daemonSource.slice(start, end + 2);
  const sandbox = {};
  vm.runInNewContext(body + '\n__fn = hasRunnableAutoCopy;', sandbox);
  return sandbox.__fn;
}

test('hasRunnableAutoCopy：全量档恒为可运行，逐条档全关后不再起任务', () => {
  const hasRunnable = loadHasRunnableAutoCopy();
  // 全量档下还有未建档的新会话，即便已索引会话全被关闭也仍有任务可跑。
  assert.equal(hasRunnable({ allSessions: true, sessionIds: ['sess-a'], disabledSessionIds: ['sess-a'], workspaces: [] }), true);
  assert.equal(hasRunnable({ allSessions: false, sessionIds: ['sess-a', 'sess-b'], disabledSessionIds: ['sess-a', 'sess-b'], workspaces: [] }), false);
  // 还有一条没关就该跑。
  assert.equal(hasRunnable({ allSessions: true, sessionIds: ['sess-a', 'sess-b'], disabledSessionIds: ['sess-b'], workspaces: [] }), true);
  assert.equal(hasRunnable({ allSessions: false, sessionIds: ['sess-a', 'sess-b'], disabledSessionIds: ['sess-b'], workspaces: [] }), true);
  // 全量档下没有索引可判，仍按有规则处理，避免漏同步未建档的会话。
  assert.equal(hasRunnable({ allSessions: true, sessionIds: [], disabledSessionIds: [], workspaces: [] }), true);
  assert.equal(hasRunnable({ allSessions: false, sessionIds: [], disabledSessionIds: [], workspaces: ['D:/work/proj'] }), true);
  assert.equal(hasRunnable({}), false);
  // 两处调用点都换成新判定，不再看 sessionIds.length。
  const callSites = daemonSource.match(/hasRunnableAutoCopy\(/g) || [];
  assert.ok(callSites.length >= 3, '定义 1 处 + 调用至少 2 处');
  assert.match(daemonSource, /!sharedSessionPoolEnabled\(\) && hasRunnableAutoCopy\(rules\)/);
  assert.match(daemonSource, /return !!\(hasRunnableAutoCopy\(rules\) \|\| pendingToSource\);/);
});

test('删除 lineage 时同步清掉 targets.sessions 的孤儿键', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  lib.setAutoCopyTargets(dataDir, { scope: 'session', key: 'lineage-a', uids: ['uid-b'] });
  assert.deepEqual(readRawAutoCopy(dataDir).targets.sessions, { 'lineage-a': ['uid-b'] });
  // 最后一个成员被摘掉后 lineage 会被清理，按 lineageId 存的名单必须一起走。
  assert.equal(lib.removeAutoCopySession(dataDir, 'uid-a', 'sess-a'), true);
  const written = readRawAutoCopy(dataDir);
  assert.equal(written.sessions['lineage-a'], undefined);
  assert.deepEqual(written.targets.sessions, {}, 'lineage 删掉后 targets.sessions 不得留下孤儿键');
  // 其他 lineage 的名单不受影响。
  lib.setAutoCopyTargets(dataDir, { scope: 'session', key: 'lineage-b', uids: ['uid-c'] });
  lib.removeAutoCopyAccount(dataDir, 'uid-a');
  const afterAccountRemoval = readRawAutoCopy(dataDir);
  assert.deepEqual(afterAccountRemoval.sessions, {});
  assert.deepEqual(afterAccountRemoval.targets.sessions, {});
});

test('开启会话时索引悬空会重新建档并挂回 config.sessions', (t) => {
  // 索引指向的 lineage 已被清理：此时再开启必须换新 id 并挂进 sessions，
  // 否则新 lineage 成了不可达对象，后续既关不掉也清不掉。
  const dataDir = temporaryDataDir(t, {
    version: 2,
    mode: 'session',
    allSessions: false,
    targets: { default: null, workspaces: {}, sessions: {} },
    sessions: {},
    sessionIndex: { 'uid-a': { 'sess-a': 'lineage-gone' } },
    workspaces: {},
    copies: {},
  });
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  const written = readRawAutoCopy(dataDir);
  const lineageId = written.sessionIndex['uid-a']['sess-a'];
  assert.notEqual(lineageId, 'lineage-gone');
  assert.ok(written.sessions[lineageId], '新建的 lineage 必须挂回 config.sessions');
  assert.deepEqual(written.sessions[lineageId].members, [{ uid: 'uid-a', id: 'sess-a' }]);
  assert.equal(lib.isAutoCopySessionSelected(lib.getAutoCopyRules(dataDir, 'uid-a'), { id: 'sess-a', cwd: 'D:/x' }), true);
  // 再关闭一次能真正落到这条新 lineage 上。
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: false });
  assert.equal(readRawAutoCopy(dataDir).sessions[lineageId].userDisabled, true);
});

// ---- 首次进入卡片：modeChosen 的默认值与前端落档路径 ----

test('老用户升级：全量档且无 modeChosen，读一次即视为选过', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  // 升级前已经配过全量档：不能补成 false，否则一进会话页就被弹三选一卡片。
  assert.equal(lib.readAutoCopyConfig(dataDir).modeChosen, true);
  assert.equal(readRawAutoCopy(dataDir).modeChosen, true);
});

test('老用户升级：有会话或工作区规则也视为选过', (t) => {
  // 只有会话名单（不带 allSessions）。
  const sessionDir = temporaryDataDir(t, legacyVersionTwo());
  assert.equal(lib.readAutoCopyConfig(sessionDir).modeChosen, true);
  // 只有工作区规则。
  const workspaceDir = temporaryDataDir(t, legacyVersionTwo({
    sessions: {}, sessionIndex: {}, workspaces: { 'D:/work/proj': 'D:/work/proj' },
  }));
  assert.equal(lib.readAutoCopyConfig(workspaceDir).modeChosen, true);
  // 旧格式（v1）带 legacy 规则：重建后同样视为选过。
  const legacyDir = temporaryDataDir(t, {
    version: 1,
    sessions: { 'uid-a': { 'sess-a': { enabled: true } } },
    workspaces: {},
    copies: {},
  });
  const rebuilt = lib.readAutoCopyConfig(legacyDir);
  assert.equal(rebuilt.modeChosen, true);
  assert.equal(readRawAutoCopy(legacyDir).version, 2);
});

test('全新用户：空 meta 读一次后 modeChosen 仍是 false', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwoWithoutRules());
  const config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.modeChosen, false);
  // 空 meta 之外，完全没有 autoCopy 的目录也一样。
  const bareDir = temporaryDataDir(t);
  assert.equal(lib.readAutoCopyConfig(bareDir).modeChosen, false);
});

test('setAutoCopyTargets 不改 modeChosen', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwoWithoutRules());
  lib.setAutoCopySettings(dataDir, { mode: 'session' });
  assert.equal(lib.readAutoCopyConfig(dataDir).modeChosen, true);
  // 改名单只动 targets：不能把首次选择标记回写掉。
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  assert.equal(readRawAutoCopy(dataDir).modeChosen, true);
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  assert.equal(readRawAutoCopy(dataDir).modeChosen, true);
  assert.equal(lib.readAutoCopyConfig(dataDir).modeChosen, true);
});

test('setAutoCopySettings 内容未变时不写盘', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwoWithoutRules());
  lib.setAutoCopySettings(dataDir, { mode: 'session', allSessions: true });
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(dataDir, 'meta.json'), past, past);
  const before = fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs;
  // 同样的三档/全量/首次选择再写一次：内容没变就不该抖 mtime。
  const result = lib.setAutoCopySettings(dataDir, { mode: 'session', allSessions: true });
  assert.deepEqual(result, { mode: 'session', allSessions: true, modeChosen: true });
  assert.equal(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs, before);
  // 真的改了就必须写。
  lib.setAutoCopySettings(dataDir, { mode: 'off' });
  assert.ok(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs > before);
  assert.equal(readRawAutoCopy(dataDir).mode, 'off');
});

test('三选一卡片的 session/off 走 POST 路径，不经 setSyncMode', () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = injectSource.indexOf('function chooseSyncOnboarding(');
  assert.ok(start > 0, 'chooseSyncOnboarding 必须可定位');
  const end = injectSource.indexOf('\n    function ', start + 10);
  assert.ok(end > start, 'chooseSyncOnboarding 必须有明确结束位置');
  const body = injectSource.slice(start, end);
  // 默认档就是 off，setSyncMode 的「档位相等」早返回会让「暂不开启」永远不 POST。
  assert.match(body, /postSyncMode\(/, '卡片必须直接调发请求的 postSyncMode');
  assert.ok(!body.includes('setSyncMode('), '卡片不得经过 setSyncMode 的档位相等早返回');
  // 池开着时后端会拒 off/session：改档前仍要关池。
  assert.match(body, /switchSyncModeAfterPool\(/);
  // 卡片本身就是确认：不得再弹一套确认框。
  assert.ok(!body.includes('confirmSyncMode'), '卡片不得重复确认弹窗');
});

test('共享池档隐藏目标账号入口，只有同步会话档显示', () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  // 真实故障：区块曾经写了 hidden，但容器是 display:flex，压过 UA 的 [hidden]{display:none}，
  // 共享池档位下账号勾选框照旧渲染、还能点。目标账号入口搬到同步栏后同样要补守卫。
  assert.match(injectSource, /\.wbs-sess-targetswrap\{[^']*display:inline-flex/, '入口容器是 inline-flex，所以必须补 [hidden] 守卫');
  assert.match(injectSource, /\.wbs-sess-targetswrap\[hidden\]\{display:none!important\}/, '目标账号入口靠 hidden 收起');
  assert.match(injectSource, /targetsWrap\.hidden = loading \|\| mode !== 'session';/, '只有同步会话档才显示目标账号入口');
  // 同一类问题：非当前账号的操作行 hidden 后仍是可聚焦的隐形按钮。
  assert.match(injectSource, /\.wbs-ops\[hidden\]\{display:none!important\}/, '账号卡片的操作行收起时要真的消失');
});

test('同步设置的读取有序号守卫，旧响应不覆盖新档位', () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = injectSource.indexOf('function loadSyncSettings(');
  assert.ok(start > 0, 'loadSyncSettings 必须可定位');
  const end = injectSource.indexOf('\n    function renderSyncSettings(', start);
  assert.ok(end > start);
  const body = injectSource.slice(start, end);
  // 打开弹窗的 GET 晚于改档 POST 回来时，没有序号就会把新档位盖回旧档，持续 30 秒。
  assert.match(body, /var serial = sessionsState\.syncSettingsSerial = \(sessionsState\.syncSettingsSerial \|\| 0\) \+ 1;/, '读取请求必须带序号');
  assert.match(body, /if \(serial !== sessionsState\.syncSettingsSerial\) \{\s*sessionsState\.syncSettingsBusy = false;/, '过期的响应先复位 busy 再返回缓存');
  const postStart = injectSource.indexOf('function postSyncMode(');
  const postBody = injectSource.slice(postStart, injectSource.indexOf('\n    function setSyncMode(', postStart));
  assert.match(postBody, /sessionsState\.syncSettingsSerial = \(sessionsState\.syncSettingsSerial \|\| 0\) \+ 1;/, '改档成功要作废在飞的旧读取');
  // 请求期间按 pending 画，否则用户刚点的档会被弹回旧档再跳回来。
  assert.match(postBody, /sessionsState\.syncModePending = mode === 'session' \? 'session' : 'off';/);
  assert.match(injectSource, /var mode = sessionsState\.syncModePending \|\| syncSettingsMode\(\);/, '重绘优先认 pending');
});

test('同步会话档默认全量连接，关闭档收回全量开关', () => {
  const start = daemonSource.indexOf("if (payload.mode !== undefined) {");
  assert.ok(start > 0, 'sync-settings 的 mode 分支必须可定位');
  const body = daemonSource.slice(start, start + 1600);
  // 用户口径：选「同步会话」就是所有已有会话和新会话都同步，逐行只用来断开/
  // 单独连接。档位与全量开关必须一次写盘，不能分两次 writeMeta。
  assert.match(
    body,
    /setAutoCopySettings\(DATA_DIR, \{\s*mode: payload\.mode,\s*allSessions: payload\.mode === 'session',\s*disconnectAll: payload\.mode === 'off',?\s*\}\)/,
    '同步会话档要同时打开 allSessions，关闭档要断开所有连接'
  );
  assert.ok(!/allSessions: false \}\)/.test(body), '不允许再无条件写 allSessions:false');
});

test('共享池开启时后端拒绝写档位，不留下延迟生效的开关', () => {
  const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = daemonSource.indexOf("if (payload.mode !== undefined) {");
  assert.ok(start > 0, 'sync-settings 的 mode 分支必须可定位');
  const body = daemonSource.slice(start, start + 1800);
  // GET 的档位被池覆盖成 pool：写进去的 off/session 当时读不到，等关池忽然全量同步。
  const guard = body.indexOf('if (sharedSessionPoolEnabled())');
  const write = body.indexOf('setAutoCopySettings(DATA_DIR, {');
  assert.ok(guard > 0, '池开着时必须先拦一次');
  assert.ok(write > guard, '拦截必须在写盘之前');
  assert.match(body, /共享会话池开启时档位固定为共享会话池/);
});

test('开池后档位立刻跟着实时池走，不停在上一档「同步会话」', () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  // 真实故障：开池成功后只重画没清缓存，syncSettings.mode 还是 session，三档继续高亮
  // 「同步会话」、目标账号也留在行上，看起来像没开池。
  const start = injectSource.indexOf('function syncSettingsMode(');
  assert.ok(start > 0, 'syncSettingsMode 必须可定位');
  const body = injectSource.slice(start, injectSource.indexOf('\n    function syncSettingsPoolSupported(', start));
  assert.match(body, /if \(isSharedPoolEnabledUI\(\)\) return 'pool';/, '池开着时档位由实时池决定，不读懒读的缓存');
  assert.ok(
    body.indexOf("return 'pool'") < body.indexOf('settings && settings.mode'),
    '实时池的判定必须在读缓存之前'
  );
  // 写入侧同样要作废缓存：两条路径（开池/关池）都改服务端档位。
  const toggleStart = injectSource.indexOf('function toggleSharedPool(');
  const toggleBody = injectSource.slice(toggleStart, injectSource.indexOf('\n    function confirmSharedPoolEnable(', toggleStart));
  assert.match(
    toggleBody,
    /sessionsState\.syncSettingsAt = 0;\s*renderSyncSettings\(\);\s*if \(!\(opts && opts\.skipSyncReload\)\) loadSyncSettings\(true\);/,
    '开池与关池都要清零缓存后重读，而不是只重画'
  );
  assert.doesNotMatch(toggleBody, /if \(enabled\) \{\s*renderSyncSettings\(\);?\s*\}\s*else \{/, '不得再按开/关分叉成「只重画」');
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('同步设置：写入成功作废旧 GET，busy 时强制刷新排队补发', async () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const submitStart = injectSource.indexOf('function submitSessConnection(');
  const submitBody = injectSource.slice(submitStart, injectSource.indexOf('\n    function connGraphMask()', submitStart));
  assert.match(submitBody, /sessionsState\.syncSettingsSerial = \(sessionsState\.syncSettingsSerial \|\| 0\) \+ 1;\s*sessionsState\.syncSettingsAt = 0;/,
    '连接写入成功要递增序号并清缓存时间，作废在飞旧 GET');
  const applyStart = injectSource.indexOf('function connGraphApply(');
  const applyBody = injectSource.slice(applyStart, injectSource.indexOf('\n    function ', applyStart + 20));
  assert.match(applyBody, /if \(okCount\) sessionsState\.syncSettingsSerial = \(sessionsState\.syncSettingsSerial \|\| 0\) \+ 1;/,
    '批量应用到连接图成功后也递增序号');

  let pendingRequests = [];
  const sandbox = {
    Promise, Date, JSON, Error, String, Math,
    sessionsState: {
      syncSettings: { ok: true, mode: 'old' },
      syncSettingsAt: 0,
      syncSettingsBusy: false,
      syncSettingsSerial: 0,
      syncSettingsPending: null,
    },
    sessionsPane: {},
    renders: 0,
    errorVisible: [],
    refreshed: 0,
    renderSyncSettings() { sandbox.renders += 1; },
    setSyncSettingsErrorVisible(visible) { sandbox.errorVisible.push(visible); },
    connGraphMaybeRefresh() { sandbox.refreshed += 1; },
    api() {
      const d = deferred();
      pendingRequests.push(d);
      return d.promise;
    },
  };
  vm.createContext(sandbox);
  const start = injectSource.indexOf('function flushSyncSettingsPending() {');
  const end = injectSource.indexOf('\n    function syncSettingsAccounts(', start);
  assert.ok(start > 0 && end > start, 'loadSyncSettings 与排队辅助必须可定位');
  vm.runInContext(injectSource.slice(start, end) + '\nthis.load = loadSyncSettings;', sandbox);

  const first = sandbox.load(true);
  assert.equal(pendingRequests.length, 1, '首次强制读取发出 GET');
  assert.equal(sandbox.sessionsState.syncSettingsBusy, true);
  const queued = sandbox.load(true);
  assert.equal(pendingRequests.length, 1, 'busy 时强制刷新不并发，只排队');
  const cached = await sandbox.load(false);
  assert.equal(cached.mode, 'old', 'busy 时非强制读直接返回缓存');

  // 期间写入成功：序号前移，在飞 GET 的旧快照必须被丢弃。
  sandbox.sessionsState.syncSettingsSerial += 1;
  pendingRequests[0].resolve({ ok: true, mode: 'stale' });
  await first;
  assert.equal(sandbox.sessionsState.syncSettings.mode, 'old', '旧响应不能覆盖缓存');
  assert.equal(pendingRequests.length, 2, '在飞请求 settle 后自动补发挂起的强制刷新');
  assert.equal(sandbox.sessionsState.syncSettingsBusy, true, '补发请求继续占 busy');

  pendingRequests[1].resolve({ ok: true, mode: 'fresh' });
  const fresh = await queued;
  assert.equal(fresh.mode, 'fresh', '挂起的调用方拿到补发结果');
  assert.equal(sandbox.sessionsState.syncSettings.mode, 'fresh', '补发结果写入缓存');
  assert.equal(sandbox.sessionsState.syncSettingsBusy, false);
  assert.equal(sandbox.sessionsState.syncSettingsPending, null);
  assert.ok(sandbox.sessionsState.syncSettingsAt > 0, '成功刷新更新时间');
  assert.ok(sandbox.errorVisible.includes(false), '成功路径清掉错误状态');

  // 不故意制造序号冲突，连续强制刷新同样串行排队。
  const next = sandbox.load(true);
  const queuedNext = sandbox.load(true);
  assert.equal(pendingRequests.length, 3);
  pendingRequests[2].resolve({ ok: true, mode: 'a' });
  await next;
  assert.equal(pendingRequests.length, 4, '首个成功也补发挂起刷新');
  pendingRequests[3].resolve({ ok: true, mode: 'b' });
  const second = await queuedNext;
  assert.equal(second.mode, 'b');
  assert.equal(sandbox.sessionsState.syncSettings.mode, 'b');
  assert.equal(sandbox.sessionsState.syncSettingsBusy, false);
});

test('同步设置：批量连接提交用计数维持 busy，首个返回不提前复位', async () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = injectSource.indexOf('function beginSyncTargetsBusy() {');
  const end = injectSource.indexOf('\n    function connGraphMask()', start);
  assert.ok(start > 0 && end > start, 'submitSessConnection 与 busy 计数辅助必须可定位');
  const requests = [];
  const sandbox = {
    Promise, JSON, Error, String, Math,
    sessionsState: {
      syncTargetsBusy: false,
      syncTargetsPending: 0,
      syncSettingsSerial: 0,
      syncSettingsAt: 0,
    },
    root: {},
    loadCalls: [],
    renders: 0,
    toastCalls: 0,
    api() {
      const d = deferred();
      requests.push(d);
      return d.promise;
    },
    renderSessions() { sandbox.renders += 1; },
    loadSyncSettings(force) { sandbox.loadCalls.push(force); return Promise.resolve(); },
    loadSessions() {},
    toast() { sandbox.toastCalls += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.submit = submitSessConnection;', sandbox);

  const first = sandbox.submit({ mode: 'session', key: 'k1' }, true, ['u1'], { quiet: true });
  const second = sandbox.submit({ mode: 'session', key: 'k2' }, true, ['u2'], { quiet: true });
  assert.equal(requests.length, 2);
  assert.equal(sandbox.sessionsState.syncTargetsBusy, true);
  assert.equal(sandbox.sessionsState.syncTargetsPending, 2);

  requests[0].resolve({ ok: true });
  await first;
  assert.equal(sandbox.sessionsState.syncTargetsPending, 1);
  assert.equal(sandbox.sessionsState.syncTargetsBusy, true, '首个请求返回后仍有一个在飞，busy 不能复位');
  assert.equal(sandbox.sessionsState.syncSettingsSerial, 1, '写成功递增序号作废旧 GET');
  assert.equal(sandbox.sessionsState.syncSettingsAt, 0);

  requests[1].resolve({ ok: true });
  await second;
  assert.equal(sandbox.sessionsState.syncTargetsPending, 0);
  assert.equal(sandbox.sessionsState.syncTargetsBusy, false, '全部请求收尾后才复位 busy');
  assert.equal(sandbox.sessionsState.syncSettingsSerial, 2);

  const failed = sandbox.submit({ mode: 'session', key: 'k3' }, false, [], { quiet: true });
  assert.equal(sandbox.sessionsState.syncTargetsBusy, true);
  requests[2].reject(new Error('网络断开'));
  await failed;
  assert.equal(sandbox.sessionsState.syncTargetsPending, 0, '失败也归还计数');
  assert.equal(sandbox.sessionsState.syncTargetsBusy, false);
});

test('同步设置：连接图轮询走轻量刷新，不切 busy 且仅数据变化时重绘', async () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = injectSource.indexOf('function connGraphLiveTick(force) {');
  const end = injectSource.indexOf('\n    function startConnGraphLive()', start);
  assert.ok(start > 0 && end > start, 'connGraphLiveTick 必须可定位');
  const body = injectSource.slice(start, end);
  assert.doesNotMatch(body, /loadSyncSettings\(/, '轮询不再走会切 busy 重绘的完整读取');
  assert.doesNotMatch(body, /sessionsState\.syncSettingsBusy\s*=/, '轮询不切 syncSettingsBusy');
  assert.match(body, /sessionsState\.syncSettingsLiveBusy/, '轮询有自己的在飞保护');
  assert.match(body, /if \(changed\) \{\s*sessionsState\.syncSettings = data;\s*renderSyncSettings\(\);/, '只有数据变化才重绘');

  const requests = [];
  const sandbox = {
    Promise, Date, JSON, String,
    sessionsState: {
      syncSettings: { ok: true, mode: 'session' },
      syncSettingsAt: 0,
      syncSettingsBusy: false,
      syncSettingsSerial: 7,
      syncSettingsLiveBusy: false,
    },
    sessionsPane: {},
    renders: 0,
    refreshes: 0,
    busySeen: [],
    renderSyncSettings() { sandbox.renders += 1; },
    connGraphMaybeRefresh() { sandbox.refreshes += 1; },
    api() {
      const d = deferred();
      sandbox.busySeen.push(sandbox.sessionsState.syncSettingsBusy);
      requests.push(d);
      return d.promise;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(body + '\nthis.tick = connGraphLiveTick;', sandbox);

  sandbox.tick(true);
  assert.equal(requests.length, 1);
  assert.deepEqual(sandbox.busySeen, [false], '发请求时不置 busy，三档按钮不会置灰');
  assert.equal(sandbox.sessionsState.syncSettingsBusy, false);
  assert.equal(sandbox.sessionsState.syncSettingsLiveBusy, true);
  assert.equal(sandbox.renders, 0, '请求前不重绘');

  // 重叠调用被轻量在飞保护挡住。
  sandbox.tick(true);
  assert.equal(requests.length, 1, '轻量请求在飞时不叠加发送');

  requests[0].resolve({ ok: true, mode: 'session' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sandbox.renders, 0, '规则没变不重绘，避免每 1.2 秒闪一次 disabled');
  assert.equal(sandbox.sessionsState.syncSettingsLiveBusy, false);
  assert.ok(sandbox.sessionsState.syncSettingsAt > 0, '刷新时间更新用于节流');
  assert.ok(sandbox.refreshes >= 1, '仍触发连接图轻量比对以检测外部变化');

  // 外部改了设置：数据变化才渲染并更新缓存。
  sandbox.tick(true);
  requests[1].resolve({ ok: true, mode: 'off' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sandbox.renders, 1, '规则变化才重绘一次');
  assert.equal(sandbox.sessionsState.syncSettings.mode, 'off');
  assert.equal(sandbox.sessionsState.syncSettingsBusy, false);

  // 请求期间发生写入（序号前移）：旧响应丢弃。
  sandbox.tick(true);
  sandbox.sessionsState.syncSettingsSerial += 1;
  requests[2].resolve({ ok: true, mode: 'stale' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sandbox.renders, 1, '过期响应不触发重绘');
  assert.equal(sandbox.sessionsState.syncSettings.mode, 'off', '过期响应不覆盖缓存');
  assert.equal(sandbox.busySeen.every((value) => value === false), true, '全程未切 busy');
});

test('关闭档带断联：名单、工作区规则与逐条连接一次清空，lineage 身份留着', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  // 用关闭档 + 逐条/工作区规则搭出「有连接」的状态：全量档下所有 lineage 都算连接，
  // 拿它当起点测不出断联是否真的清了名单。
  lib.setAutoCopySettings(dataDir, { mode: 'off', allSessions: false });
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'workspace', key: 'D:/work/proj', enabled: true });
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-b', enabled: true });
  const before = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.equal(before.sessionIds.length, 2, '两条 lineage 都显式连上');
  assert.deepEqual(before.workspaces, ['D:/work/proj']);

  lib.setAutoCopySettings(dataDir, { mode: 'off', allSessions: false, disconnectAll: true });
  const raw = readRawAutoCopy(dataDir);
  assert.equal(raw.mode, 'off');
  assert.equal(raw.allSessions, false);
  assert.equal(raw.targets.default, null, '目标账号名单不保留');
  assert.deepEqual(raw.targets.workspaces, {}, '工作区目标账号不保留');
  assert.deepEqual(raw.targets.sessions, {}, '逐会话目标账号不保留');
  assert.deepEqual(raw.workspaces, {}, '工作区规则不保留');
  for (const lineageId of Object.keys(raw.sessions)) {
    const lineage = raw.sessions[lineageId];
    assert.equal(lineage.enabled, false, `${lineageId} 要断联`);
    // 留着显式关闭会让下次开「同步会话」时这些会话被当成用户关过而不连。
    assert.equal(lineage.userDisabled, undefined, `${lineageId} 不能留下显式关闭标记`);
    assert.ok(Array.isArray(lineage.members) && lineage.members.length, '成员要留着做副本去重');
  }
  const rules = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.deepEqual(rules.sessionIds, [], '关闭档下没有任何会话算已连接');
  assert.deepEqual(rules.workspaces, []);
  assert.equal(rules.allSessions, false);
  // 干净起点：重新连一条就只连这一条，旧名单和旧标记都不会冒出来。
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').sessionIds, ['sess-a']);
  // 或直接开「同步会话」：全量档下所有会话都算连接（旧标记不会挡住）。
  lib.setAutoCopySettings(dataDir, { mode: 'session', allSessions: true });
  const full = lib.getAutoCopyRules(dataDir, 'uid-a');
  assert.equal(lib.isAutoCopySessionSelected(full, { id: 'sess-a', cwd: 'D:/work/proj' }), true);
  assert.equal(lib.isAutoCopySessionSelected(full, { id: 'sess-b', cwd: 'D:/other' }), true);
});

test('不带 disconnectAll 的关闭档只改档位，旧名单按原样留着', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopySettings(dataDir, { mode: 'session', allSessions: true });
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  // 全量自动复制开关（auto-copy-all）用同一写入口，语义是「关掉覆盖、原规则恢复」：
  // 不能顺手把逐条规则清掉。
  lib.setAutoCopySettings(dataDir, { mode: 'off', allSessions: false });
  const raw = readRawAutoCopy(dataDir);
  assert.equal(raw.mode, 'off');
  assert.deepEqual(raw.targets.default, ['uid-a']);
  assert.equal(raw.sessions['lineage-a'].enabled, true);
});

test('重复关闭不抖 mtime，真清空了才写', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopySettings(dataDir, { mode: 'session', allSessions: true });
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopySettings(dataDir, { mode: 'off', allSessions: false, disconnectAll: true });
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(dataDir, 'meta.json'), past, past);
  const before = fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs;
  lib.setAutoCopySettings(dataDir, { mode: 'off', allSessions: false, disconnectAll: true });
  assert.equal(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs, before, '没有可断的连接就不该写盘');
  // 关掉同步后用户又单独连了一条：再关一次必须把这条也断掉并落盘。
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  lib.setAutoCopySettings(dataDir, { mode: 'off', allSessions: false, disconnectAll: true });
  assert.ok(fs.statSync(path.join(dataDir, 'meta.json')).mtimeMs > before);
  assert.deepEqual(lib.getAutoCopyRules(dataDir, 'uid-a').sessionIds, []);
});

test('关闭档走接口时要求一次断联所有连接', () => {
  const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = daemonSource.indexOf("if (payload.mode !== undefined) {");
  assert.ok(start > 0, 'sync-settings 的 mode 分支必须可定位');
  const body = daemonSource.slice(start, start + 1200);
  assert.match(body, /disconnectAll: payload\.mode === 'off'/, '关闭档必须带断联，不能只改档位');
});

test('关闭同步的确认说清断联与后果，开池时说明会话只留在当前账号', () => {
  const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = injectSource.indexOf('var closingPool = isSharedPoolEnabledUI();');
  assert.ok(start > 0, '关闭确认必须可定位');
  const body = injectSource.slice(start, start + 2200);
  // 旧的「已有的同步连接保留」与需求相反，不能再回退。
  assert.ok(!injectSource.includes('已有的同步连接保留'), '关闭不再保留已有连接');
  assert.match(body, /danger: true/, '断联是危险档，确定键要冷却');
  assert.match(body, /关闭共享会话池并断开所有连接/, '开池时标题点明两步');
  assert.match(body, /关闭同步并断开所有连接/);
  assert.match(body, /所有会话将只保留在当前账号 其他账号不再有这些会话/, '开池关闭要说明会话归属后果');
  assert.match(body, /所有的连接全部断开|所有同步连接全部断开/, '要说明全部断联');
  assert.match(body, /断联并关闭/);
  // 确认后提示也要说清断的是什么。
  assert.match(injectSource, /已关闭同步 所有连接已断开/);
  assert.match(injectSource, /已关闭共享会话池并断开所有连接/);
});

test('开池把逐条连接一次清成全部账号，lineage 全部回到已连接', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo({
    mode: 'session',
    allSessions: true,
    targets: { default: ['uid-a'], workspaces: { 'D:/proj': ['uid-b'] }, sessions: { 'lineage-a': ['uid-c'] } },
  }));
  // 全量档下被用户单独关掉的一条：userDisabled 是「这条不连」的历史标记。
  const metaPath = path.join(dataDir, 'meta.json');
  const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  raw.autoCopy.sessions['lineage-b'].userDisabled = true;
  fs.writeFileSync(metaPath, JSON.stringify(raw, null, 2));
  // 关池前先把规则读出来，后面要核对 identity 字段没被清掉。
  const before = lib.readAutoCopyConfig(dataDir);
  assert.deepEqual(before.targets.sessions['lineage-a'], ['uid-c']);
  assert.equal(before.sessions['lineage-b'].userDisabled, true);

  lib.writeSharedSessionPool(dataDir, { enabled: true }, {
    autoCopy: { mode: 'off', allSessions: false },
    resetConnections: true,
  });

  const config = lib.readAutoCopyConfig(dataDir);
  // 池里只有一种连接：全部会话、全部工作区都连全部账号。
  assert.deepEqual(config.targets, { default: null, workspaces: {}, sessions: {} });
  Object.values(config.sessions).forEach((lineage) => {
    assert.equal(lineage.enabled, true, '池里的 lineage 一律是已连接');
    assert.equal(lineage.userDisabled, undefined, '显式关闭标记必须清掉');
  });
  // 副本去重身份（members 与索引）不能被顺手清掉，否则关池后不再认得同一会话。
  assert.deepEqual(config.sessions['lineage-a'].members, before.sessions['lineage-a'].members);
  assert.equal(config.sessionIndex['uid-a']['sess-a'], 'lineage-a');
  // 档位与池开关同一次写盘：池开着时不能留下「同步会话」档。
  assert.equal(config.mode, 'off');
  assert.equal(config.allSessions, false);
});

test('显式全部账号哨兵：会话/工作区 null 压过父级名单，clear 才回退继承', (t) => {
  const dataDir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopyTargets(dataDir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  lib.setAutoCopyRule(dataDir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  const lineageId = lib.getAutoCopySession(dataDir, 'uid-a', 'sess-a').lineageId;
  // 写会话显式全部账号：存 null 并且键要保留，否则会回落继承工作区 ['uid-b']。
  lib.setAutoCopyTargets(dataDir, { scope: 'session', key: lineageId, uids: null });
  let config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.targets.sessions[lineageId], null);
  assert.equal(lib.resolveAutoCopyTargets(config, { lineageId, workspace: 'D:/work/proj' }), null);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-z', { lineageId, workspace: 'D:/work/proj' }), true);
  // 其他会话仍按工作区名单。
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-a', { lineageId: 'other', workspace: 'D:/work/proj' }), false);
  // 工作区显式全部账号压过 default 名单。
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', uids: null });
  config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.targets.workspaces['D:/work/proj'], null);
  assert.equal(lib.resolveAutoCopyTargets(config, { workspace: 'D:/work/proj' }), null);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-z', { workspace: 'D:/work/proj' }), true);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'D:/other' }), false, '其他工作区仍按 default');
  // clear 才是取消这一层限定、回退继承默认名单。
  lib.setAutoCopyTargets(dataDir, { scope: 'workspace', key: 'D:/work/proj', clear: true });
  lib.setAutoCopyTargets(dataDir, { scope: 'session', key: lineageId, clear: true });
  config = lib.readAutoCopyConfig(dataDir);
  assert.equal(config.targets.workspaces['D:/work/proj'], undefined);
  assert.equal(config.targets.sessions[lineageId], undefined);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { lineageId, workspace: 'D:/work/proj' }), ['uid-a']);
});
