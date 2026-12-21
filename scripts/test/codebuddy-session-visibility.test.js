'use strict';
// CodeDaddy 会话读取：体积必须覆盖新落点（projects/file-history），列表必须跳过
// 官方不展示的空草稿会话。两者都是「面板读出来的东西和官方界面不一致」的回归点。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const vm = require('node:vm');
const sessionSync = require('../session-sync');
const {createCodeBuddyFiles} = require('../codebuddy-files');

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-sizes-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function write(file, bytes) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
}

// 旧落点：per-account 历史树，1.12x 之前会话正文在这里。
function legacySession(root, uid, cwd, id, bytes) {
  const workspace = crypto.createHash('md5').update(path.normalize(cwd)).digest('hex');
  const dir = path.join(root, uid, 'CodeBuddyIDE', uid, 'history', workspace, id);
  write(path.join(dir, 'messages.json'), bytes);
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({messages: []}));
  return dir;
}

test('CodeDaddy 会话体积取新落点与旧历史树的较大值', async (t) => {
  const legacyRoot = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(legacyRoot, 'workspace');
  const files = createCodeBuddyFiles({root: legacyRoot, dataRoot, sync: sessionSync});

  // 只有新落点：旧树里没有这条会话，仍然要算出真实体积。
  files.register({id: 'modern-only', user_id: 'uid-a', cwd});
  write(path.join(dataRoot, 'projects', 'c-Users-x-work', 'modern-only.jsonl'), 200);
  // 只有旧历史树：新版客户端不会再写它，历史会话不能被算成 0。
  files.register({id: 'legacy-only', user_id: 'uid-a', cwd});
  legacySession(legacyRoot, 'uid-a', cwd, 'legacy-only', 300);
  // 两边都有：取较大值，不能相加成两份。
  files.register({id: 'both', user_id: 'uid-a', cwd});
  write(path.join(dataRoot, 'projects', 'c-Users-x-work', 'both.jsonl'), 500);
  legacySession(legacyRoot, 'uid-a', cwd, 'both', 100);
  // 空会话：两处都没有字节，必须是 0 而不是 null。
  files.register({id: 'empty', user_id: 'uid-a', cwd});
  // 未登记归属（工作目录无效）的会话只能按新落点算。
  write(path.join(dataRoot, 'projects', 'c-Users-x-work', 'unregistered.jsonl'), 40);

  const sizes = await files.sessionSizes(['modern-only', 'legacy-only', 'both', 'empty', 'unregistered']);
  assert.equal(sizes.get('modern-only'), 200, '新落点会话不能读成 0 B');
  assert.ok(sizes.get('legacy-only') >= 300, '旧历史树会话不能读成 0 B');
  assert.equal(sizes.get('both'), 500, '两处都在时取较大值');
  assert.equal(sizes.get('empty'), 0, '真正空的会话是 0 而不是未知');
  assert.equal(sizes.get('unregistered'), 40, '未登记归属的会话按新落点计算');
});

test('CodeDaddy 会话体积纳入新版 file-history 与 artifact-index', async (t) => {
  const legacyRoot = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(legacyRoot, 'workspace');
  const files = createCodeBuddyFiles({root: legacyRoot, dataRoot, sync: sessionSync});
  files.register({id: 'modern-extra', user_id: 'uid-a', cwd});
  write(path.join(dataRoot, 'projects', 'p1', 'modern-extra.jsonl'), 100);
  write(path.join(dataRoot, 'file-history', 'modern-extra', 'h.json'), 50);
  write(path.join(dataRoot, 'artifact-index', 'modern-extra.json'), 20);
  const sizes = await files.sessionSizes(['modern-extra']);
  assert.ok(sizes.get('modern-extra') >= 170, '新版 file-history 与 artifact-index 必须计入会话体积');
});

test('新落点体积读失败时保持未知，不能压成 0 触发草稿隐藏', async (t) => {
  const legacyRoot = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(legacyRoot, 'workspace');
  // 新落点读取失败/超时：sync 返回 null 表示「读不出来」，不是「0 字节」。
  const files = createCodeBuddyFiles({
    root: legacyRoot,
    dataRoot,
    sync: { readSessionSizes: async () => new Map([['unknown', null]]) },
  });
  files.register({id: 'unknown', user_id: 'uid-a', cwd});
  const sizes = await files.sessionSizes(['unknown']);
  assert.equal(sizes.get('unknown'), null, '未知必须保持未知，压成 0 会把有正文的会话当空草稿隐藏');
});

test('新落点整体读取失败时，旧历史树有正文的会话仍按旧树体积算', async (t) => {
  const legacyRoot = tempRoot(t);
  const dataRoot = tempRoot(t);
  const cwd = path.join(legacyRoot, 'workspace');
  const files = createCodeBuddyFiles({
    root: legacyRoot,
    dataRoot,
    sync: { readSessionSizes: async () => { throw new Error('fs 不可读'); } },
  });
  files.register({id: 'legacy-only', user_id: 'uid-a', cwd});
  legacySession(legacyRoot, 'uid-a', cwd, 'legacy-only', 300);
  const sizes = await files.sessionSizes(['legacy-only']);
  assert.ok(sizes.get('legacy-only') >= 300, '旧树有正文时不能因为新落点读失败而算成未知或 0');
});

