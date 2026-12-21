'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { checkReleaseConfig } = require('../check-release-config.js');
const { planRelease, EXPECTED_ASSETS } = require('../release-plan.js');

const ROOT = path.resolve(__dirname, '../..');
const PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const PS1_FILES = ['install-win.ps1', 'uninstall-win.ps1', 'apply-update.ps1'];
// 不同终端的 PATH 差异很大：Windows 上 python 可能是商店占位符，
// py 启动器反而可用；这里逐个探测，避免钩子因工具缺失误报测试失败。
function resolvePython() {
  const candidates = process.env.PYTHON
    ? [process.env.PYTHON]
    : (process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'import sys; sys.exit(0)'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const PYTHON = resolvePython();
const SKIP_NO_PYTHON = '未找到可用的 Python 跳过构建 staging 测试（CI 会执行）';

function resolveBash() {
  const candidates = [];
  if (process.env.WORKDADDY_BASH) candidates.push(process.env.WORKDADDY_BASH);
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (base) candidates.push(path.join(base, 'Git', 'bin', 'bash.exe'));
    }
  }
  candidates.push('bash');
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const BASH = resolveBash();
const SKIP_NO_BASH = '未找到可用的 Bash（已优先探测 Git Bash） 跳过 Bash 契约测试（CI 会执行）';

function source(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-release-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function profileStagingCode() {
  const build = source('scripts/build-win-zip.sh');
  const match = build.match(/PROFILE="\$PROFILE" BUILD_VERSION="\$VERSION" "\$PYTHON_BIN"[^\n]*<<'PY'\n([\s\S]*?)\nPY\n/);
  assert.ok(match, 'build-win-zip.sh 必须保留可验证的 profile staging Python 块');
  return match[1];
}

function runPython(code, args, env = {}) {
  return spawnSync(PYTHON, ['-c', code, ...args], {
    cwd: ROOT,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...env },
    encoding: 'utf8',
  });
}

function seedStaging(root, version) {
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of [...PS1_FILES, 'daemon.js', 'win-launcher.js', 'watchdog.js']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(scripts, name));
  }
  // package.json 是可选的；用临时元数据验证同步逻辑，不依赖仓库是否提供它。
  fs.writeFileSync(path.join(scripts, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }));
  return { scripts, version };
}

test('install/uninstall source defaults use only the build placeholder', () => {
  for (const name of ['install-win.ps1', 'uninstall-win.ps1']) {
    const text = source(`scripts/${name}`);
    assert.equal((text.match(/\[string\]\$Profile = '__WBS_DEFAULT_PROFILE__'/g) || []).length, 1, name);
    assert.doesNotMatch(text, /\[string\]\$Profile = 'workbuddy-cn'/, name);
    assert.match(text, /\$Profile -eq '__WBS_DEFAULT_PROFILE__'/, name);
  }
});

for (const profile of PROFILES) {
  test(`staging replaces the placeholder for ${profile} without changing source`, t => {
    if (!PYTHON) { t.skip(SKIP_NO_PYTHON); return; }
    const root = temporaryRoot(t);
    const { version } = checkReleaseConfig();
    const { scripts } = seedStaging(root, version);
    const originals = new Map(PS1_FILES.map(name => [name, fs.readFileSync(path.join(scripts, name))]));
    const result = runPython(profileStagingCode(), [scripts], { PROFILE: profile, BUILD_VERSION: version });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const name of PS1_FILES) {
      const output = fs.readFileSync(path.join(scripts, name));
      assert.ok(output.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${name}: BOM preserved`);
      const text = output.toString('utf8');
      assert.ok(text.includes(`[string]$Profile = '${profile}'`), `${name}: default profile`);
      assert.match(text, /\$Profile -eq '__WBS_DEFAULT_PROFILE__'/, `${name}: source fallback retained`);
      assert.deepEqual(fs.readFileSync(path.join(ROOT, 'scripts', name)), originals.get(name), `${name}: source untouched`);
    }
    const daemon = fs.readFileSync(path.join(scripts, 'daemon.js'), 'utf8');
    assert.ok(daemon.includes(`const DAEMON_VERSION = '${version}';`));
    assert.match(daemon, new RegExp(`const DAEMON_BUILD_ID = 'release-${version.replace(/\./g, '\\.')}(?:-[^']*)?';`));
    const packageJson = JSON.parse(fs.readFileSync(path.join(scripts, 'package.json'), 'utf8'));
    assert.equal(packageJson.version, version);
  });
}

