'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  parseArgs,
  findGitBash,
  isWslBash,
  listGitExecutables,
  buildWindowsCommand,
  publishArgs,
  main,
} = require('../release-local.js');

const ROOT = path.resolve(__dirname, '..', '..');

test('parseArgs 解析构建与发布选项并拒绝未知参数', () => {
  const options = parseArgs([
    '--version', '5.2.0.14',
    '--dry-run',
    '--replace-existing',
    '--skip-refs',
    '--no-verify',
    '--keep', '2',
    '--repo', 'owner/repo',
    '--git-bash', 'C:\\Git\\bin\\bash.exe',
  ], {});
  assert.equal(options.version, '5.2.0.14');
  assert.equal(options.dryRun, true);
  assert.equal(options.replaceExisting, true);
  assert.equal(options.skipRefs, true);
  assert.equal(options.noVerify, true);
  assert.equal(options.keep, '2');
  assert.equal(options.repo, 'owner/repo');
  assert.equal(options.gitBashPath, 'C:\\Git\\bin\\bash.exe');
  assert.equal(options.skipBuild, false);
  assert.throws(() => parseArgs(['--bogus'], {}), /未知参数/);
  assert.throws(() => parseArgs(['--version'], {}), /缺少取值/);
});

test('findGitBash 优先 GIT_BASH_PATH，其次常见安装目录与 git 推导，并排除 WSL', () => {
  const env = {
    GIT_BASH_PATH: 'E:\\PortableGit\\bin\\bash.exe',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    PATH: 'C:\\Windows\\System32;C:\\Windows',
  };
  assert.equal(findGitBash({
    env,
    exists: (p) => p.toLowerCase() === 'e:\\portablegit\\bin\\bash.exe',
    whereGit: () => [],
  }), path.resolve('E:\\PortableGit\\bin\\bash.exe'));

  const common = findGitBash({
    env: { ProgramFiles: 'C:\\Program Files' },
    exists: (p) => p.toLowerCase() === 'c:\\program files\\git\\bin\\bash.exe',
    whereGit: () => [],
  });
  assert.equal(common, path.resolve('C:\\Program Files\\Git\\bin\\bash.exe'));

  const fromGit = findGitBash({
    env: { PATH: 'C:\\Windows\\System32' },
    exists: (p) => p.toLowerCase() === path.resolve('D:\\Tools\\Git\\bin\\bash.exe').toLowerCase(),
    whereGit: () => ['D:\\Tools\\Git\\cmd\\git.exe'],
  });
  assert.equal(fromGit, path.resolve('D:\\Tools\\Git\\bin\\bash.exe'));

  const wsl = findGitBash({
    env: { PATH: 'C:\\Windows\\System32' },
    exists: () => true,
    whereGit: () => ['C:\\Windows\\System32\\bash.exe'],
  });
  assert.equal(wsl, '', '不能选到 WSL 的 System32\\bash.exe');
  assert.equal(isWslBash('C:\\Windows\\System32\\bash.exe'), true);
  assert.equal(isWslBash('C:\\Program Files\\Git\\bin\\bash.exe'), false);
});

test('findGitBash 从 PATH 的 git.exe 回推，避免中文路径经 where 输出乱码', () => {
  // 中文目录下的 git.exe 经 where.exe + UTF-8 解码会变成乱码路径，
  // 逐级回推找不到同目录下的 bash.exe；PATH 环境值本身不会失真。
  const gitExe = path.resolve('fake-git-root', 'cmd', 'git.exe');
  const bashExe = path.resolve('fake-git-root', 'bin', 'bash.exe');
  const exists = (candidate) => [gitExe, bashExe].includes(path.resolve(candidate));
  const found = findGitBash({
    env: { PATH: path.dirname(gitExe) },
    exists,
    whereGit: () => [],
  });
  assert.equal(found, bashExe);
});