test('会话体积读取走 profile 装配后的 sync，而不是 WorkBuddy 的库目录', async (t) => {
  const legacyRoot = tempRoot(t);
  const dataRoot = tempRoot(t);
  const files = createCodeBuddyFiles({root: legacyRoot, dataRoot, sync: sessionSync});
  files.register({id: 'sess-x', user_id: 'uid-a', cwd: path.join(legacyRoot, 'workspace')});
  write(path.join(dataRoot, 'projects', 'c-Users-x-work', 'sess-x.jsonl'), 640);
  // daemon 传进来的第一个参数对 CodeDaddy 无意义（它是 vscdb 所在目录），必须忽略。
  const sizes = await files.sync.readSessionSizes(path.join(dataRoot, 'User'), ['sess-x']);
  assert.equal(sizes.get('sess-x'), 640);
});

// 把 daemon 里的草稿过滤函数原样放进沙箱执行，锁住「哪些会话会被隐藏」。
function draftSandbox(options = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('async function hideCodeBuddyDraftSessions(');
  const end = source.indexOf('\nconst CODEBUDDY_SESSIONS', start);
  assert.ok(start > 0 && end > start, 'hideCodeBuddyDraftSessions 必须可定位');
  const logs = [];
  const sandbox = {
    logs,
    log: (line) => logs.push(line),
    PROFILE: {capabilities: {hideEmptyDraftSessions: options.enabled !== false}},
    codeBuddyFiles: {
      sessionSizes: options.failing
        ? async () => { throw new Error('fs 不可读'); }
        : async (ids) => new Map(ids.map((id) => [id, Object.prototype.hasOwnProperty.call(options.sizes || {}, id) ? options.sizes[id] : 0])),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext('this.filter = ' + source.slice(start, end).trim() + ';', sandbox);
  return sandbox;
}

function items(records) {
  const list = records.map((record) => ({key: 'session:' + record.conversationId, value: JSON.stringify(record)}));
  const parsed = new Map(list.map((item, index) => [item, records[index]]));
  return {list, parsed};
}

test('CodeDaddy 空草稿会话在读取阶段被跳过', async () => {
  const sandbox = draftSandbox({sizes: {'has-body': 512}});
  const {list, parsed} = items([
    {conversationId: 'draft', title: '', status: 'Pending'},
    {conversationId: 'has-body', title: '', status: 'Pending'},
    {conversationId: 'titled', title: '审查代码一致性', status: 'Pending'},
    {conversationId: 'working', title: '', status: 'Working'},
  ]);
  const kept = await sandbox.filter(list, parsed);
  assert.deepEqual(kept.map((item) => JSON.parse(item.value).conversationId), ['has-body', 'titled', 'working']);
  assert.ok(sandbox.logs.some((line) => line.includes('跳过 1 条空草稿会话')));
});

test('草稿过滤只对登记了能力的 CodeDaddy 生效', async () => {
  const sandbox = draftSandbox({enabled: false});
  const {list, parsed} = items([{conversationId: 'draft', title: '', status: 'Pending'}]);
  const kept = await sandbox.filter(list, parsed);
  assert.equal(kept.length, 1, 'WorkDaddy 没有空草稿概念，列表保持原样');
});

test('体积读不出来时草稿过滤放行，不能凭空隐藏会话', async () => {
  const sandbox = draftSandbox({failing: true});
  const {list, parsed} = items([{conversationId: 'draft', title: '', status: 'Pending'}]);
  const kept = await sandbox.filter(list, parsed);
  assert.equal(kept.length, 1);
  assert.ok(sandbox.logs.some((line) => line.includes('本次不隐藏')));
});

test('体积未知（null）的草稿按未知处理，不隐藏', async () => {
  const sandbox = draftSandbox({sizes: {draft: null}});
  const {list, parsed} = items([{conversationId: 'draft', title: '', status: 'Pending'}]);
  const kept = await sandbox.filter(list, parsed);
  assert.equal(kept.length, 1);
});

test('daemon 装配把真实数据根交给 CodeDaddy 会话读取', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(
    source,
    /createCodeBuddyFiles\(\{root: PROFILE\.historyRoot, dataRoot: PROFILE\.dataRoot,/,
    '会话体积必须能从 ~/.codebuddy/projects 读，不能只认旧的历史树',
  );
  const readItems = source.slice(
    source.indexOf('readItems: async () => {'),
    source.indexOf('\n  writeChanges: async changes => {'),
  );
  assert.match(readItems, /return hideCodeBuddyDraftSessions\(items, parsed\);/, '读取路径必须接上草稿过滤');
  assert.match(readItems, /parsed\.set\(item, r\);/, '过滤要复用同一次 JSON.parse 结果，不能二次解析');
  const sessionStore = require('../codebuddy-session-store');
  assert.equal(typeof sessionStore.createCodeBuddySessionStore, 'function');
});
