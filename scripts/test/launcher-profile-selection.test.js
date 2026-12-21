'use strict';

// 源码树两个产品启动器并存：WorkDaddyLauncher.exe / CodeDaddyCNLauncher.exe 是同一份
// 原生二进制的副本，scripts/profile-id.txt 恒为 workbuddy-cn。用户直接双击产品名 EXE
// （不经 Start-*.cmd、不带 --profile）时，Go 启动器必须先按自身文件名认领产品，
// 否则一律读成 workbuddy-cn，表现为「启动 CodeDaddy 却开了 WorkDaddy」。
//
// 本测试锁定两条不变量：
//   1) 四个产品的 <fileBase>Launcher.exe 都在 Go 源码映射到各自 profile（四产品同源，
//      新增/改名产品时这里会先失败）；
//   2) readProfile 的优先级必须是「显式 --profile > 文件名 > profile-id.txt」，
//      显式参数不能被文件名覆盖，文件名判定不能排到 profile-id.txt 之后。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { BUILD_PRODUCTS } = require('../profiles.js');

const ROOT = path.join(__dirname, '..', '..');
const goSource = fs.readFileSync(path.join(ROOT, 'scripts', 'windows-native', 'main.go'), 'utf8');

function mappingBody() {
  const match = goSource.match(/func profileFromLauncherBaseName\(exeName string\) string \{([\s\S]*?)\n\}/);
  assert.ok(match, '缺少 profileFromLauncherBaseName 函数');
  return match[1];
}

// 把 Go switch 的 case 抽成 {exeName: profile常量} 映射，用真实源码而不是注释断言。
function parseLauncherCases(body) {
  const map = new Map();
  const re = /case\s+"([^"]+)":\s*\n\s*return\s+(profile\w+)/g;
  let m;
  while ((m = re.exec(body)) !== null) map.set(m[1].toLowerCase(), m[2]);
  return map;
}

test('四个产品启动器文件名都映射到各自 profile', () => {
  const body = mappingBody();
  const cases = parseLauncherCases(body);
  assert.ok(cases.size >= 4, `文件名映射条目不足：${cases.size}`);

  // profiles.js 是 fileBase 的唯一来源；Go 里的 profile 常量必须与产品 id 对齐。
  const constantFor = {
    'workbuddy-cn': 'profileCN',
    'workbuddy-ai': 'profileAI',
    'codebuddy-cn': 'profileCodeCN',
    'codebuddy-intl': 'profileCodeIntl',
  };
  for (const [id, product] of Object.entries(BUILD_PRODUCTS)) {
    const exeName = `${product.fileBase}Launcher.exe`.toLowerCase();
    const want = constantFor[id];
    assert.ok(want, `产品 ${id} 没有登记 Go profile 常量`);
    assert.equal(cases.get(exeName), want, `${exeName} 在 Go 启动器里未映射到 ${want}`);
  }
});

test('readProfile 优先级：显式 --profile > 文件名 > profile-id.txt', () => {
  const readMatch = goSource.match(/func readProfile\(appDir string\) string \{([\s\S]*?)\n\}/);
  assert.ok(readMatch, '缺少 readProfile 函数');
  assert.match(readMatch[1], /os\.Executable\(\)/, 'readProfile 必须从当前可执行文件取启动器名');
  assert.match(readMatch[1], /readProfileWithLauncher\(appDir, launcherName\)/, 'readProfile 必须调用可注入的优先级函数');

  const match = goSource.match(/func readProfileWithLauncher\(appDir, launcherName string\) string \{([\s\S]*?)\n\}/);
  assert.ok(match, '缺少 readProfileWithLauncher 函数');
  const body = match[1];

  const explicitAt = body.indexOf('argumentValue("--profile")');
  const nameAt = body.indexOf('profileFromLauncherBaseName');
  const fileAt = body.indexOf('profile-id.txt');

  assert.ok(explicitAt >= 0, '必须支持显式 --profile');
  assert.ok(nameAt >= 0, '必须按启动器文件名判定产品');
  assert.ok(fileAt >= 0, '必须保留 profile-id.txt 兜底');
  assert.ok(explicitAt < nameAt, '显式 --profile 必须优先于文件名判定');
  assert.ok(nameAt < fileAt, '文件名判定必须优先于 profile-id.txt');
});