test('staging rejects a missing placeholder instead of shipping a CN default', t => {
  if (!PYTHON) { t.skip(SKIP_NO_PYTHON); return; }
  const root = temporaryRoot(t);
  const { version } = checkReleaseConfig();
  const { scripts } = seedStaging(root, version);
  const target = path.join(scripts, 'uninstall-win.ps1');
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace("'__WBS_DEFAULT_PROFILE__'", "'workbuddy-cn'"));
  const result = runPython(profileStagingCode(), [scripts], { PROFILE: 'codebuddy-intl', BUILD_VERSION: version });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /必须且只能包含一个/);
});

test('Node version resolves one immutable URL/SHA pair and rejects mismatches', t => {
  if (!BASH) { t.skip(SKIP_NO_BASH); return; }
  const build = source('scripts/build-win-zip.sh');
  const match = build.match(/(resolve_node_runtime\(\) \{[\s\S]*?\n\})/);
  assert.ok(match, 'Node URL/SHA 必须来自版本映射');
  const run = (version, extra = {}) => spawnSync(BASH, ['-c', `${match[1]}\nresolve_node_runtime "$WORKDADDY_NODE_VERSION"`], {
    env: { ...process.env, WORKDADDY_NODE_VERSION: version, ...extra },
    encoding: 'utf8',
  });
  const pinned = run('22.23.1');
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.deepEqual(pinned.stdout.trim().split(/\r?\n/), [
    'https://npmmirror.com/mirrors/node/v22.23.1/node-v22.23.1-win-x64.zip',
    '7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29',
  ]);
  const overridden = run('22.23.1', {
    WORKDADDY_NODE_URL: 'https://invalid.example/wrong.zip',
    WORKDADDY_NODE_SHA256: '0'.repeat(64),
  });
  assert.equal(overridden.stdout, pinned.stdout, 'independent URL/SHA overrides must be ignored');
  assert.notEqual(run('99.0.0').status, 0);
  assert.notEqual(run('22.23.1;echo bad').status, 0);
  assert.doesNotMatch(build, /NODE_URL="\$\{WORKDADDY_NODE_URL/);
  assert.doesNotMatch(build, /NODE_SHA256="\$\{WORKDADDY_NODE_SHA256/);
});

test('repository release versions and build IDs agree', () => {
  const result = checkReleaseConfig();
  assert.deepEqual(result.errors, []);
  // 不写死具体版本：版本号由 daemon.js 决定，写死会让每次发版都误报；
  // 一致性由上面的 errors 断言保证（README / build ID 漂移都会命中）。
  assert.match(result.version, /^\d+\.\d+\.\d+(?:\.\d+)?$/);
  assert.match(result.buildId, new RegExp('^release-' + result.version.replace(/\./g, '\\.') + '-'));
  assert.equal(checkReleaseConfig({ tag: `v${result.version}` }).ok, true);
  assert.equal(checkReleaseConfig({ tag: 'v0.0.0' }).ok, false);
  assert.equal(checkReleaseConfig({ version: '0.0.0' }).ok, false);
});

test('version checker rejects README, daemon and build ID drift in a temporary tree', t => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts/daemon.js'), path.join(root, 'scripts/daemon.js'));
  const readme = source('README.md');
  fs.writeFileSync(path.join(root, 'README.md'), readme);
  assert.equal(checkReleaseConfig({ root }).ok, true);

  const mutate = (transform) => {
    fs.writeFileSync(path.join(root, 'README.md'), transform(readme));
    const result = checkReleaseConfig({ root });
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  };
  mutate(text => text.replace(/- 当前版本：`[^`]+`/, '- 当前版本：`0.0.0`'));
  mutate(text => text.replace(/DAEMON_BUILD_ID = release-[^\s`）]+/, 'DAEMON_BUILD_ID = release-0.0.0-stale'));
  mutate(text => text.replace(/-Version\s+\d+\.\d+\.\d+(?:\.\d+)?/, '-Version 0.0.0'));
  fs.writeFileSync(path.join(root, 'README.md'), readme);
  fs.writeFileSync(path.join(root, 'scripts/daemon.js'), fs.readFileSync(path.join(root, 'scripts/daemon.js'), 'utf8').replace(/const DAEMON_VERSION = '[^']+';/, "const DAEMON_VERSION = '0.0.0';"));
  assert.equal(checkReleaseConfig({ root }).ok, false);
});