test('buildWindowsCommand 传版本与 Git Bash 路径', () => {
  const cmd = buildWindowsCommand({
    root: ROOT,
    version: '5.2.0.14',
    bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe',
    env: {},
  });
  assert.equal(cmd.command, 'powershell.exe');
  assert.deepEqual(cmd.args.slice(0, 6), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'build-win-release.ps1'), '-Version']);
  assert.deepEqual(cmd.args.slice(6), ['5.2.0.14', '-GitBashPath', 'C:\\Program Files\\Git\\bin\\bash.exe']);
});

test('publishArgs 复用本地 Windows 包并透传发布开关', () => {
  const options = {
    ...parseArgs(['--version', '5.2.0.14', '--replace-existing', '--dry-run'], {}),
    fromGithub: false,
  };
  const args = publishArgs({ root: ROOT, version: '5.2.0.14', options });
  const script = path.join(ROOT, 'scripts', 'gitee-publish-local.js');
  assert.equal(args[0], script);
  assert.ok(args.includes('--asset-dir'));
  assert.equal(args[args.indexOf('--asset-dir') + 1], path.join(ROOT, 'release', 'windows'));
  assert.ok(args.includes('--dry-run'));
  assert.ok(args.includes('--replace-existing'));
  assert.ok(!args.includes('--skip-refs'));
});

test('publishArgs 在 --from-github 时不传本地目录', () => {
  const options = { ...parseArgs(['--version', '5.2.0.14', '--from-github'], {}), fromGithub: true };
  const args = publishArgs({ root: ROOT, version: '5.2.0.14', options });
  assert.ok(args.includes('--from-github'));
  assert.ok(!args.includes('--asset-dir'));
});

test('main 先构建再发布；--from-github 与 --skip-build 跳过构建', async () => {
  const calls = [];
  const deps = {
    log: () => {},
    errorLog: () => {},
    env: {},
    root: ROOT,
    findGitBash: () => 'C:\\Git\\bin\\bash.exe',
    spawnSync: (command, args) => {
      calls.push({ command, args });
      return { status: 0 };
    },
  };
  const code = await main(['--version', '5.2.0.14'], deps);
  assert.equal(code, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, 'powershell.exe');
  assert.ok(calls[0].args.includes('5.2.0.14'));
  assert.ok(calls[0].args.includes('C:\\Git\\bin\\bash.exe'));
  assert.equal(calls[1].command, process.execPath);
  assert.ok(calls[1].args.some((arg) => arg.includes('gitee-publish-local.js')));
  assert.ok(calls[1].args.includes(path.join(ROOT, 'release', 'windows')));

  calls.length = 0;
  assert.equal(await main(['--version', '5.2.0.14', '--skip-build'], deps), 0);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.some((arg) => arg.includes('gitee-publish-local.js')));

  calls.length = 0;
  assert.equal(await main(['--version', '5.2.0.14', '--from-github'], deps), 0);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.includes('--asset-dir'));
  assert.ok(calls[0].args.includes('--from-github'));
});

test('main 在构建失败或版本非法时返回非零且不继续发布', async () => {
  const calls = [];
  const deps = {
    log: () => {},
    errorLog: () => {},
    env: {},
    root: ROOT,
    findGitBash: () => '',
    spawnSync: (command, args) => {
      calls.push({ command, args });
      return { status: 3 };
    },
  };
  assert.equal(await main(['--version', '5.2.0.14'], deps), 3);
  assert.equal(calls.length, 1, '构建失败后不能继续上传');

  calls.length = 0;
  assert.equal(await main(['--version', 'bad'], deps), 2);
  assert.equal(calls.length, 0);
});

test('工作流只发 GitHub Release；本地入口链到一键脚本', () => {
  const fs = require('node:fs');
  const cmd = fs.readFileSync(path.join(ROOT, 'Publish-Gitee.cmd'), 'utf8');
  assert.match(cmd, /scripts\\release-local\.js/, 'Publish-Gitee.cmd 必须调用一键脚本');
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'release-local.js'), 'utf8');
  assert.match(source, /build-win-release\.ps1/, '一键脚本必须先构建 Windows 包');
  assert.match(source, /gitee-publish-local\.js/, '一键脚本必须调用 Gitee 发布脚本');
  assert.match(source, /release.*windows/, 'Windows 包复用本地构建产物');
});
