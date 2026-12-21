'use strict';

// 左侧消息导航：每轮展示用户消息原文（清理宿主命令包装），提取不到文本时显示
// 「第 N 轮」占位且仍可点击；点击后按 scrollToMessage → DOM 消息 id → 最终兜底滚动
// 定位到该轮用户消息并高亮。宿主没有暴露 scrollToMessage 句柄时适配器仍要返回，
// 否则整条导航会消失。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const compat = require(path.join(scriptsDir, 'workbuddy-compat.js'));

function extract(from, to, label) {
  const start = injectSource.indexOf(from);
  assert.ok(start > 0, `${label} 起点不存在`);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(end > start, `${label} 终点不存在`);
  return injectSource.slice(start, end);
}

function promptSandbox() {
  const src = extract(
    '      function messageText(message, limit, preserveMarkdown) {',
    '      function ensureRoot() {',
    'prompt helpers'
  );
  const sandbox = {
    WBS_LANGUAGE: 'zh',
    wbsTranslateString(value) {
      return value === '第 {n} 轮' ? 'Round {n}' : value;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__prompt = { messageText, promptText, roundPlaceholder };', sandbox);
  return sandbox.__prompt;
}

function makeNode(id) {
  const classes = new Set();
  let scrolled = 0;
  let rect = { top: 100, bottom: 140, left: 0, right: 400 };
  return {
    id,
    isConnected: true,
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    scrollIntoView(options) { scrolled += 1; this.lastScroll = options; },
    getBoundingClientRect() { return rect; },
    setRect(next) { rect = next; },
    scrolledCount() { return scrolled; },
  };
}

function navSandbox(options) {
  const opts = options || {};
  const nodes = opts.nodes || {};
  const calls = { handle: [], active: [], timers: [], tooltipShown: 0, tooltipHidden: 0 };
  const sandbox = {
    document: {
      querySelector(selector) {
        const ids = Object.keys(nodes);
        for (let i = 0; i < ids.length; i++) {
          if (String(selector).includes(ids[i])) return nodes[ids[i]];
        }
        return null;
      },
    },
    cssEscapeValue(value) { return String(value); },
    setBuildTimeout(fn, ms) { calls.timers.push({ fn, ms }); return calls.timers.length; },
    setActive(id) { calls.active.push(id); },
    showTooltip() { calls.tooltipShown += 1; },
    hideTooltip() { calls.tooltipHidden += 1; },
    buttons: {},
    surface: { viewportElement: { getBoundingClientRect() { return { top: 0, bottom: 800 }; } } },
    adapter: opts.adapter || null,
  };
  const src = extract(
    '      function domNodeForMessage(messageId) {',
    '      function dragIndexAt(clientY) {',
    'navigation helpers'
  );
  vm.createContext(sandbox);
  vm.runInContext(
    src + '\nthis.__nav = { domNodeForMessage, flashNavTarget, scrollNodeIntoView, navigateToTurn };',
    sandbox
  );
  return { sandbox, calls, api: sandbox.__nav, nodes };
}

test('用户消息文本支持块数组、嵌套 children 与 extra 兜底，忽略非文本块', () => {
  const p = promptSandbox();
  assert.equal(p.messageText({ content: 'hello' }), 'hello');
  assert.equal(p.messageText({ content: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'hidden' }, { type: 'tool-call', text: 'tool' }, { type: 'markdown', text: 'b' }] }, 0, true), 'a\nb');
  assert.equal(p.messageText({ content: [{ type: 'plain', children: [{ type: 'text', text: 'nested' }] }] }, 0, true), 'nested');
  assert.equal(p.messageText({ extra: { prompt: 'from extra' } }), 'from extra');
  assert.equal(p.messageText({ messageType: 'assistant', content: 'answer\n[wbs-reply-done]: done' }), 'answer', '助手完成标记不进预览');
});