test('NOTICE 与许可文件必须真的打进便携包和安装包', t => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, 'scripts', 'win'), { recursive: true });
  for (const name of ['NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt', 'README.md']) {
    fs.copyFileSync(path.join(ROOT, name), path.join(root, name));
  }
  fs.copyFileSync(path.join(ROOT, 'scripts', 'daemon.js'), path.join(root, 'scripts', 'daemon.js'));
  for (const name of ['build-win-zip.sh', 'win/workdaddy.iss']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(root, 'scripts', name));
  }
  assert.equal(checkReleaseConfig({ root }).ok, true);

  // 便携包少拷一个许可文件 / 安装包少装一个，都必须在发版前拦下。
  const zipPath = path.join(root, 'scripts', 'build-win-zip.sh');
  const zipSource = fs.readFileSync(zipPath, 'utf8');
  fs.writeFileSync(zipPath, zipSource.replace('NOTICE LICENSE LICENSE.AGPL-3.0.txt', 'NOTICE LICENSE'));
  const zipResult = checkReleaseConfig({ root });
  assert.equal(zipResult.ok, false);
  assert.ok(zipResult.errors.some((error) => error.includes('LICENSE.AGPL-3.0.txt')));

  fs.writeFileSync(zipPath, zipSource);
  assert.equal(checkReleaseConfig({ root }).ok, true);
  const issPath = path.join(root, 'scripts', 'win', 'workdaddy.iss');
  const issSource = fs.readFileSync(issPath, 'utf8');
  fs.writeFileSync(issPath, issSource.replace('Source: "{#StageRoot}\\NOTICE"; DestDir: "{app}"; Flags: ignoreversion', ''));
  const issResult = checkReleaseConfig({ root });
  assert.equal(issResult.ok, false);
  assert.ok(issResult.errors.some((error) => error.includes('workdaddy.iss')));
});

test('真实仓库根缺失合规文件必须报错，临时树仍可选通过', t => {
  const root = temporaryRoot(t);
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(path.join(scripts, 'win'), { recursive: true });
  // 把检查脚本拷进临时根：它的 __dirname/.. 就是这棵树，等同「真实仓库根」的严格语义。
  fs.copyFileSync(path.join(ROOT, 'scripts', 'check-release-config.js'), path.join(scripts, 'check-release-config.js'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'daemon.js'), path.join(scripts, 'daemon.js'));
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(root, 'README.md'));
  const checker = require(path.join(scripts, 'check-release-config.js'));

  const missing = checker.checkReleaseConfig({ root });
  assert.equal(missing.ok, false);
  for (const name of ['NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt', 'workdaddy.iss']) {
    assert.ok(missing.errors.some((error) => error.includes(name)), `必须报告缺少 ${name}`);
  }

  for (const name of ['NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt']) {
    fs.copyFileSync(path.join(ROOT, name), path.join(root, name));
  }
  fs.copyFileSync(path.join(ROOT, 'scripts', 'win', 'workdaddy.iss'), path.join(scripts, 'win', 'workdaddy.iss'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'build-win-zip.sh'), path.join(scripts, 'build-win-zip.sh'));
  assert.deepEqual(checker.checkReleaseConfig({ root }).errors, []);

  // 循环变量改名 + 多空格只是写法差异，必须照样识别为已打包。
  const zipPath = path.join(scripts, 'build-win-zip.sh');
  const zipSource = fs.readFileSync(zipPath, 'utf8').replace(
    /for license_file in NOTICE LICENSE LICENSE\.AGPL-3\.0\.txt; do[\s\S]*?\ndone/,
    'for licensePath   in   NOTICE  LICENSE  LICENSE.AGPL-3.0.txt ; do\n' +
      '  cp "$licensePath" "$STAGE/$licensePath"\n' +
      'done'
  );
  fs.writeFileSync(zipPath, zipSource);
  assert.deepEqual(checker.checkReleaseConfig({ root }).errors, []);

  // 名单漏一个文件仍然要拦下，放宽正则不能放宽语义。
  fs.writeFileSync(zipPath, zipSource.replace('NOTICE  LICENSE  LICENSE.AGPL-3.0.txt', 'NOTICE  LICENSE'));
  const broken = checker.checkReleaseConfig({ root });
  assert.equal(broken.ok, false);
  assert.ok(broken.errors.some((error) => error.includes('LICENSE.AGPL-3.0.txt')));
});

