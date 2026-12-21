'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { resolveReleaseNotes, validateReleaseNotes } = require('../release-notes.js');

const ROOT = path.join(__dirname, '..', '..');
const CURRENT_VERSION = (() => {
  const daemon = fs.readFileSync(path.join(ROOT, 'scripts', 'daemon.js'), 'utf8');
  const match = daemon.match(/^const DAEMON_VERSION = '([^']+)';$/m);
  assert.ok(match, 'daemon.js 必须声明 DAEMON_VERSION');
  return match[1];
})();

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-release-notes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeNotes(root, version, content) {
  const dir = path.join(root, 'docs', 'releases');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `v${version}.md`), content);
}

test('存在、非空且格式正确的版本说明文件会被采用', t => {
  const root = temporaryRoot(t);
  writeNotes(root, '5.2.0.12', '# v5.2.0.12\n\n## 更新\n\n- 新增能力\n\n## 修复\n\n- 修复问题\n');
  assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), 'docs/releases/v5.2.0.12.md');
});

test('版本说明格式错误时拒绝作为 Release 正文', t => {
  const root = temporaryRoot(t);
  const cases = [
    '## 更新\n\n- 缺少版本号标题\n\n## 修复\n\n- 内容',
    '# WorkDaddy v5.2.0.12\n\n## 更新\n\n- 标题含多余文字\n\n## 修复\n\n- 内容',
    '# v5.2.0.12\n\n## 修复\n\n- 缺少更新板块',
    '# v5.2.0.12\n\n## 更新\n\n- 缺少修复板块',
    '# v5.2.0.12\n\n## 更新\n\n- 内容\n\n## 修复\n\n- 内容\n\n## 其他\n\n- 多余板块',
    '# v5.2.0.12\n\n## 更新\n\n### 子标题\n\n- 三级标题不合规\n\n## 修复\n\n- 内容',
  ];
  for (const content of cases) {
    writeNotes(root, '5.2.0.12', content);
    assert.throws(
      () => resolveReleaseNotes({ root, version: '5.2.0.12' }),
      /格式不合规/,
      `不合规内容应被拒绝: ${content.slice(0, 40)}`
    );
  }
});

test('validateReleaseNotes 校验标题与两个板块', () => {
  const valid = '# v5.2.0.12\n\n## 更新\n\n- 新增\n\n## 修复\n\n- 修复';
  assert.deepEqual(validateReleaseNotes(valid, '5.2.0.12'), { ok: true, errors: [] });
  const invalid = validateReleaseNotes('# 5.2.0.12\n\n## 更新\n\n## 修复', '5.2.0.12');
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes('标题')));
});

test('说明文件缺失、空白或只有 BOM 时回退到自动生成', t => {
  const root = temporaryRoot(t);
  assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), '', '缺失时不能返回路径');
  writeNotes(root, '5.2.0.12', '   \n\t\n');
  assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), '', '空白文件不能覆盖自动说明');
  writeNotes(root, '5.2.0.12', '\uFEFF  \n');
  assert.equal(resolveReleaseNotes({ root, version: '5.2.0.12' }), '', '只有 BOM 与空白的文件视为空');
});

test('版本号格式无效时直接报错', t => {
  const root = temporaryRoot(t);
  assert.throws(() => resolveReleaseNotes({ root, version: '../5.2.0.12' }), /版本号无效/);
  assert.throws(() => resolveReleaseNotes({ root, version: '' }), /版本号无效/);
});

test('CLI 输出相对路径，缺失时静默通过', () => {
  const withNotes = spawnSync(process.execPath, ['scripts/release-notes.js', '--version', '5.2.0.12'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(withNotes.status, 0, withNotes.stderr);
  assert.equal(withNotes.stdout.trim(), 'docs/releases/v5.2.0.12.md');

  const missing = spawnSync(process.execPath, ['scripts/release-notes.js', '--version', '0.0.0'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout.trim(), '');

  const invalid = spawnSync(process.execPath, ['scripts/release-notes.js', '--version', 'bad'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /版本号无效/);
});

test('发布会优先使用版本说明文件，缺失时启用自动生成', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release-windows.yml'), 'utf8');
  assert.match(workflow, /node scripts\/release-notes\.js --version/, '发布作业必须调用说明文件解析脚本');
  assert.match(workflow, /"body_path=\$bodyPath" >> \$env:GITHUB_OUTPUT/, '解析结果必须传给发布步骤');
  assert.match(workflow, /body_path: \$\{\{ steps\.notes\.outputs\.body_path \}\}/, 'Release 必须支持版本说明文件');
  assert.match(workflow, /generate_release_notes: \$\{\{ steps\.notes\.outputs\.body_path == '' \}\}/, '没有说明文件时才启用自动生成');
  assert.match(workflow, /docs\/releases\/v[\s\S]{0,80}\.md/, '工作流必须说明文件命名约定');

  const notes = resolveReleaseNotes({ root: ROOT, version: CURRENT_VERSION });
  if (notes) {
    const text = fs.readFileSync(path.join(ROOT, notes), 'utf8');
    assert.ok(text.trim().length > 0, '现有版本说明文件不能为空');
  }

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /docs\/releases\/v<版本>\.md/, 'README 必须写明版本说明文件约定');
});
