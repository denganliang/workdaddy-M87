'use strict';

// 暂存提示词增强：WorkDaddy 官方队列暂存项与本地暂存统一显示，默认当前账号当前会话、
// 可切全部会话；支持展开全文、编辑保存、发送、删除。发送/保存失败不误删记录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = read('inject.js');
const daemonSource = read('daemon.js');

function slice(source, from, to, label) {
  const start = source.indexOf(from);
  assert.ok(start > 0, `${label} 起点不存在`);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `${label} 终点不存在`);
  return source.slice(start, end);
}

test('暂存卡片提供范围切换、全文预览、编辑保存与发送删除入口', () => {
  assert.match(injectSource, /var stashUi = \{ scope: 'current', data: null, expandedKey: '', editingKey: '', contents: Object\.create\(null\), busyKey: '' \};/, '默认只看当前会话');
  const markup = injectSource.slice(
    injectSource.indexOf('<div class="wbs-pcard wbs-stash-card" id="wbs-stash-card"'),
    injectSource.indexOf('<div class="wbs-sess-filters">', injectSource.indexOf('<div class="wbs-pcard wbs-stash-card" id="wbs-stash-card"'))
  );
  assert.match(markup, /id="wbs-stash-scope"/, '范围切换按钮');
  assert.match(markup, /id="wbs-stash-count"/, '数量标记');
  const render = slice(injectSource, '    function renderStashRecords(data) {', '    function loadStashRecords() {', 'renderStashRecords');
  assert.match(render, /data-stash-toggle="/, '点击预览展开全文');
  assert.match(render, /data-stash-edit="/, '编辑按钮');
  assert.match(render, /data-stash-send="/, '发送按钮');
  assert.match(render, /data-stash-del="/, '删除按钮');
  assert.match(render, /data-stash-save="/, '保存按钮');
  assert.match(render, /data-stash-cancel="/, '取消编辑按钮');
  assert.match(render, /class="wbs-stash-editor"/, '编辑用多行文本框');
  assert.match(render, /stashUi\.scope === 'all' \? '全部会话' : '当前会话'/, '范围按钮文案随范围切换');
  assert.match(render, /otherSession \? ' disabled title="请先切换到对应会话再发送"'/, '跨会话发送按钮禁用并说明原因');
  assert.match(render, /esc\(fullText \|\| \(content \? '暂存提示词' : '加载中'\)\)/, '全文区空内容也有占位');
});

test('暂存列表旧请求失败不会隐藏新请求刚画出的卡片', async () => {
  const loadSrc = slice(injectSource, '    function loadStashRecords() {', '    function stashRecordByKey(key) {', 'loadStashRecords');
  const deferreds = [];
  const card = { hidden: true, queries: 0 };
  const renderCalls = [];
  const sandbox = {
    Promise,
    sessionsPane: {
      querySelector(selector) {
        if (selector !== '#wbs-stash-card') return null;
        card.queries += 1;
        return card;
      },
    },
    sessState: { stash: true },
    stashUi: { loadSeq: 0, scope: 'current', data: null },
    syncStashQueueMirror: () => Promise.resolve(false),
    renderStashRecords(data) {
      renderCalls.push(data);
      card.hidden = !(data && data.records && data.records.length);
    },
    api() {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      deferreds.push({ resolve, reject });
      return promise;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(loadSrc + '\nthis.load = loadStashRecords;', sandbox);

  const first = sandbox.load();
  const second = sandbox.load();
  assert.equal(sandbox.stashUi.loadSeq, 2, '第二次加载推进序号');
  deferreds[1].resolve({ records: [{ key: 'new' }] });
  await second;
  assert.equal(card.hidden, false, '新请求成功画出列表');
  assert.equal(renderCalls.length, 1, '新请求完成渲染');
  const hiddenAfterRender = card.hidden;

  // 旧请求此时失败：序号已过期，不能隐藏新请求画出来的卡片。
  deferreds[0].reject(new Error('network'));
  await first;
  assert.equal(card.hidden, hiddenAfterRender, '旧请求失败不隐藏新列表');
  assert.equal(renderCalls.length, 1, '旧失败不触发额外渲染');

  // 当前序号失败且暂存仍启用：隐藏卡片。
  const third = sandbox.load();
  deferreds[2].reject(new Error('network'));
  await third;
  assert.equal(card.hidden, true, '当前请求失败隐藏卡片');

  // 当前序号失败但暂存已关闭：由关闭态负责，不再走失败兜底隐藏。
  card.hidden = false;
  const fourth = sandbox.load();
  sandbox.sessState.stash = false;
  deferreds[3].reject(new Error('network'));
  await fourth;
  assert.equal(card.hidden, false, '暂存已关闭时失败分支不额外隐藏卡片');
});

test('范围切换与全文读取走统一事件委托', () => {
  const handler = slice(injectSource, '    function onStashCardClick(event) {', '    function buildSessionsPane() {', 'onStashCardClick');
  assert.match(handler, /stashUi\.scope = stashUi\.scope === 'all' \? 'current' : 'all';/);
  assert.match(handler, /renderStashRecords\(stashUi\.data\);/, '切换范围立即重画');
  assert.match(handler, /var toggleBtn = target\.closest\('\[data-stash-toggle\]'\);[\s\S]{0,1200}?ensureStashContent\(tkey\)/, '展开时按 key 取完整内容');
  assert.match(handler, /toast\(error\.message \|\| '暂存详情读取失败', true, root\);/, '详情读取失败明确提示');
  assert.match(injectSource, /'\/api\/stash-get\?key=' \+ encodeURIComponent\(key\)/, '详情接口带 key');
});

test('编辑保存先移除官方队列条目并解除关联，保存失败不清空记录', () => {
  const save = slice(injectSource, "var saveBtn = target.closest('[data-stash-save]');", "var sendBtn = target.closest('[data-stash-send]');", 'save flow');
  assert.match(save, /var prep = dropQueue\s*\?\s*removeStashQueueItem\(srec\)\.then\(function \(\) \{ return unlinkStashQueueRecord\(srec\); \}\)\s*:\s*Promise\.resolve\(true\);/, '先删官方队列项并清本地队列关联');
  assert.match(save, /api\('\/api\/stash-update', \{[\s\S]{0,220}?queueItemId: null/, '保存提交内容并解除队列关联');
  assert.match(save, /if \(!result \|\| !result\.ok\) throw new Error/, '接口返回失败按失败处理');
  assert.match(save, /toast\('保存失败 ' \+ \(error\.message \|\| error\), true, root\);/, '保存失败明确提示');
  assert.doesNotMatch(save, /\/api\/stash-delete/, '保存失败不会删记录');
  assert.match(save, /toast\('暂存已保存', false, root\);/, '保存成功提示');
  assert.doesNotMatch(save, /record\.source = /, '来源字段交回 daemon 维护');
});

test('发送与删除先解除队列关联；发送失败提示且不误删', () => {
  const flow = slice(injectSource, "var sendBtn = target.closest('[data-stash-send]');", '    function buildSessionsPane() {', 'send/delete flow');
  assert.match(flow, /var task = rec\.queueItemId\s*\?\s*removeStashQueueItem\(rec\)\.then\(function \(\) \{ return unlinkStashQueueRecord\(rec\); \}\)\s*:\s*Promise\.resolve\(true\);/, '移除官方队列项后先清队列关联');
  assert.match(flow, /api\(sending \? '\/api\/stash-send' : '\/api\/stash-delete', \{[\s\S]{0,260}?body: JSON\.stringify\(sending \? \{ key: key, mode: 'delete' \} : \{ key: key \}\)/, '发送走 stash-send 带删除模式，删除走 stash-delete');
  assert.match(flow, /if \(!result \|\| !result\.ok\) throw new Error[\s\S]{0,220}?delete stashUi\.contents\[key\];/, '只有接口成功后才清本地缓存');
  assert.match(flow, /\.catch\(function \(error\) \{\s*toast\('操作失败 ' \+ \(error\.message \|\| error\), true, root\);/, '失败明确提示');
  assert.doesNotMatch(flow.slice(flow.indexOf(".catch(function (error) {")), /delete stashUi\.contents/, '失败分支不得删记录');
  assert.match(flow, /if \(sending && mismatch\) \{\s*toast\('请先切换到对应会话再发送', true, root\);/, '跨会话发送给出提示');
  assert.match(injectSource, /function unlinkStashQueueRecord\(record\) \{[\s\S]{0,620}?queueItemId: null[\s\S]{0,180}?record\.queueItemId = null;/, '解除关联把服务端与本地记录的 queueItemId 一起清掉');
});

test('队列镜像记录进池前先清已出队项，不重复写入同一条', () => {
  const sync = slice(injectSource, '    function syncStashQueueMirror(data) {', '    function stashRecordsForCurrentScope(data) {', 'syncStashQueueMirror');
  assert.match(sync, /if \(linked\[qid\]\) return;/, '已关联的队列条目不再写新暂存');
  assert.match(sync, /source: 'queue',\s*queueItemId: qid,/, '镜像保留来源和队列条目 id');
  assert.match(sync, /conversationId: info\.sessionId,\s*sessionId: info\.sessionId,/, '镜像同时写会话 id');
  assert.match(sync, /if \(!present\[qid\]\) \{[\s\S]{0,180}?'\/api\/stash-delete'/, '官方队列已无此条则清本地镜像');
});

test('daemon 暂存记录和列表都带来源、队列条目与会话 id', () => {
  const post = slice(daemonSource, "if (req.method === 'POST' && p === '/api/stash') {", "// 暂存提示词列表", 'stash post');
  assert.match(post, /source: body\.source \|\| null,/);
  assert.match(post, /queueItemId: body\.queueItemId \|\| null,/);
  assert.match(post, /sessionId: body\.sessionId \|\| body\.conversationId \|\| null,/);
  const list = slice(daemonSource, "if (req.method === 'GET' && p === '/api/stash-list') {", "// 暂存提示词详情", 'stash list');
  assert.match(list, /source: r\.source \|\| null,/);
  assert.match(list, /queueItemId: r\.queueItemId \|\| null,/);
  assert.match(list, /sessionId: r\.sessionId \|\| r\.conversationId \|\| null,/);
});

test('/api/stash-update 只改内容或队列关联，不改 uid/会话与来源方向', async () => {
  const block = slice(
    daemonSource,
    "  if (req.method === 'POST' && p === '/api/stash-update') {",
    '\n\n  // 删除单条暂存记录',
    'stash-update handler'
  );
  assert.ok(block.includes("if (req.method === 'POST' && p === '/api/stash-update') {"));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-stash-update-'));
  try {
    const createHarness = (initial) => {
      const records = { k1: initial };
      const res = { status: 0, body: null };
      const sandbox = {
        req: { method: 'POST' },
        res: {},
        p: '/api/stash-update',
        DATA_DIR: temp,
        fs,
        path,
        log() {},
        readBody: () => Promise.resolve(sandbox.__body),
        json: (_res, status, body) => { res.status = status; res.body = body; return { status, body }; },
        stashRecordByKey: (key) => records[key] || null,
        stashFilePath: (key) => path.join(temp, key + '.json'),
        __body: null,
        records,
      };
      vm.createContext(sandbox);
      vm.runInContext('function __handle() {\n' + block + '\n}\nthis.__handle = __handle;', sandbox);
      return { sandbox, res, records };
    };
    fs.writeFileSync(path.join(temp, 'stash-index.json'), JSON.stringify([{ key: 'k1', summary: { textLen: 3, itemCount: 0, itemTypes: [] } }]));

    const initial = () => ({
      uid: 'U1',
      conversationId: 'S1',
      savedAt: '2026-12-16T00:00:00.000Z',
      source: 'queue',
      queueItemId: 'q1',
      sessionId: 'S1',
      content: { text: 'old', textLen: 3, items: [], orderedBlocks: [] },
      summary: { textLen: 3, itemCount: 0, itemTypes: [] },
    });

    // 只清队列关联：内容保持原样，来源退回本地。
    const h1 = createHarness(initial());
    h1.sandbox.__body = { key: 'k1', queueItemId: null };
    let out = await h1.sandbox.__handle();
    assert.equal(out.body.ok, true, JSON.stringify(out.body));
    assert.equal(h1.records.k1.queueItemId, null);
    assert.equal(h1.records.k1.source, 'local');
    assert.equal(h1.records.k1.uid, 'U1');
    assert.equal(h1.records.k1.conversationId, 'S1');
    assert.equal(h1.records.k1.content.text, 'old');
    const onDisk = JSON.parse(fs.readFileSync(path.join(temp, 'k1.json'), 'utf8'));
    assert.equal(onDisk.queueItemId, null);

    // 带内容更新：重算 textLen/items/summary，并同步索引摘要。
    const h2 = createHarness(initial());
    h2.sandbox.__body = { key: 'k1', content: { text: '  new text  ', items: [{ type: 'image' }] } };
    out = await h2.sandbox.__handle();
    assert.equal(out.body.ok, true);
    assert.equal(h2.records.k1.content.text, '  new text  ');
    assert.equal(h2.records.k1.content.textLen, 8);
    assert.equal(h2.records.k1.content.items.length, 1);
    assert.deepEqual(Array.from(h2.records.k1.content.orderedBlocks), []);
    assert.deepEqual(
      { textLen: h2.records.k1.summary.textLen, itemCount: h2.records.k1.summary.itemCount, itemTypes: Array.from(h2.records.k1.summary.itemTypes) },
      { textLen: 8, itemCount: 1, itemTypes: ['image'] }
    );
    const idx = JSON.parse(fs.readFileSync(path.join(temp, 'stash-index.json'), 'utf8'));
    assert.equal(idx[0].summary.textLen, 8);

    // 既没内容也没队列字段、或内容为空都拒绝。
    const h3 = createHarness(initial());
    h3.sandbox.__body = { key: 'k1' };
    out = await h3.sandbox.__handle();
    assert.equal(out.status, 400);
    assert.equal(out.body.ok, false);
    h3.sandbox.__body = { key: 'k1', content: { text: '   ', items: [] } };
    out = await h3.sandbox.__handle();
    assert.equal(out.status, 400);
    assert.equal(h3.records.k1.content.text, 'old');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
