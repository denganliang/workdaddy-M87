'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const lib = require('../lib.js');
const sync = require('../automation-account-sync.js');

// 这些用例只验证「判定逻辑」，绝不打印任何密钥或 token 内容。
lib.setWdCompatLogSink(() => {});

// 测试运行时按 WBSWITCH_PROFILE 决定区域（默认 workbuddy-cn）；同一份用例在
// workbuddy-ai 下也必须成立，所以域名清单全部由 profile 推导，不写死 .cn/.ai。
const PROFILE = lib.ACTIVE_PROFILE;
const REGION = PROFILE.region === 'intl'
  ? { roots: ['workbuddy.ai', 'codebuddy.ai'], other: 'https://www.workbuddy.cn' }
  : { roots: ['workbuddy.cn', 'codebuddy.cn'], other: 'https://www.workbuddy.ai' };
const OWN_WWW = `https://www.${REGION.roots[0]}`;

function sourceOf(relative) {
  return fs.readFileSync(path.join(__dirname, '..', relative), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

// 未解密成功的信封：wdCompatHasAuthCredential() 认它，但 token 不可用。
const UNDECRYPTABLE_TOKEN = { $wbEncrypted: 1, envelope: 'not-a-real-envelope' };

function authJson({ uid = 'user-a', domain = '', token = UNDECRYPTABLE_TOKEN } = {}) {
  const auth = { accessToken: token };
  if (domain) auth.domain = domain;
  return { account: { uid, nickname: 'nick', lastLogin: true }, auth };
}

// 只有 header.payload.signature 形状的 token 才能解出 iss，用来构造「来源可见但
// 凭据无效」与「issuer 属另一区域」两类场景。
function tokenWithIssuer(iss) {
  const head = Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss, preferred_username: '13800000000' })).toString('base64url');
  return `${head}.${body}.sig`;
}

function record(file, extra = {}) {
  return { file, uid: 'user-a', accountId: 'user-a', lastLogin: true, ...extra };
}

test('来源域名校验：官方根域与子域通过，跨区域与仿冒域拒绝', () => {
  for (const root of REGION.roots) {
    for (const origin of [`https://${root}`, `https://www.${root}`, `https://auth.${root}`]) {
      assert.equal(lib.isAllowedAuthOrigin(origin, PROFILE), true, origin);
    }
  }
  if (PROFILE.region !== 'intl') {
    // 国内版新版 Keycloak issuer 只有一个固定子域，保留兼容。
    assert.equal(lib.isAllowedAuthOrigin('https://copilot.tencent.com', PROFILE), true);
    assert.equal(lib.isAllowedAuthOrigin('https://auth.copilot.tencent.com', PROFILE), true);
  }
  for (const origin of [
    REGION.other,
    'https://evil-workbuddy.cn',
    'https://workbuddy.cn.evil.com',
    'https://notcodebuddy.cn',
    'https://www.workbuddy.cn@evil.com',
    'https://copilot.tencent.com.evil.com',
    'http://127.0.0.1:8080',
    '',
    'not a url',
  ]) {
    assert.equal(lib.isAllowedAuthOrigin(origin, PROFILE), false, origin);
  }
  // 跨区判定与「允许」互补。
  assert.equal(lib.isOtherRegionAuthOrigin(REGION.other, PROFILE), true);
  assert.equal(lib.isOtherRegionAuthOrigin(OWN_WWW, PROFILE), false);
});