test('用户提示词去掉 command 包装标签，空内容留空交给「第 N 轮」占位', () => {
  const p = promptSandbox();
  const cleaned = p.promptText({ content: '<command-name>/clear</command-name>\n请帮我总结进度' }, 0, true);
  assert.doesNotMatch(cleaned, /<\/?command/, '命令包装裸标签必须清掉');
  assert.match(cleaned, /请帮我总结进度/, '可读正文保留');
  assert.equal(p.promptText({ messageType: 'user', content: '   \n  ' }, 0, true), '', '纯空白视为无文本');
  assert.equal(p.promptText({ content: 'abcdef' }, 4), 'abc…', '单行预览按长度截断');
  assert.equal(p.roundPlaceholder(2), 'Round 2', '占位文案走翻译模板');
});

test('消息导航展示与行预览都用 promptText 兜底「第 N 轮」', () => {
  const detail = extract('      function showDetail(turn, row) {', '      function render() {', 'showDetail');
  assert.match(detail, /promptText\(turn\.userMessage, 6000, true\) \|\| roundPlaceholder\(promptIndex\)/);
  const render = extract('      function render() {', '      function updateActive() {', 'render');
  assert.match(render, /var rowText = promptText\(turns\[ti\]\.userMessage, 240\) \|\| roundPlaceholder\(ti \+ 1\);/);
  assert.doesNotMatch(render, /row\.title = rowText;/, '行内已显示摘要，不再挂原生 title');
  assert.match(injectSource, /@keyframes wbs-message-nav-target-flash\{/, '跳转定位后有高亮动画');
  assert.match(injectSource, /\.wbs-message-nav-flash\{animation:/, '目标节点挂高亮类');
});

test('找到 DOM 消息节点并高亮，兼容 data-message-id / data-user-message-id / user-message id', () => {
  const node = makeNode('m1');
  const { api } = navSandbox({ nodes: { m1: node } });
  assert.equal(api.domNodeForMessage('m1'), node);
  assert.equal(api.domNodeForMessage(''), null);
  assert.equal(api.domNodeForMessage('missing'), null);
  api.flashNavTarget(node);
  assert.equal(node.classList.contains('wbs-message-nav-flash'), true);
  assert.equal(api.scrollNodeIntoView(node), true);
  assert.equal(node.scrolledCount(), 1);
  assert.equal(node.lastScroll.block, 'start');
});

test('宿主 scrollToMessage 可用时优先走它，并同步高亮目标节点', () => {
  const node = makeNode('m1');
  const adapter = { navigationHandle: { scrollToMessage(id) { box.calls.handle.push(id); } } };
  const box = navSandbox({ nodes: { m1: node }, adapter });
  const turn = { id: 't1', messageId: 'm1', userMessage: { id: 'u1', requestId: 'r1' } };
  const ok = box.api.navigateToTurn(turn, false);
  assert.equal(ok, true);
  assert.deepEqual(Array.from(box.calls.handle), ['m1'], '先按 messageId 调宿主句柄');
  assert.equal(node.scrolledCount(), 0, '句柄成功时不重复滚 DOM');
  assert.equal(node.classList.contains('wbs-message-nav-flash'), true);
  assert.deepEqual(Array.from(box.calls.active), ['t1']);
  const cleanup = box.calls.timers.find((item) => item.ms === 1400);
  assert.ok(cleanup, '高亮定时移除');
  cleanup.fn();
  assert.equal(node.classList.contains('wbs-message-nav-flash'), false);
});

test('没有 scrollToMessage 句柄或句柄抛错时，回退到 DOM 节点滚动定位', () => {
  const node = makeNode('m1');
  const noHandle = navSandbox({ nodes: { m1: node }, adapter: { navigationHandle: null } });
  const turn = { id: 't1', messageId: 'm1', userMessage: { id: 'u1' } };
  assert.equal(noHandle.api.navigateToTurn(turn, false), true, '无句柄也能靠 DOM 兜底跳转');
  assert.equal(node.scrolledCount(), 1);
  assert.equal(node.lastScroll.block, 'start');

  const throwing = makeNode('m1');
  const broken = navSandbox({
    nodes: { m1: throwing },
    adapter: { navigationHandle: { scrollToMessage() { throw new Error('stale fiber'); } } },
  });
  assert.equal(broken.api.navigateToTurn(turn, false), true, '句柄抛错后仍由 DOM 兜底');
  assert.equal(throwing.scrolledCount(), 1);
});

test('虚拟列表首帧未定位到视口内时，160ms 后补滚一次', () => {
  const node = makeNode('m1');
  const box = navSandbox({ nodes: { m1: node }, adapter: { navigationHandle: null } });
  const turn = { id: 't1', messageId: 'm1', userMessage: { id: 'u1' } };
  box.api.navigateToTurn(turn, false);
  assert.equal(node.scrolledCount(), 1);
  node.setRect({ top: 900, bottom: 940, left: 0, right: 400 });
  const delayed = box.calls.timers.find((item) => item.ms === 160);
  assert.ok(delayed, '注册 160ms 复查');
  delayed.fn();
  assert.equal(node.scrolledCount(), 2, '节点被挤出视口下方时补滚');
});

test('无目标节点且无句柄时返回未导航但仍更新当前轮次', () => {
  const box = navSandbox({ adapter: { navigationHandle: null } });
  const turn = { id: 't9', messageId: 'none', userMessage: { id: 'u9' } };
  assert.equal(box.api.navigateToTurn(turn, false), false);
  assert.deepEqual(Array.from(box.calls.active), ['t9']);
  assert.equal(box.calls.tooltipShown, 0);
  assert.ok(box.calls.tooltipHidden >= 1);
});

test('轮次收集认 extra.messageId 并跳过纯 req-* 发送中消息，同 id 去重不改 messageId', () => {
  const turns = compat.collectMessageNavigationTurnsFromMessages([
    { messageType: 'user', id: 'u1', content: 'hi' },
    { messageType: 'assistant', id: 'a1', content: 'yo' },
    { messageType: 'user', requestId: 'req-1', extra: {} },
    { messageType: 'user', extra: { messageId: 'u2' }, content: [{ type: 'text', text: 'next' }] },
    { messageType: 'assistant', id: 'a2' },
    { messageType: 'user', id: 'u1', content: 'again' },
  ]);
  assert.equal(turns.length, 3);
  assert.deepEqual(Array.from(turns, (t) => t.id), ['u1', 'u2', 'u1-2']);
  assert.deepEqual(Array.from(turns, (t) => t.messageId), ['u1', 'u2', 'u1']);
  assert.equal(turns[0].assistantMessage.id, 'a1');
  assert.equal(turns[1].assistantMessage.id, 'a2');
  assert.equal(turns[2].assistantMessage, null);
  assert.equal(turns[2].userMessage.id, 'u1');
});

test('宿主没有暴露 scrollToMessage 句柄时仍返回导航适配器', () => {
  const conversationEl = { getAttribute(name) { return name === 'data-root-id' ? 'conv-1' : null; } };
  const controller = {
    conversationId: 'conv-1',
    messageStore: { getState() { return { messages: [] }; }, subscribe() { return () => {}; } },
    getSessionViewState() { return {}; },
  };
  const messageList = {
    __reactFiber$test: { memoizedProps: { value: controller }, return: null },
    parentElement: null,
    getAttribute() { return null; },
    closest(selector) { return selector === '.cr-document[data-root-id]' ? conversationEl : null; },
  };
  messageList.parentElement = { __reactFiber$none: { memoizedProps: {}, return: null } };
  const doc = {
    querySelector(selector) {
      if (selector === 'div.cr-message-list') return messageList;
      if (selector === '.cr-document[data-root-id]') return conversationEl;
      return null;
    },
  };
  const adapter = compat.findMessageNavigationAdapter(doc);
  assert.ok(adapter, '拿到 controller 就能返回适配器');
  assert.equal(adapter.controller, controller);
  assert.equal(adapter.messageStore, controller.messageStore);
  assert.equal(adapter.navigationHandle, null, '句柄缺失不挡导航');
});
