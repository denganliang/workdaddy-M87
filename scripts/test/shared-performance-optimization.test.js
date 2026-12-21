'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readSessionSizes } = require('../session-sync.js');
const { createSessionSearch } = require('../session-search.js');

const scripts = path.join(__dirname, '..');
const source = file => fs.readFileSync(path.join(scripts, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-perf-'));
  const ids = [];
  for (let p = 0; p < 7; p++) {
    const dir = path.join(root, 'projects', 'project-' + p);
    fs.mkdirSync(dir, { recursive: true });
    for (let s = 0; s < 24; s++) {
      const id = 'session-' + s;
      if (p === 0) ids.push(id);
      const file = path.join(dir, id + '.jsonl');
      fs.writeFileSync(file, JSON.stringify({ text: id + ' project-' + p + ' bodytoken' }) + '\n');
    }
  }
  return { root, ids };
}

function session(id) {
  return { id, user_id: 'wdent_a', title: id, cwd: 'E:\\demo', updated_at: Date.now() };
}

test('会话体积扫描按项目枚举，磁盘调用不随会话数平方增长且结果完整', async () => {
  const work = fixture();
  const originalLstat = fs.promises.lstat;
  const originalReaddir = fs.promises.readdir;
  let lstatCalls = 0;
  let readdirCalls = 0;
  fs.promises.lstat = async function (...args) {
    lstatCalls++;
    return originalLstat.apply(this, args);
  };
  fs.promises.readdir = async function (...args) {
    readdirCalls++;
    return originalReaddir.apply(this, args);
  };
  try {
    const sizes = await readSessionSizes(work.root, work.ids);
    assert.equal(sizes.size, 24);
    for (const id of work.ids) assert.ok(sizes.get(id) > 0, id + ' 必须保留真实体积');
    assert.ok(readdirCalls <= 9, '只应枚举 projects 和 7 个项目目录，实际 ' + readdirCalls);
    // 旧实现按会话 × 项目探测；现在按索引命中文件 + 每个命中文件一个同名目录候选。
    assert.ok(lstatCalls < work.ids.length * 7 * 2 + work.ids.length, '旧实现需要 ' + work.ids.length * 7 * 2 + ' 次探测，实际 ' + lstatCalls);
    lstatCalls = 0;
    readdirCalls = 0;
    await readSessionSizes(work.root, work.ids);
    assert.equal(readdirCalls, 1, '目录指纹未变时第二次请求只枚举 projects 根目录');
    assert.ok(lstatCalls < work.ids.length * 7 + 24, '热路径只做目录指纹与命中文件 stat，实际 ' + lstatCalls);
    const added = 'added-after-cache';
    fs.writeFileSync(path.join(work.root, 'projects', 'project-3', added + '.jsonl'), '{"text":"new"}\n');
    const refreshed = await readSessionSizes(work.root, [added]);
    assert.ok(refreshed.get(added) > 0, '目录指纹变化必须刷新路径索引');
    const dotted = 'directory-only.jsonl';
    const dottedDir = path.join(work.root, 'projects', 'project-4', dotted);
    fs.mkdirSync(dottedDir);
    fs.writeFileSync(path.join(dottedDir, 'payload.bin'), '123456789');
    assert.ok((await readSessionSizes(work.root, [dotted])).get(dotted) >= 9,
      'ID 以 .jsonl 结尾时仍须保留同名目录候选');
    const attachId = work.ids[0];
    const attachDir = path.join(work.root, 'projects', 'project-0', attachId);
    fs.mkdirSync(attachDir, { recursive: true });
    fs.writeFileSync(path.join(attachDir, 'payload.bin'), 'x'.repeat(512));
    const withAttach = (await readSessionSizes(work.root, [attachId])).get(attachId);
    const bodySize = fs.statSync(path.join(work.root, 'projects', 'project-0', attachId + '.jsonl')).size;
    assert.ok(withAttach >= bodySize + 512, '正文旁的 <id> 附件目录体积必须计入');
  } finally {
    fs.promises.lstat = originalLstat;
    fs.promises.readdir = originalReaddir;
    fs.rmSync(work.root, { recursive: true, force: true });
  }
});

test('会话体积扫描仍排除符号链接并忽略 modify_backup', async () => {
  const work = fixture();
  try {
    const backup = path.join(work.root, 'workspace', 'sessions', work.ids[0], 'modify_backup');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'large.bak'), 'x'.repeat(4096));
    let linked = false;
    try {
      fs.symlinkSync(path.join(work.root, 'projects', 'project-0', work.ids[0] + '.jsonl'),
        path.join(work.root, 'projects', 'project-1', 'linked.jsonl'), 'file');
      linked = true;
    } catch (_) { /* Windows 未授予符号链接权限时跳过该分支 */ }
    const sizes = await readSessionSizes(work.root, [...work.ids, 'linked']);
    const plain = await readSessionSizes(work.root, work.ids);
    for (const id of work.ids) assert.equal(sizes.get(id), plain.get(id), '本地备份不能改变会话体积');
    if (linked) assert.equal(sizes.get('linked'), 0, '符号链接必须返回空体积');
  } finally {
    fs.rmSync(work.root, { recursive: true, force: true });
  }
});