test('strict 解析：只有官方固定登录文件允许「账号已确认、凭据不可用」降级', () => {
  const degraded = lib.authRecordFromJson('/auth/workbuddy-desktop.info', authJson(), { strict: true, canonical: true });
  assert.ok(degraded, '固定登录文件不能因为取钥失败被整份丢掉');
  assert.equal(degraded.uid, 'user-a');
  assert.equal(degraded.credentialVerified, false);
  assert.equal(degraded.degradedReason, 'token-undecryptable');
  assert.equal(degraded.tokenUsable, false);

  // 历史存档（非固定文件）解不开时依然拒绝：不能凭一个读不出凭据的备份猜当前账号。
  assert.equal(lib.authRecordFromJson('/auth/workbuddy-desktop.2026.info', authJson(), { strict: true, canonical: false }), null);

  // 明文 domain 指向其它区域 → 任何情况下都不是当前账号（固定文件也不行）。
  assert.equal(lib.authRecordFromJson('/auth/workbuddy-desktop.info', authJson({ domain: REGION.other }), { strict: true, canonical: true }), null);

  // token 能解出 issuer 且属另一区、domain 本身进了信封：同样必须拒绝。只判 domain
  // 会让「CN 版读到 AI 的登录文件」在取钥成功时被当成降级的当前账号。
  assert.equal(
    lib.authRecordFromJson('/auth/workbuddy-desktop.info', authJson({ token: tokenWithIssuer(REGION.other) }), { strict: true, canonical: true }),
    null
  );

  // 官方换了本版本还不认识的新域名：固定登录文件降级保留（不能连带隐藏账号范围任务），
  // 历史存档仍然拒绝。
  const unrecognized = lib.authRecordFromJson('/auth/workbuddy-desktop.info', authJson({ domain: 'https://login.example.invalid' }), { strict: true, canonical: true });
  assert.ok(unrecognized);
  assert.equal(unrecognized.credentialVerified, false);
  assert.equal(unrecognized.degradedReason, 'origin-unrecognized');
  assert.equal(lib.authRecordFromJson('/auth/workbuddy-desktop.2026.info', authJson({ domain: 'https://login.example.invalid' }), { strict: true, canonical: false }), null);

  // 域名属于当前客户端、token 明文：正常记录（凭据已验证）。
  const verified = lib.authRecordFromJson('/auth/workbuddy-desktop.info', authJson({ domain: OWN_WWW, token: 'header.payload.signature' }), { strict: true, canonical: true });
  assert.ok(verified);
  assert.equal(verified.credentialVerified, true);
  assert.equal(verified.degradedReason, '');
  assert.equal(verified.tokenUsable, true);

  // 域名是明文、token 仍在信封里（5.6–5.11 常见）：来源可确认，但凭据用不了。
  // 必须标成 degraded，否则诊断会出现 degraded:false + tokenUsable:false。
  const halfDeclassified = lib.authRecordFromJson('/auth/workbuddy-desktop.info', authJson({ domain: OWN_WWW }), { strict: true, canonical: true });
  assert.ok(halfDeclassified);
  assert.equal(halfDeclassified.credentialVerified, false);
  assert.equal(halfDeclassified.degradedReason, 'token-undecryptable');
  assert.equal(halfDeclassified.tokenUsable, false);

  // 固定文件的默认判定（不传 canonical 参数）走同一路径；非固定文件不走降级。
  const defaultCanonical = lib.authRecordFromJson(lib.AUTH_FILE, authJson(), { strict: true });
  assert.ok(defaultCanonical, 'AUTH_FILE 自身必须被认成固定登录文件');
  assert.equal(defaultCanonical.degradedReason, 'token-undecryptable');
  assert.equal(lib.authRecordFromJson(path.join(path.dirname(lib.AUTH_FILE), 'other.info'), authJson(), { strict: true }), null);
});

test('当前登录解析：固定文件优先且可降级，多份冲突仍然拒绝猜测', () => {
  const canonicalFile = path.join('/auth', 'workbuddy-desktop.info');
  const degradedCanonical = record(canonicalFile, { degradedReason: 'token-undecryptable' });
  const backup = record(path.join('/auth', 'workbuddy-desktop.2026-01-01.info'));

  const resolved = lib.resolveAuthRecords([backup, degradedCanonical], canonicalFile);
  assert.equal(resolved.file, canonicalFile);
  assert.equal(resolved.reason, 'canonical-degraded');
  assert.equal(resolved.degraded, true);
  assert.equal(resolved.ambiguous, false);

  const unique = lib.resolveAuthRecords([backup], canonicalFile);
  assert.equal(unique.file, backup.file);
  assert.equal(unique.reason, 'unique');

  // 固定文件缺失时，唯一带 lastLogin 的存档可以作为当前（历史行为不能丢）。
  const markedOnly = lib.resolveAuthRecords([
    record('/a/x.info', { lastLogin: false }),
    record('/a/y.info'),
  ], canonicalFile);
  assert.equal(markedOnly.file, '/a/y.info');
  assert.equal(markedOnly.reason, 'last-login');

  const conflict = lib.resolveAuthRecords([record('/a/x.info'), record('/a/y.info')], canonicalFile);
  assert.equal(conflict.file, null, '两份带 lastLogin 的历史文件仍然是冲突，不能猜');
  assert.equal(conflict.ambiguous, true);
  assert.equal(conflict.reason, 'conflict');

  const none = lib.resolveAuthRecords([], canonicalFile);
  assert.equal(none.file, null);
  assert.equal(none.reason, 'no-records');
});