test('真实根 NOTICE 为空或不可读必须报错，后续内容检查不能跳过', t => {
  const root = temporaryRoot(t);
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(path.join(scripts, 'win'), { recursive: true });
  // 检查脚本拷进临时根后，它的 __dirname/.. 就是这棵树：等同真实仓库根的严格语义。
  fs.copyFileSync(path.join(ROOT, 'scripts', 'check-release-config.js'), path.join(scripts, 'check-release-config.js'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'daemon.js'), path.join(scripts, 'daemon.js'));
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(root, 'README.md'));
  for (const name of ['LICENSE', 'LICENSE.AGPL-3.0.txt']) {
    fs.copyFileSync(path.join(ROOT, name), path.join(root, name));
  }
  fs.copyFileSync(path.join(ROOT, 'scripts', 'win', 'workdaddy.iss'), path.join(scripts, 'win', 'workdaddy.iss'));
  const zipPath = path.join(scripts, 'build-win-zip.sh');
  fs.copyFileSync(path.join(ROOT, 'scripts', 'build-win-zip.sh'), zipPath);
  const checker = require(path.join(scripts, 'check-release-config.js'));

  // 0 字节 / 只有空白：文件存在但不可用，必须报错。
  fs.writeFileSync(path.join(root, 'NOTICE'), '   \n');
  const blank = checker.checkReleaseConfig({ root });
  assert.equal(blank.ok, false);
  assert.ok(blank.errors.some((error) => error.includes('NOTICE 为空或不可读')), '空 NOTICE 必须报错');

  // 空 NOTICE 时后续内容检查仍要执行：把打包脚本改坏必须同时报出来。
  fs.writeFileSync(zipPath, fs.readFileSync(zipPath, 'utf8').replace('NOTICE LICENSE LICENSE.AGPL-3.0.txt', 'NOTICE LICENSE'));
  const brokenZip = checker.checkReleaseConfig({ root });
  assert.equal(brokenZip.ok, false);
  assert.ok(brokenZip.errors.some((error) => error.includes('LICENSE.AGPL-3.0.txt')), '空 NOTICE 不能让打包检查被跳过');

  // 不可读：把 NOTICE 换成同名目录，读取抛错同样要报出来。
  fs.rmSync(path.join(root, 'NOTICE'));
  fs.mkdirSync(path.join(root, 'NOTICE'));
  const unreadable = checker.checkReleaseConfig({ root });
  assert.equal(unreadable.ok, false);
  assert.ok(unreadable.errors.some((error) => error.includes('NOTICE 为空或不可读')), '不可读 NOTICE 必须报错');

  // 临时测试树（检查脚本不在树内）空 NOTICE 保持可选通过。
  const lenient = temporaryRoot(t);
  fs.mkdirSync(path.join(lenient, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'daemon.js'), path.join(lenient, 'scripts', 'daemon.js'));
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(lenient, 'README.md'));
  fs.writeFileSync(path.join(lenient, 'NOTICE'), '');
  assert.equal(checkReleaseConfig({ root: lenient }).ok, true);
});