test('全量搜索索引每项目只枚举一次，新建会话仍可增量索引', async () => {
  const work = fixture();
  let sessions = work.ids.map(session);
  const originalLstat = fs.promises.lstat;
  const originalReaddir = fs.promises.readdir;
  let lstatCalls = 0;
  let readdirCalls = 0;
  fs.promises.lstat = async function (...args) {
    lstatCalls++;
    return originalLstat.apply(this, args);
  };
  fs.promises.readdir = async function (...args) {
    readdirCalls++;
    return originalReaddir.apply(this, args);
  };
  const search = createSessionSearch({
    dbPath: path.join(work.root, 'search.sqlite'), dataRoot: work.root,
    listSessions: async () => sessions.slice(), log: () => {},
  });
  try {
    await search.start();
    assert.equal(search.status().indexed, 24);
    assert.ok(readdirCalls <= 16, '全量索引不能逐会话重扫项目目录，实际 ' + readdirCalls);
    assert.ok(lstatCalls < 24 * 7, '旧全量索引需要至少 ' + 24 * 7 + ' 次 lstat，实际 ' + lstatCalls);
    assert.ok(search.search({ q: 'bodytoken' }).results.length > 0, '全量索引必须保留正文检索');
    fs.promises.lstat = originalLstat;
    fs.promises.readdir = originalReaddir;

    const id = 'brand-new-session';
    fs.writeFileSync(path.join(work.root, 'projects', 'project-2', id + '.jsonl'),
      JSON.stringify({ text: 'freshsearchtoken 新建正文' }) + '\n');
    sessions = [...sessions, session(id)];
    const result = await search.indexSessionNow(id);
    assert.equal(result.reason, 'indexed');
    assert.ok(search.search({ q: 'freshsearchtoken' }).results.some(row => row.sessionId === id),
      '增量索引不能使用过期的项目文件清单');
  } finally {
    fs.promises.lstat = originalLstat;
    fs.promises.readdir = originalReaddir;
    search.close();
    fs.rmSync(work.root, { recursive: true, force: true });
  }
});

test('SQLite 查询只解析一次账号身份，归一化与歧义校验保持一致', async () => {
  const daemon = source('daemon.js');
  const start = daemon.indexOf('async function sqliteQuery(');
  const end = daemon.indexOf('\n}', start) + 2;
  assert.ok(start > 0 && end > start);
  const rows = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), user_id: 'uid-' + (i % 2), value: null }));
  let resolverCalls = 0;
  let assertions = 0;
  const sandbox = {
    parameterCount: () => 0,
    sessionDatabaseParams: (_sql, params) => params,
    CODEBUDDY_SESSIONS: null,
    SESSION_DB: { all: async () => rows },
    sessionAccountResolver: () => {
      resolverCalls++;
      return {
        assertUnambiguous: uid => { assertions++; assert.ok(uid.startsWith('uid-')); },
        identity: uid => 'canonical-' + uid,
      };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, end) + '\nthis.query = sqliteQuery;', sandbox);
  return sandbox.query('SELECT ?').then(result => {
    assert.equal(resolverCalls, 1, '2000 行不能触发 4000 次账号目录 stat');
    assert.equal(assertions, 2000, '每行歧义校验不能省略');
    assert.equal(result[0].user_id, 'canonical-uid-0');
    assert.equal(result[0].value, '');
  });
});

test('四产品注入旧节点每代只清理一次，滑条拖动不跑布局过渡', () => {
  const inject = source('inject.js');
  const unit = inject.slice(inject.indexOf('function ensureUsageUnit()'), inject.indexOf('function ensureUsageLauncherLiveState()'));
  assert.match(unit, /if \(!conversationUsage\.unitLegacyCleaned\)/);
  assert.equal((unit.match(/document\.querySelectorAll/g) || []).length, 3, '三次扫描必须全部位于一次性清理分支');
  assert.match(inject, /\.wbs-session-usage-slider-track\.is-dragging \.wbs-session-usage-slider-fill[^{]*\{transition:none\}/);
});

test('Windows 包只剔除平台专属资产并保留运行期品牌 SVG、覆盖源与全部 DS_Store', () => {
  const build = source('build-win-zip.sh');
  // 运行期面板注入无条件读取 assets/*.svg，整目录删除会直接让四个 Windows 产品 ENOENT。
  assert.doesNotMatch(build, /rm -rf "\$STAGE\/scripts\/assets"/, '不能整目录删除运行期 assets');
  assert.match(build, /"\$STAGE\/scripts\/assets"\/WorkDaddy\.icns/);
  assert.match(build, /"\$STAGE\/scripts\/assets"\/macos-dmg-background\.svg/);
  assert.match(build, /rm -rf "\$STAGE\/scripts\/assets\/dmg-layout"/);
  assert.match(build, /assets\/workdaddy-logo\.svg assets\/workbuddy-buddy-mark\.svg/);
  assert.match(build, /assets\/workdaddy-app-icon-source\.svg/);
  assert.match(build, /rm -rf "\$STAGE\/scripts\/builtin-overrides"/);
  assert.match(build, /rm -f "\$STAGE\/scripts"\/\*\.miora/);
  assert.match(build, /find "\$STAGE" -name '\*\.DS_Store' -delete/);
  assert.doesNotMatch(build, /find "\$STAGE" -name '\.DS_Store' -delete/);
});