test('账号列表区分「凭据可读」与「本地读不出」', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-accounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'accounts');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'uid-a.info'), JSON.stringify({
    account: { uid: 'uid-a', nickname: 'A' },
    auth: { accessToken: 'header.payload.signature', domain: OWN_WWW },
  }));
  fs.writeFileSync(path.join(dir, 'uid-b.info'), JSON.stringify({
    account: { uid: 'uid-b', nickname: 'B' },
    auth: { accessToken: UNDECRYPTABLE_TOKEN, domain: OWN_WWW },
  }));

  const list = lib.listAccounts(root);
  const a = list.find((item) => item.uid === 'uid-a');
  const b = list.find((item) => item.uid === 'uid-b');
  assert.equal(a.authValid, true);
  assert.equal(a.credentialVerified, true);
  assert.equal(a.tokenUsable, true);
  // 解不开的信封：账号本身有效（来源可确认），但本地凭据不可读，不能当成过期。
  assert.equal(b.authValid, true);
  assert.equal(b.credentialVerified, false);
  assert.equal(b.tokenUsable, false);
});

test('既有备份保护：凭据不可解密时不覆盖仍可用的备份', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-backup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const usable = path.join(root, 'usable.info');
  const encrypted = path.join(root, 'encrypted.info');
  fs.writeFileSync(usable, JSON.stringify({ account: { uid: 'user-a' }, auth: { accessToken: 'header.payload.signature' } }));
  fs.writeFileSync(encrypted, JSON.stringify(authJson()));

  assert.equal(lib.authBackupHasUsableCredential(usable), true);
  assert.equal(lib.authBackupHasUsableCredential(encrypted), false, '解不开的信封不能算可用凭据');
  assert.equal(lib.authBackupHasUsableCredential(path.join(root, 'missing.info')), false);
});

test('信封解密：注入密钥来源可解开字段，密钥不对时保留原值', () => {
  const key = crypto.randomBytes(32);
  const json = { auth: { accessToken: lib.wdCompatSealField('plain-token', key, { suite: 1, keyId: 'kid-1' }) } };
  lib.wdCompatDecryptAuthJson(json, { keyProvider: () => key });
  assert.equal(json.auth.accessToken, 'plain-token');

  const wrong = crypto.randomBytes(32);
  const stuck = { auth: { accessToken: lib.wdCompatSealField('secret', wrong, { suite: 1, keyId: 'kid-2' }) } };
  const original = stuck.auth.accessToken.envelope;
  lib.wdCompatDecryptAuthJson(stuck, { keyProvider: () => key });
  assert.equal(lib.isWbEncryptedEnvelope(stuck.auth.accessToken), true, '解不开的字段必须保持原样');
  assert.equal(stuck.auth.accessToken.envelope, original);
});

test('密钥轮换策略：无缓存密钥或处于不匹配冷却期时不再重新取钥', () => {
  const now = 1_700_000_000_000;
  assert.equal(lib.wdCompatShouldRefreshKey({ key: null }, now), false);
  assert.equal(lib.wdCompatShouldRefreshKey({ key: Buffer.alloc(32) }, now), true);
  assert.equal(lib.wdCompatShouldRefreshKey({ key: Buffer.alloc(32), keyMismatchAt: now - 60_000 }, now), false);
  assert.equal(lib.wdCompatShouldRefreshKey({ key: Buffer.alloc(32), keyMismatchAt: now - 6 * 60_000 }, now), true);
});