test('workflow and ignore rules enforce non-empty tests and tracked JS syntax checks', () => {
  const workflow = source('.github/workflows/release-windows.yml');
  assert.match(workflow, /git ls-files -- '\*\.js'/);
  assert.match(workflow, /node --check \$file/);
  assert.match(workflow, /\$files\.Count -eq 0\) \{ throw '未找到 scripts\/test\/\*\.test\.js，拒绝零测试发布'/);
  assert.match(workflow, /node --test --test-timeout=\d+ @files/);
  assert.match(workflow, /check-release-config\.js/);
  assert.match(workflow, /--tag/);
  assert.match(workflow, /Get-FileHash[\s\S]*?Algorithm SHA256/);
  const ignore = source('.gitignore');
  assert.doesNotMatch(ignore, /^scripts\/test\/$/m);
  assert.match(ignore, /^!\.github\/$/m);
  assert.match(ignore, /^!\.github\/\*\*$/m);
});

test('release plan builds on a version bump and skips an already published version', () => {
  assert.equal(EXPECTED_ASSETS, 25);
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: false, assetCount: -1 }), {
    release: true,
    reason: 'version-changed',
  });
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: true, assetCount: 24 }), {
    release: true,
    reason: 'incomplete-assets',
  });
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: true, assetCount: 25 }), {
    release: false,
    reason: 'already-released',
  });
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: true, assetCount: 25, force: true }), {
    release: true,
    reason: 'forced',
  });
  assert.throws(() => planRelease({ version: '', tagExists: true, assetCount: 25 }), /版本号无效/);
});

test('release plan CLI emits a machine-readable decision', () => {
  const result = spawnSync(process.execPath, [
    'scripts/release-plan.js',
    '--version', '5.2.0.5',
    '--tag-exists', 'false',
    '--asset-count', '-1',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^release=true$/m);
  assert.match(result.stdout, /^reason=version-changed$/m);
});

test('workflow verifies every push and publishes only version changes', () => {
  const workflow = source('.github/workflows/release-windows.yml');
  assert.match(workflow, /^  push:\r?\n    branches:\r?\n      - '\*\*'/m);
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  verify:/m);
  assert.match(workflow, /needs: verify/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/master'/);
  assert.match(workflow, /node scripts\/release-plan\.js/);
  assert.match(workflow, /gh release view \$tag --json assets/);
  assert.match(workflow, /tag_name: \$\{\{ steps\.plan\.outputs\.tag \}\}/);
  assert.match(workflow, /if: steps\.plan\.outputs\.release == 'true'/);
});

test('pre-push hook blocks pushes when version or tests fail', () => {
  const hook = source('.githooks/pre-push');
  assert.match(hook, /node scripts\/check-release-config\.js/);
  assert.match(hook, /--test-reporter=dot/);
  assert.match(hook, /node --test --test-timeout=\d+ \$reporter/);
  assert.match(hook, /exit 1/);
  const ignore = source('.gitignore');
  assert.match(ignore, /^!\.githooks\/$/m);
  assert.match(ignore, /^!\.githooks\/\*\*$/m);
});

test('build entry points run the release version checker', () => {
  for (const name of ['build-win-release.ps1', 'build-win-installer.ps1', 'build-win-zip.sh']) {
    assert.match(source(`scripts/${name}`), /check-release-config\.js/, name);
  }
});

test('gitattributes pins JavaScript to LF so Windows checkouts match source assertions', () => {
  const rules = source('.gitattributes').replace(/\r\n/g, '\n').split('\n').map(line => line.trim());
  assert.ok(rules.includes('*.js text eol=lf'), '.gitattributes 必须把 *.js 固定为 LF');
  assert.ok(rules.includes('*.sh text eol=lf'), '.gitattributes 必须把 *.sh 固定为 LF');
});
