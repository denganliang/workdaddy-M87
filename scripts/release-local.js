#!/usr/bin/env node
'use strict';

// 一键本地发布：本地构建 4 个 Windows 产品 → 同步 Gitee 发行版。
//
// 背景：CI 只发布 GitHub Release；Windows 安装包在本地全量构建，
// macOS 无法在 Windows 上构建，所以只把 4 个 dmg 从 GitHub Release 下载到
// `release/.cache/gitee-publish/<tag>/` 缓存。两步由本脚本串起来，
// 根目录 `Publish-Gitee.cmd` 只是它的双击入口。
//
// 流程：
//   1. 等 CI 把 GitHub Release 发布完成后，在本机执行本脚本；
//   2. 按版本调用 `scripts/build-win-release.ps1` 生成 release/windows 下的 12 个包；
//   3. 调用 `scripts/gitee-publish-local.js --asset-dir release/windows`：
//      Windows 包直接复用刚构建的本地文件，macOS dmg 缺失时从 GitHub Release 并发下载。
//
// 用法：
//   node scripts/release-local.js [选项]
//   Publish-Gitee.cmd [选项]
//
// 选项：
//   --version <版本>    默认取 scripts/daemon.js 的 DAEMON_VERSION
//   --skip-build        跳过 Windows 构建，直接用 release/windows 现有产物
//   --from-github       不构建也不读本地包，全部从 GitHub Release 下载
//   --dry-run           构建后只预演 Gitee 发布计划（不下载 macOS dmg、不上传）
//   --replace-existing  同版本重建后覆盖 Gitee 同名附件
//   --skip-refs         不推送分支与标签到 Gitee
//   --no-verify         跳过匿名回读校验
//   --keep <n>          保留最近 n 个发行版（默认 1）
//   --github-repo <repo>、--repo <owner/repo>、--notes-file <文件>、--target <commit>、
//   --platforms <列表> 透传给 gitee-publish-local.js
//   --git-bash <路径>   显式指定 Git Bash（默认读 GIT_BASH_PATH 或自动探测）
//   --help
//
// 退出码：0 成功；2 参数或流程失败（构建/发布子进程的失败码原样返回）。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

const USAGE = [
  '用法: node scripts/release-local.js [选项]',
  '',
  '  --version <版本>     默认取 scripts/daemon.js 的 DAEMON_VERSION',
  '  --skip-build         跳过 Windows 构建，直接用 release/windows 现有产物发布',
  '  --from-github        不构建也不读本地包，全部从 GitHub Release 下载',
  '  --dry-run            构建后只预演 Gitee 发布计划（不下载 macOS dmg、不上传）',
  '  --replace-existing   同版本重建后覆盖 Gitee 同名附件',
  '  --skip-refs          不推送分支与标签到 Gitee',
  '  --no-verify          跳过匿名回读校验',
  '  --keep <n>           保留最近 n 个发行版，默认 1',
  '  --github-repo <repo> 覆盖 GitHub 源仓库',
  '  --repo <owner/repo>  覆盖 Gitee 目标仓库',
  '  --notes-file <文件>  覆盖发行版说明正文',
  '  --target <commit>    覆盖 Gitee 发行版 target_commitish',
  '  --platforms <列表>   覆盖上传平台（默认 windows,macos）',
  '  --git-bash <路径>    显式指定 Git Bash（默认读 GIT_BASH_PATH 或自动探测）',
  '  --help               显示本帮助',
].join('\n');

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    version: '',
    skipBuild: false,
    fromGithub: false,
    dryRun: false,
    replaceExisting: false,
    skipRefs: false,
    noVerify: false,
    keep: '',
    githubRepo: '',
    repo: '',
    notesFile: '',
    target: '',
    platforms: '',
    gitBashPath: env.GIT_BASH_PATH || '',
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(flag + ' 缺少取值');
      index += 1;
      return argv[index];
    };
    if (flag === '--version') options.version = next();
    else if (flag === '--skip-build' || flag === '--no-build') options.skipBuild = true;
    else if (flag === '--from-github') options.fromGithub = true;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--replace-existing' || flag === '--force') options.replaceExisting = true;
    else if (flag === '--skip-refs') options.skipRefs = true;
    else if (flag === '--no-verify') options.noVerify = true;
    else if (flag === '--keep') options.keep = next();
    else if (flag === '--github-repo') options.githubRepo = next();
    else if (flag === '--repo') options.repo = next();
    else if (flag === '--notes-file') options.notesFile = next();
    else if (flag === '--target') options.target = next();
    else if (flag === '--platforms') options.platforms = next();
    else if (flag === '--git-bash') options.gitBashPath = next();
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error('未知参数: ' + flag);
  }
  return options;
}