test('取钥失败时从明文备份恢复同 uid 凭据，不匹配或已过期不采用', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-fallback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const current = path.join(root, 'current.info');
  const backup = path.join(root, 'backup.info');
  const expired = path.join(root, 'expired.info');
  const other = path.join(root, 'other.info');
  const token = tokenWithIssuer(OWN_WWW);
  fs.writeFileSync(current, JSON.stringify(authJson()));
  fs.writeFileSync(backup, JSON.stringify({
    account: { uid: 'user-a', nickname: 'A' },
    auth: { accessToken: token, domain: OWN_WWW, expiresAt: Date.now() + 3600_000 },
  }));
  fs.writeFileSync(expired, JSON.stringify({
    account: { uid: 'user-a', nickname: 'A' },
    auth: { accessToken: token, domain: OWN_WWW, expiresAt: Date.now() - 1000 },
  }));
  fs.writeFileSync(other, JSON.stringify({
    account: { uid: 'user-b', nickname: 'B' },
    auth: { accessToken: token, domain: OWN_WWW },
  }));

  const found = lib.wdCompatPlaintextCredentialFallback('user-a', {
    file: current,
    files: [current, backup, expired, other],
  });
  assert.equal(found.token, token);
  assert.equal(found.file, backup);
  assert.equal(lib.wdCompatPlaintextCredentialFallback('user-c', { files: [current, backup, other] }), null);
  assert.equal(lib.wdCompatPlaintextCredentialFallback('user-a', { files: [current, expired] }), null, '过期 token 不能用于降级');
});

test('WorkBuddy 5.13 迁移后动态识别 auth/ 新登录位与旧目录历史备份', () => {
  const libSource = sourceOf('lib.js');
  assert.match(libSource, /function resolveAuthFileNow\(\)/);
  assert.match(libSource, /resolveWorkBuddyAuthFile\(ACTIVE_PROFILE\.dataRoot, AUTH_FILE\)/);
  assert.match(libSource, /function authSearchDirs\(\)/);
  assert.match(libSource, /for \(const dir of authSearchDirs\(\)\)/, '动态发现必须同时扫描新旧 auth 目录');
  assert.match(sourceOf('profiles.js'), /resolveWorkBuddyAuthFile,/);
});

test('5.12 版本化安装与官方绑定取钥路径必须保留', () => {
  const libSource = sourceOf('lib.js');
  assert.match(libSource, /function wdCompatVersionedAppCandidates\(/);
  assert.match(libSource, /versionsDir = pathApi\.join\(base, 'versions'\)/, '5.12+ 必须进入 versions/<版本> 找真实 Electron 入口');
  assert.match(libSource, /electron_browser_workbuddy_storage/, '密钥必须来自 WorkBuddy 官方原生绑定');
  assert.match(libSource, /loggerGet\(\)/, '通过官方绑定读取运行中进程的 at-rest 密钥负载');
  assert.match(libSource, /wdCompatPlaintextCredentialFallback/, '取钥失败仍有明文备份只读降级');
});

test('登录解析日志必须区分取钥失败与登录文件冲突', () => {
  const daemonSource = sourceOf('daemon.js');
  assert.match(daemonSource, /其中 \$\{auth\.encryptedRecordCount\} 份凭据未解密/);
  assert.match(daemonSource, /属于登录文件冲突/);
  assert.match(daemonSource, /目录中 \$\{auth\.authFileCount\} 份文件/);
  const libSource = sourceOf('lib.js');
  assert.match(libSource, /encryptedRecordCount: encryptedRecords/);
  assert.match(libSource, /authFileCount,/);
  assert.match(libSource, /WD_COMPAT\.keyFailAt > 0 \|\| WD_COMPAT\.keyMismatchAt > 0/, '只有在确实取钥失败时才扫描明文备份');
});

test('账号范围任务：上下文未知时展示全部，并可临时切号调度', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tasks = [
    { id: 'task-global', name: 'global', schedule: { type: 'interval', everyMinutes: 30 }, trigger: { types: ['manual'] }, steps: [] },
    { id: 'task-a', name: 'a', 'x-workdaddy-account-uids': ['user-a'], schedule: { type: 'interval', everyMinutes: 30 }, trigger: { types: ['manual'] }, steps: [] },
    { id: 'task-b', name: 'b', 'x-workdaddy-account-uids': ['user-b'], schedule: { type: 'interval', everyMinutes: 30 }, trigger: { types: ['manual'] }, steps: [] },
  ];
  fs.writeFileSync(path.join(root, 'automations.json'), JSON.stringify(tasks));

  const known = sync.readAccountAutomationsForDisplay(root, 'user-a');
  assert.deepEqual(known.tasks.map((task) => task.id), ['task-global', 'task-a']);
  assert.equal(known.accountContextUnknown, false);

  const unknown = sync.readAccountAutomationsForDisplay(root, '');
  assert.deepEqual(unknown.tasks.map((task) => task.id), ['task-global', 'task-a', 'task-b'], '面板不能把任务藏起来');
  assert.equal(unknown.accountContextUnknown, true);
  assert.equal(unknown.scoped, 2);

  // 调度侧不再静默跳过：上下文未知时按任务范围选一个有备份的账号临时切号。
  const accounts = [
    { uid: 'user-a', authValid: true, isPrimary: true },
    { uid: 'user-b', authValid: true },
  ];
  const planA = sync.selectScheduledTaskAccount(tasks[1], '', accounts);
  assert.equal(planA.uid, 'user-a');
  assert.equal(planA.switched, true);
  assert.equal(planA.reason, 'account-context-unknown');
  assert.equal(sync.selectScheduledTaskAccount(tasks[2], '', accounts).uid, 'user-b');
  assert.equal(sync.selectScheduledTaskAccount(tasks[0], '', accounts).uid, '', '不限账号的任务不需要切号');
  assert.equal(sync.selectScheduledTaskAccount(tasks[1], 'user-a', accounts).switched, false, '当前账号已在范围内时直接执行');
  assert.equal(sync.selectScheduledTaskAccount(tasks[1], '', []).uid, '', '没有可用备份时必须阻断而不是乱跑');
  assert.equal(sync.selectScheduledTaskAccount(tasks[1], '', [{ uid: 'user-a', authValid: false }]).uid, '', '备份无效时不能用于调度');
});

