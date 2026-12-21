'use strict';

// CodeDaddy 与 WorkDaddy 的功能一致性守卫。
//
// 历史背景：共享会话池、暂存提示词、增强页曾经按 `PROFILE.kind === 'workbuddy'`
// 或 capabilities 里的 false 硬编码关掉，CodeDaddy 面板看起来「少了一半功能」。
// 这些断言锁住三件事：
//   1. 两个客户端的能力开关必须一致（只有明确不适用的项才允许不同）；
//   2. 共享池的门禁必须走能力开关，不能退回按客户端类型判断；
//   3. CodeDaddy 的会话归属转移必须走 catalog 的官方事务。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
function readSource(...segments) {
  return fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const { PROFILES, CAPABILITY_MATRIX, BUILD_PRODUCTS } = require('../profiles.js');
const workbuddy = PROFILES['workbuddy-cn'];
const codebuddy = PROFILES['codebuddy-cn'];
const daemonSource = readSource('daemon.js');
const nativeSource = readSource('codebuddy-native.js');
const injectSource = readSource('inject.js');

test('CodeDaddy 会话迁移依赖函数必须随页面调用一起序列化', () => {
  assert.match(nativeSource, /helpers\.map\(helper => helper\.toString\(\)\)/, 'Runtime.callFunctionOn 必须携带依赖函数');
  assert.match(nativeSource, /\[readMigrationOwners, classifyMigrationOutcomes, migrationResult, reassignSessionOwners, applySessionBusUpdate\]/, '写入迁移必须序列化归属核对、回滚与同归属更新依赖');
  assert.match(nativeSource, /\[readMigrationOwners, classifyMigrationOutcomes\]/, '迁移核对必须序列化 catalog 读取依赖');
});

test('CodeDaddy 主题与会话浮层必须走 IDE 回落和统一变量', () => {
  assert.match(daemonSource, /function activeIdePage\(\)/, 'CodeDaddy 页面操作必须有 IDE CDP 回落');
  assert.match(daemonSource, /ideSend\(entry, method, params\)/, '主 CDP 断开时必须转发到已挂载的 IDE 页面');
  assert.match(daemonSource, /const pages = activeIdePages\(\);/, '回落必须枚举全部已挂载 IDE 窗口');
  assert.match(daemonSource, /ideTargets = \[\.\.\.idePages\.values\(\)\]/, '主题必须同步到所有已连接的 IDE 页面');
  assert.match(daemonSource, /ideSend\(entry, 'Runtime\.evaluate', \{ expression: expr/, '主题脚本必须逐窗口执行');
  assert.match(injectSource, /var WBS_BRAND = CAPS\.appName/, '面板品牌必须来自当前 profile');
  assert.match(injectSource, /var WBS_PANEL_TITLE = WBS_BRAND/, '面板标题不能硬编码 WorkDaddy');
  // [data-wbs-panel-overlay] 在样式里出现 8 次 只匹配选择器锁不住"有没有真的打上"。
  assert.match(injectSource, /node\.setAttribute\('data-wbs-panel-overlay', ''\)/, '挂到面板外的浮层必须经统一入口打标记');
  assert.match(injectSource, /\.wbs-root\{[^}]*color:var\(--wb-color-text-primary/, '面板根节点文字颜色必须跟随主题');
});

test('面板外观必须跟随主题，不能固定为浅色', () => {
  assert.match(
    injectSource,
    /if \(CAPS\.panelAppearance === 'light' && !CAPS\.theme\) root\.classList\.add\('wbs-panel-light'\)/,
    '支持主题的产品不能给根节点强制加 wbs-panel-light'
  );
  assert.match(
    injectSource,
    /if \(CAPS\.panelAppearance === 'light' && !CAPS\.theme\) node\.setAttribute\('data-wbs-appearance', 'light'\)/,
    '支持主题的产品不能给浮层强制加 light 外观'
  );
  assert.doesNotMatch(
    injectSource,
    /\[data-wbs-panel-overlay\]\{color-scheme:light/,
    '面板外浮层不能一律强制浅色'
  );
  assert.match(injectSource, /body\.vscode-dark/, 'CodeDaddy 深色选择器必须覆盖 VS Code 的 body.vscode-dark');
  assert.match(injectSource, /body\.cb-dark/, 'CodeDaddy 深色选择器必须覆盖 CodeBuddy 的 body.cb-dark');
});

test('四产品发行包名固定为小写标识', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(BUILD_PRODUCTS).map(([id, product]) => [id, product.packageName])),
    {
      'workbuddy-cn': 'workdaddy',
      'workbuddy-ai': 'workdaddyai',
      'codebuddy-cn': 'codedaddycn',
      'codebuddy-intl': 'codedaddy',
    },
    '构建产物前缀必须与四产品矩阵一致，不能退回 WorkDaddy/CodeDaddy-CN 这类旧包名'
  );
});

// 明确允许两端不同的能力：CodeDaddy 是 IDE（原生输入框、原生外观），
// WorkDaddy 是 Agents 工作台（暂存插入草稿、毛玻璃主题接管）。
const ALLOWED_DIFFERENCES = new Set(Object.keys(CAPABILITY_MATRIX.differences));

test('CodeDaddy 与 WorkDaddy 的可见能力开关保持一致', () => {
  const keys = new Set([...Object.keys(workbuddy.capabilities), ...Object.keys(codebuddy.capabilities)]);
  const diffs = [];
  for (const key of keys) {
    if (ALLOWED_DIFFERENCES.has(key)) continue;
    const a = workbuddy.capabilities[key];
    const b = codebuddy.capabilities[key];
    // 缺省即「开启」的能力（enhance / sharedPool 在 WorkDaddy 里没写）按 true 归一。
    const norm = (value) => (value === undefined ? true : !!value);
    if (norm(a) !== norm(b)) diffs.push(`${key}: workbuddy=${a} codebuddy=${b}`);
  }
  assert.deepEqual(diffs, [], 'CodeDaddy 不能因为 profile 类型被关掉 WorkDaddy 已有的能力');
});

test('CodeDaddy 必须开启共享会话池、暂存提示词与增强页', () => {
  assert.equal(codebuddy.capabilities.sharedPool, true, '共享会话池必须由能力开关开启');
  assert.equal(codebuddy.capabilities.stashPrompt, true, '暂存提示词不能对 CodeDaddy 关闭');
  assert.notEqual(codebuddy.capabilities.enhance, false, '增强页不能对 CodeDaddy 移除');
});

test('共享池门禁不按客户端类型判断', () => {
  // 只允许「能力判断」这一种写法；任何 kind === 'workbuddy' 的共享池分支都会
  // 让 CodeDaddy 退回旧行为（按钮 display:none、接口 400）。
  const offenders = [];
  const lines = daemonSource.split('\n');
  lines.forEach((line, index) => {
    if (!/sharedPool|shared-pool|sharedSessionPool/i.test(line)) return;
    if (/PROFILE\.kind\s*===\s*'workbuddy'/.test(line)) offenders.push(`${index + 1}: ${line.trim()}`);
  });
  assert.deepEqual(offenders, [], '共享池相关代码不能再用 PROFILE.kind === "workbuddy" 做门禁');
  assert.match(daemonSource, /capabilities\.sharedPool/, '必须存在 capabilities.sharedPool 能力判断');
});

test('共享池备份文件名跟随客户端，不能把 CodeDaddy 的库写成 workbuddy.db', () => {
  assert.match(daemonSource, /function sharedPoolDbFileName\(\)/, '必须声明 sharedPoolDbFileName');
  // 库名来自 capabilities.poolDbName（profiles.js 的 differences），不能在 daemon 里
  // 再按 PROFILE.kind 算一遍：两份映射迟早漂移，且矩阵同名项会变成死代码。
  assert.match(
    daemonSource,
    /function sharedPoolDbFileName\(\)\s*\{[\s\S]{0,200}capabilities\.poolDbName/,
    'CodeDaddy 的库名必须读 capabilities.poolDbName'
  );
  assert.equal(codebuddy.capabilities.poolDbName, 'codebuddy.db', 'CodeDaddy 必须备份 codebuddy.db');
  // 备份/恢复调用必须显式传 dbFileName，否则 CodeDaddy 会在备份目录里找不到自己的库。
  const backupIndices = [...daemonSource.matchAll(/backupSharedPoolState\(\{/g)].map((match) => match.index);
  // 没有下限时，正则一旦不匹配就整段空转通过，等于没测。
  assert.ok(backupIndices.length >= 2, `共享池备份调用至少 2 处（迁移前 + 恢复前），实际 ${backupIndices.length} 处`);
  for (const index of backupIndices) {
    const call = daemonSource.slice(index, index + 500);
    assert.match(call, /dbFileName:\s*sharedPoolDbFileName\(\)/, '每次 backupSharedPoolState 都要带上 dbFileName');
  }
});

test('CodeDaddy 的会话归属转移走 catalog 事务', () => {
  // 官方没有 transfer 操作；共享池必须用 catalog 的 immediate 事务改 user_id，
  // 再广播目录失效，而不是另开一个 SQLite 连接直接写文件。
  assert.match(nativeSource, /async function reassignSessionOwners\(/, '必须声明 reassignSessionOwners');
  assert.match(nativeSource, /withImmediateTransaction\(/, '归属转移必须在官方事务里执行');
  assert.match(nativeSource, /UPDATE conversations SET user_id = \?/, '必须更新 conversations.user_id');
  assert.match(nativeSource, /broadcastCatalogInvalidation\(/, '改完归属必须广播目录失效');
  assert.doesNotMatch(nativeSource, /不支持把已有会话转移到其他账号/, '不能再硬性拒绝跨账号转移');
});

test('CodeDaddy 迁移只碰会话归属，不伪造 WorkBuddy 的表', () => {
  assert.match(daemonSource, /async function migrateCodeBuddyPoolOwnership\(/, '必须声明 CodeDaddy 专用迁移');
  const body = daemonSource.slice(
    daemonSource.indexOf('async function migrateCodeBuddyPoolOwnership('),
    daemonSource.indexOf('async function migrateSharedPoolOwnership(')
  );
  assert.ok(body.length > 0, '找不到 migrateCodeBuddyPoolOwnership 函数体');
  assert.doesNotMatch(body, /SELECT[^;]*FROM spaces/i, 'CodeDaddy 没有 spaces 表，不能执行这些 SQL');
  assert.doesNotMatch(body, /session_model_switch_events WHERE/i, 'CodeDaddy 没有模型切换事件表');
  assert.match(body, /UPDATE sessions SET user_id = \?/, '必须通过会话视图更新归属');
});

test('CodeDaddy 的宿主滚动条按能力收窄，与 WorkDaddy 视觉一致', () => {
  // WorkBuddy 自己的侧边栏就是 6px 圆角、悬停显色；CodeDaddy 是 VS Code 宿主，
  // 侧边栏与右侧面板走 .monaco-scrollable-element 自绘滚动条 10px 方角常显）。
  // 差异必须登记在 CAPABILITY_MATRIX，由 hostScrollbar 驱动，不能在 inject.js 里判断产品名。
  assert.equal(workbuddy.capabilities.hostScrollbar, 'webkit', 'WorkBuddy 保留原生滚动条策略');
  assert.equal(codebuddy.capabilities.hostScrollbar, 'vscode', 'CodeDaddy 必须声明 VS Code 自绘滚动条');
  assert.match(
    injectSource,
    /CAPS\.hostScrollbar === 'vscode'[\s\S]{0,120}setAttribute\('data-wbs-host-scrollbar', 'vscode'\)/,
    'CodeDaddy 必须给 html 打宿主滚动条标记'
  );
  assert.match(
    injectSource,
    /html\[data-wbs-host-scrollbar="vscode"\] \.monaco-scrollable-element > \.scrollbar\.vertical\{width:6px!important\}/,
    'VS Code 滚动条车道必须收窄到 6px'
  );
  assert.match(
    injectSource,
    /\.monaco-scrollable-element > \.scrollbar > \.slider\{border-radius:3px!important;background:transparent!important\}/,
    'VS Code 滑块必须圆角，未悬停时透明'
  );
  assert.match(
    injectSource,
    /:is\(\.wbs-root[^\n]*::-webkit-scrollbar-thumb\{background-color:transparent;border-radius:3px\}/,
    '面板滚动条默认必须透明（悬停才显示），不能常显成一条灰线'
  );
  assert.match(
    injectSource,
    /:hover::-webkit-scrollbar-thumb\{background-color:var\(--wb-scrollbar-thumb,var\(--vscode-scrollbarSlider-background/,
    '悬停颜色必须复用宿主主题变量，不能写死灰色'
  );
  assert.doesNotMatch(
    injectSource,
    /:hover::-webkit-scrollbar-thumb\{background-color:rgba\(128,128,128/,
    '写死灰色会让滚动条看起来像系统默认样式'
  );
  assert.doesNotMatch(
    injectSource,
    /PROFILE_ID === 'codebuddy-(cn|intl)'[\s\S]{0,80}monaco-scrollable/,
    '滚动条差异不能散落按产品名判断'
  );
});

test('切号后 CodeDaddy 刷新 IDE 窗口，不能只刷面板页', () => {
  // CodeDaddy 的主 CDP 只绑 agentManager.html。只刷那个页面，IDE 窗口与右上角账号
  // 都不会重新读登录态，表现为「切完还是旧账号，退出重进才正常」。
  const start = daemonSource.indexOf('deferredReload = async () => {');
  assert.ok(start > 0, '找不到切号后的延迟刷新');
  const block = daemonSource.slice(start, start + 2200);
  assert.match(block, /PROFILE\.kind === 'codebuddy'/, '切号刷新必须区分 CodeDaddy');
  assert.match(block, /reloadIdeWorkbenchWindows\('account-switch'\)/, 'CodeDaddy 切号后必须刷新 IDE 窗口');
  assert.match(block, /await ideSyncScan\(\)/, '扫描还没连上 workbench 时要补一次连接');
  assert.match(block, /await reloadWorkBuddyPage\(\{ waitForInjection: false, account: acct \}\)/, 'WorkBuddy 仍走账号快照刷新');
  assert.match(block, /无已连接的 IDE 窗口/, '没有 IDE 窗口时要退回到面板页刷新，不能静默不刷新');
});

test('CodeDaddy 开启共享池必须先备份再写开关', () => {
  const start = daemonSource.indexOf('async function enableCodeBuddySharedPool(');
  const end = daemonSource.indexOf('async function enableSharedSessionPool(');
  assert.ok(start > 0 && end > start, '找不到 enableCodeBuddySharedPool');
  const body = daemonSource.slice(start, end);
  const backupAt = body.indexOf('backupSharedPoolState(');
  const writeAt = body.indexOf('writeSharedSessionPool(');
  assert.ok(backupAt > 0, '开启流程必须备份');
  assert.ok(writeAt > backupAt, '备份必须先于开关落盘');
});

test('签到能力按四产品登记，面板不再按 AI 身份硬编码隐藏', () => {
  assert.equal(PROFILES['workbuddy-cn'].capabilities.checkin, true, '国内 WorkBuddy 必须保留签到');
  assert.equal(PROFILES['workbuddy-ai'].capabilities.checkin, false, '国际版 WorkBuddy 官方未提供签到');
  assert.equal(PROFILES['codebuddy-cn'].capabilities.checkin, true, '国内 CodeBuddy 必须保留签到');
  assert.equal(PROFILES['codebuddy-intl'].capabilities.checkin, false, '国际版 CodeBuddy 官方未提供签到');
  assert.match(
    injectSource,
    /function checkinHtml\(a\) \{\n    if \(CAPS\.checkin === false\) return '';/,
    '签到入口必须只由 capabilities.checkin 决定'
  );
  assert.match(
    injectSource,
    /function activityStreakHtml\(a\) \{\n    if \(CAPS\.growthDaily === false\) return '';/,
    '连续活跃必须由成长能力决定'
  );
  assert.doesNotMatch(injectSource, /WBS_PROFILE_IS_AI \|\| CAPS\.checkin/, '不能再用 AI 身份隐藏签到');
  assert.doesNotMatch(injectSource, /!WBS_PROFILE_IS_AI && CAPS\.checkin/, '签到同步不能再用 AI 身份门禁');
});

test('内置自动化只安装到两个国产产品', () => {
  assert.equal(PROFILES['workbuddy-cn'].capabilities.builtinAutomations, true, 'WorkDaddy 必须安装内置任务');
  assert.equal(PROFILES['codebuddy-cn'].capabilities.builtinAutomations, true, 'CodeDaddy CN 必须安装内置任务');
  assert.equal(PROFILES['workbuddy-ai'].capabilities.builtinAutomations, false, 'WorkDaddy AI 不安装内置成长任务');
  assert.equal(PROFILES['codebuddy-intl'].capabilities.builtinAutomations, false, 'CodeDaddy 国际版不安装内置成长任务');
});

test('README 单产品构建示例必须写 profile id，不能写包名', () => {
  const readme = readSource('..', 'README.md');
  assert.match(
    readme,
    /WORKDADDY_BUILD_PROFILE=codebuddy-cn bash scripts\/build-win-zip\.sh/,
    'build-win-zip.sh 的 PROFILE 直接传给 getBuildProduct，必须用 codebuddy-cn'
  );
  assert.doesNotMatch(readme, /WORKDADDY_BUILD_PROFILE=codedaddycn/, 'codedaddycn 是包名，不是 profile id');
});
test('切号后同时刷新 IDE 与面板页，并复核渲染账号', () => {
  assert.match(daemonSource, /已刷新 CodeDaddy 面板页/, '切号后必须刷新 agentManager 面板页');
  assert.match(daemonSource, /await reloadWorkBuddyPage\(\{ waitForInjection: false, account: acct \}\);[\s\S]{0,80}已刷新 CodeDaddy 面板页/, '面板页刷新与日志绑定');
  assert.match(daemonSource, /readRendererAccountUid\(\)[\s\S]{0,240}补刷一次/, '刷新 2.5s 后复核渲染账号，不匹配补刷');
  assert.match(nativeSource, /未找到原生认证入口\|结构不兼容/, '认证服务未注册时允许有界重试');
  assert.match(nativeSource, /300 \* \(attempt \+ 1\)/, '重试退避间隔');
  assert.match(nativeSource, /attempt === 2[\s\S]{0,80}throw error/, '调试端口最多重试三次');
});

test('CodeDaddy 宿主差异必须逐项登记能力矩阵', () => {
  // 未登记差异会被 inject.js 里的身份判断静默实现（死入口、少卡片），
  // 因此这里把四个差异项的取值锁死，任何一侧调整都必须同时改矩阵与实现。
  const expectations = {
    sessionFork: { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false },
    sidebarGroups: { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false },
    softwareRendering: { 'workbuddy-cn': false, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false },
    glassRobot: { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false },
  };
  for (const [key, values] of Object.entries(expectations)) {
    assert.ok(CAPABILITY_MATRIX.differences[key], `${key} 必须登记在 CAPABILITY_MATRIX.differences`);
    for (const [id, expected] of Object.entries(values)) {
      assert.equal(PROFILES[id].capabilities[key], expected, `${id} 的 ${key} 必须为 ${expected}`);
    }
  }
  // 图标卡写的是各自的 scripts/<fileBase>.ico 与任务栏 HICON，宿主形态不参与，
  // 曾经被 avatarLibrary 连坐，CodeDaddy 整卡消失而接口一直可用。
  assert.equal(CAPABILITY_MATRIX.differences.programIcon, undefined, '图标卡四产品一致，不能登记成差异项');
  assert.equal(CAPABILITY_MATRIX.shared.programIcon, true, '图标卡能力必须登记在 shared');
  for (const id of Object.keys(PROFILES)) {
    assert.equal(PROFILES[id].capabilities.programIcon, true, `${id} 必须支持自定义程序图标`);
  }
  // 改名后不能再有旧键：留着会让人以为图标卡还受它控制。
  assert.equal(CAPABILITY_MATRIX.differences.avatarLibrary, undefined, 'avatarLibrary 已拆成 programIcon 与 glassRobot');
  // 客户端临时文件四产品同源（Windows 生效），不能再登记成差异项。
  assert.equal(CAPABILITY_MATRIX.differences.clientTempCleanup, undefined, '客户端临时文件四产品一致，不能登记成差异项');
  assert.equal(CAPABILITY_MATRIX.shared.clientTempCleanup, true, '客户端临时文件能力必须登记在 shared');
  for (const id of Object.keys(PROFILES)) {
    assert.equal(PROFILES[id].capabilities.clientTempCleanup, true, `${id} 必须支持客户端临时文件清理`);
  }

  // robotStyle 四产品同值，必须留在 shared，不能继续谎称是差异。
  assert.equal(CAPABILITY_MATRIX.differences.robotStyle, undefined, 'robotStyle 不能继续登记为差异项');
  assert.equal(CAPABILITY_MATRIX.shared.robotStyle, 'black', 'robotStyle 必须登记在 shared');
  // clientName 只有 PROFILES.name 一份事实源。
  assert.equal(CAPABILITY_MATRIX.differences.clientName, undefined, 'clientName 不能继续在差异表里抄一份');
  for (const id of Object.keys(PROFILES)) {
    assert.equal(PROFILES[id].capabilities.clientName, PROFILES[id].name, `${id} 的 clientName 必须从 name 派生`);
  }
});

test('会话分支、侧边栏分组与两张设置卡不得按 profile 身份门禁', () => {
  assert.doesNotMatch(injectSource, /PROFILE_ID\.indexOf\('codebuddy-'\)/, 'inject 不能用字符串前缀判断宿主');
  // 只看「CAPS.sessionFork 出现过」会被注释或无关引用蒙混过关，必须锁定实际分支表达式。
  assert.match(injectSource, /fork: CAPS\.sessionFork !== false && readForkEnabled\(\)/, '分支开关初值必须由 CAPS.sessionFork 决定');
  assert.match(injectSource, /CAPS\.sessionFork === false \? '' :/, '分支设置行必须由 CAPS.sessionFork 决定');
  assert.match(injectSource, /CAPS\.sessionFork === false \|\| !sessState\.fork/, '逐消息分支按钮必须由 CAPS.sessionFork 撤除');
  assert.match(injectSource, /if \(CAPS\.sidebarGroups !== false\) \{/, '侧边栏分组必须由 CAPS.sidebarGroups 决定');
  assert.match(injectSource, /CAPS\.softwareRendering === true/, '软件渲染卡必须由 CAPS.softwareRendering 决定');
  assert.match(daemonSource, /process\.platform !== 'win32' \|\| PROFILE\.customTarget \|\| !PROFILE\.capabilities \|\| !PROFILE\.capabilities\.clientTempCleanup/,
    '临时文件清理路由必须由 caps.clientTempCleanup 决定');
  assert.match(daemonSource, /if \(!PROFILE\.capabilities\.clientTempCleanup\) \{/,
    '临时文件统计接口必须由 caps.clientTempCleanup 决定');
  assert.match(injectSource, /var tempSupported = temp\.supported !== false;/,
    '前端按后端返回的 supported（读 caps.clientTempCleanup）决定是否展示临时文件');
  assert.match(injectSource, /data\.supported === false/,
    '前端管理弹窗按后端 supported 隐藏临时文件行的清理入口');
  assert.doesNotMatch(injectSource, /wbs-client-temp-card/, '旧客户端临时文件卡已并入存储占用卡管理弹窗');
  assert.match(injectSource, /var hasProgramIcon = CAPS\.programIcon !== false/, '图标卡必须由 CAPS.programIcon 决定');
  assert.match(injectSource, /var hasGlassRobot = CAPS\.glassRobot !== false/, '毛玻璃机器人选项必须由 CAPS.glassRobot 决定');
  assert.doesNotMatch(injectSource, /CAPS\.avatarLibrary/, '旧的 avatarLibrary 能力项必须彻底移除');

  const forkAt = daemonSource.indexOf('/api/sessions/fork');
  assert.ok(forkAt > 0, '找不到 /api/sessions/fork 路由');
  const forkBlock = daemonSource.slice(forkAt, forkAt + 900);
  assert.match(forkBlock, /!PROFILE\.capabilities\.sessionFork/, '分支接口必须读 capabilities.sessionFork');
  assert.doesNotMatch(forkBlock, /PROFILE\.kind\s*!==\s*'workbuddy'/, '分支接口不能再按 profile 身份拒绝');

  const sidebarAt = daemonSource.indexOf('/api/sidebar-groups/maps');
  assert.ok(sidebarAt > 0, '找不到侧边栏分组接口');
  const sidebarBlock = daemonSource.slice(sidebarAt, sidebarAt + 600);
  assert.match(sidebarBlock, /!PROFILE\.capabilities\.sidebarGroups/, '侧边栏分组必须读 capabilities.sidebarGroups');
  assert.doesNotMatch(sidebarBlock, /PROFILE\.kind\s*!==\s*'workbuddy'/, '侧边栏分组不能再按 profile 身份拒绝');

  const dedupeAt = daemonSource.indexOf('function dedupeSharedPoolSpaces');
  assert.ok(dedupeAt > 0, '找不到 dedupeSharedPoolSpaces');
  const dedupeBlock = daemonSource.slice(dedupeAt, dedupeAt + 900);
  assert.match(dedupeBlock, /!PROFILE\.capabilities\.poolDedupe/, '共享池去重必须读 capabilities.poolDedupe');
});