function readDaemonVersion(root = ROOT) {
  const source = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  const match = source.match(/const DAEMON_VERSION = '([^']+)'/);
  return match ? match[1] : '';
}

function isWslBash(candidate) {
  return /[\\/]windows[\\/](system32|sysnative|syswow64)[\\/]/i.test(candidate);
}

function listGitExecutables(env = process.env) {
  try {
    const out = execFileSync('where', ['git'], {
      encoding: 'utf8',
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch (_) {
    return [];
  }
}

// 定位 Git for Windows 自带的 Git Bash。不能直接用 `bash`：
// 装了 WSL 的机器上 PATH 里的 bash 会先命中 System32\bash.exe，构建脚本在 WSL 里会失败。
function findGitBash({
  env = process.env,
  exists = fs.existsSync,
  whereGit = () => listGitExecutables(env),
} = {}) {
  const seen = new Set();
  const check = (candidate) => {
    if (!candidate) return '';
    const resolved = path.resolve(String(candidate));
    const key = resolved.toLowerCase();
    if (seen.has(key)) return '';
    seen.add(key);
    if (isWslBash(resolved)) return '';
    return exists(resolved) ? resolved : '';
  };
  const direct = check(env.GIT_BASH_PATH);
  if (direct) return direct;

  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]
    .filter(Boolean);
  for (const base of roots) {
    for (const rel of ['Git\\bin\\bash.exe', 'Git\\usr\\bin\\bash.exe']) {
      const hit = check(path.join(base, rel));
      if (hit) return hit;
    }
  }

  // where.exe 在中文安装目录下输出 GBK，Node 以 UTF-8 解码后路径变成乱码，
  // 逐级回推必然找不到 bash.exe。PATH 来自环境变量（Windows 内部是 UTF-16），
  // 中文路径不会失真，因此优先从 PATH 找 git.exe，找不到才退回 where.exe。
  const pathValue = env.PATH || env.Path || '';
  let gitPaths = [];
  for (const rawDir of String(pathValue).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    // 只把 git 安装目录当起点：System32 这类 PATH 目录不该被当成 Git 根。
    if (!dir || !/git/i.test(dir)) continue;
    const gitExe = path.join(dir, 'git.exe');
    if (exists(path.resolve(gitExe))) gitPaths.push(gitExe);
  }
  if (!gitPaths.length) {
    try { gitPaths = whereGit() || []; } catch (_) { gitPaths = []; }
  }
  for (const gitPath of gitPaths) {
    if (!gitPath || !/git\.exe$/i.test(gitPath)) continue;
    let dir = path.dirname(gitPath);
    for (let depth = 0; depth < 4; depth += 1) {
      for (const rel of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
        const hit = check(path.join(dir, rel));
        if (hit) return hit;
      }
      const parent = path.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }

  for (const rawDir of String(pathValue).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const rel of ['bash.exe', 'usr\\bin\\bash.exe']) {
      const hit = check(path.join(dir, rel));
      if (hit) return hit;
    }
  }
  return '';
}

function buildWindowsCommand({ root = ROOT, version, bashPath = '', env = process.env, powershell = '' }) {
  const command = powershell || env.WORKDADDY_POWERSHELL || 'powershell.exe';
  const args = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', path.join(root, 'scripts', 'build-win-release.ps1'),
    '-Version', version,
  ];
  if (bashPath) args.push('-GitBashPath', bashPath);
  return { command, args };
}

function publishArgs({ root = ROOT, version, options }) {
  const args = [path.join(root, 'scripts', 'gitee-publish-local.js'), '--version', version];
  if (options.fromGithub) args.push('--from-github');
  else args.push('--asset-dir', path.join(root, 'release', 'windows'));
  if (options.dryRun) args.push('--dry-run');
  if (options.replaceExisting) args.push('--replace-existing');
  if (options.skipRefs) args.push('--skip-refs');
  if (options.noVerify) args.push('--no-verify');
  if (options.keep) args.push('--keep', String(options.keep));
  if (options.githubRepo) args.push('--github-repo', String(options.githubRepo));
  if (options.repo) args.push('--repo', String(options.repo));
  if (options.notesFile) args.push('--notes-file', String(options.notesFile));
  if (options.target) args.push('--target', String(options.target));
  if (options.platforms) args.push('--platforms', String(options.platforms));
  return args;
}

function publishCommand({ root = ROOT, version, options }) {
  return {
    command: process.execPath,
    args: publishArgs({ root, version, options }),
  };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || ((line) => console.log(line));
  const errorLog = deps.errorLog || ((line) => console.error(line));
  const env = deps.env || process.env;
  const root = deps.root || ROOT;
  const spawn = deps.spawnSync || spawnSync;
  try {
    const options = parseArgs(argv, env);
    if (options.help) {
      log(USAGE);
      return 0;
    }
    const version = String(options.version || readDaemonVersion(root) || '').trim();
    if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(version)) {
      throw new Error('版本号必须是 x.y.z 或 x.y.z.w 格式，实际为: ' + (version || '(空)'));
    }

    const shouldBuild = !options.skipBuild && !options.fromGithub;
    if (shouldBuild) {
      const locateBash = deps.findGitBash || ((opts) => findGitBash(opts));
      const bashPath = options.gitBashPath || locateBash({ env });
      if (bashPath) log('[release] Git Bash: ' + bashPath);
      const build = buildWindowsCommand({ root, version, bashPath, env });
      log('[release] 构建 Windows 四个产品（版本 ' + version + '）...');
      const built = spawn(build.command, build.args, { stdio: 'inherit', cwd: root, env });
      if (built.error) throw built.error;
      if (built.status !== 0) {
        errorLog('[release] Windows 构建失败，退出码 ' +
          (built.status === null ? String(built.signal || '未知') : built.status));
        return built.status === null ? 1 : built.status;
      }
    } else if (options.fromGithub) {
      log('[release] 跳过 Windows 构建：--from-github 直接使用 GitHub 官方资产');
    } else {
      log('[release] 跳过 Windows 构建：--skip-build 使用 release/windows 现有产物');
    }

    const publish = publishCommand({ root, version, options });
    log('[release] 同步 Gitee 发行版' + (options.dryRun ? '（预演，不下载不上传）' : '') + '...');
    const published = spawn(publish.command, publish.args, { stdio: 'inherit', cwd: root, env });
    if (published.error) throw published.error;
    if (published.status !== 0) {
      return published.status === null ? 1 : published.status;
    }
    return 0;
  } catch (error) {
    errorLog('[release] ' + (error && error.message ? error.message : String(error)));
    return 2;
  }
}

module.exports = {
  USAGE,
  parseArgs,
  readDaemonVersion,
  isWslBash,
  listGitExecutables,
  findGitBash,
  buildWindowsCommand,
  publishArgs,
  publishCommand,
  main,
};

if (require.main === module) {
  main().then((code) => process.exit(code || 0));
}