test('恢复登录快照：有原始字节时写回，原本没有登录文件时删除', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-snapshot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'auth.info');
  fs.writeFileSync(file, 'temporary-account');
  lib.restoreAuthSnapshot({ file, bytes: Buffer.from('original-account') });
  assert.equal(fs.readFileSync(file, 'utf8'), 'original-account');
  lib.restoreAuthSnapshot({ file, bytes: null });
  assert.equal(fs.existsSync(file), false, '原本未登录时不能把临时账号留在登录位');
});

test('原本未登录（快照无文件）时恢复仍按 uid 清理临时切号生成的登录文件', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-snapshot-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authDir = path.join(root, 'auth');
  const authFile = path.join(authDir, 'workbuddy-desktop.info');
  const libPath = path.join(__dirname, '..', 'lib.js');
  const script = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const lib = require(${JSON.stringify(libPath)});`,
    'const authFile = process.env.WBSWITCH_AUTH_FILE;',
    'const dir = path.dirname(authFile);',
    'fs.mkdirSync(dir, { recursive: true });',
    "const tempFile = path.join(dir, 'workbuddy-desktop.tmp-login.info');",
    "fs.writeFileSync(tempFile, JSON.stringify({ account: { uid: 'uid-temp' }, auth: { accessToken: 'header.payload.signature' } }));",
    "const result = lib.restoreAuthSnapshot({ file: '', bytes: null, files: [] }, { removeUids: ['uid-temp'] });",
    "process.stdout.write(JSON.stringify({ restored: result.restored, tempExists: fs.existsSync(tempFile), authExists: fs.existsSync(authFile) }));",
  ].join('\n');
  const run = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, WBSWITCH_AUTH_FILE: authFile, WBSWITCH_DATA_DIR: path.join(root, 'data') },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const output = JSON.parse(run.stdout);
  assert.equal(output.tempExists, false, '无登录快照也必须清掉临时账号新建的登录文件');
  assert.equal(output.authExists, false, '没有原始登录文件时不能写回任何登录位');
  assert.equal(output.restored, true, '清理完成应返回成功状态');
});

test('daemon 与面板接线：状态摘要、降级展示、运行拦截、提示文案都必须存在', () => {
  const daemon = sourceOf('daemon.js');
  assert.match(daemon, /const authSummary = cachedAuthResolutionSummary\(\);/, '/api/status 必须计算登录解析摘要');
  assert.match(daemon, /resetAuthSummaryCache\(\);/, '切号失效当前账号缓存时必须同时失效登录摘要缓存');
  assert.match(daemon, /resetAuthSummaryCache = \(\) => \{ authSummaryCache = \{ at: 0, value: null \}; \};/, '登录摘要 2 秒缓存必须可被账号缓存失效联动清空');
  assert.match(daemon, /status\.authFile = authSummary\.file;/, 'authFile 与摘要必须来自同一次解析，别再扫一遍 auth 目录');
  assert.match(daemon, /status\.auth = authSummary;/, '/api/status 必须暴露登录解析摘要');
  assert.match(daemon, /status\.automations = automationSchedulingState\(\);/, '/api/status 必须说明账号范围任务的调度情况');
  assert.match(daemon, /accountContext: raw\.accountContext/, '自动化快照必须带账号上下文标记');
  assert.match(daemon, /accountContextGuardError\(/, '上下文未知时运行/编辑必须被拦截并说明原因');
  assert.match(daemon, /noteAutomationContextSkip\(/, '被跳过的定时任务必须写进 daemon 日志');
  assert.match(daemon, /setWdCompatLogSink\(/, '取钥/解密日志必须写进 daemon 主日志');
  assert.match(daemon, /tasks = readAutomations\(DATA_DIR\)\.filter\(/, '账号未知时必须读取全部任务并按范围筛选调度');
  assert.match(daemon, /selectScheduledTaskAccount\(task, '', accounts\)/, '没有可用备份的任务不能消耗调度槽位');
  assert.match(daemon, /startScheduledScopedRun\(task, event\)/, '账号范围任务必须支持临时切号执行');
  assert.match(daemon, /snapshotAuthFile\(\)/, '切号执行前必须快照原登录文件');
  assert.match(daemon, /restoreAuthSnapshot\(snapshot/, '任务结束后必须恢复原登录状态');
  assert.match(daemon, /degradedReason: c\.degradedReason \|\| ''/, 'currentAccount 必须如实暴露凭据不可用');
  assert.match(daemon, /exportTasks\(readDisplayAutomations\(\)\.tasks/, '导出要与面板可见集一致，否则勾选后静默导出 0 条');

  assert.match(daemon, /return '账号未识别 请先登录';/, '拦截文案要短，不带解释');
  assert.match(daemon, /当前账号未识别 跳过定时任务与会话同步/, '账号未识别时跳过跨账号同步不能静默');

  const inject = sourceOf('inject.js');
  assert.match(inject, /automationAccountContextNotice/, '面板必须把账号未识别说清楚');
  assert.match(inject, /wbs-auto-notice/, '面板提示需要独立样式');
  assert.match(inject, /automationState\.accountContext = accountContext/, '面板必须保存快照里的账号上下文');
  assert.match(inject, /return '账号未识别 ' \+ scoped \+ ' 个任务暂不调度';/, '提示保持一行，不带解释说明');
  assert.match(inject, /return '账号未识别 ' \+ scheduled \+ ' 个任务将按原账号临时切号执行';/, '有可用备份时必须说明会实际执行');
  assert.match(inject, /'账号未识别 \{n\} 个任务将按原账号临时切号执行': 'Account not identified/, '切号执行提示必须有英文词条');
  assert.match(inject, /'账号未识别 \{n\} 个任务暂不调度': 'Account not identified · \{n\} tasks not scheduled'/, '词条必须以实际文本开头，数字才可能被占位符捕获');
  assert.doesNotMatch(inject, /账号上下文未知：任务数据完好/, '旧的长句提示必须删掉');
  assert.match(inject, /'凭据不可读': 'Credentials unreadable'/, '凭据不可读要有短词条');
  assert.match(inject, /list\.innerHTML = notice \+ '<div class="wbs-auto-empty">暂无自动化任务<\/div>'; applyI18n\(list\);/, '空列表分支也要走一遍翻译');
});
