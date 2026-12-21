'use strict';

// 原生弹窗清零与自绘确认框的回归。注入层一律走 wbsConfirm，
// 自动化下拉复用会话筛选的 base-select 外观。用真实源码切片跑交互。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function regexStartAllowed(prev) {
  return !prev || '([{,;:=!&|?+-*%^~<>'.includes(prev);
}

// 跳过字符串、模板字面量、注释与正则字面量，避免源码检查被文案或注释误伤。
function scanQuotedOrComment(source, index, state) {
  const ch = source[index];
  const next = source[index + 1];
  if (ch === '/' && next === '/') {
    const end = source.indexOf('\n', index + 2);
    return { next: end < 0 ? source.length : end, code: ' ' };
  }
  if (ch === '/' && next === '*') {
    const end = source.indexOf('*/', index + 2);
    if (end < 0) return { next: source.length, code: ' ' };
    return { next: end + 2, code: source.slice(index, end + 2).replace(/[^\n]/g, ' '), last: state.last };
  }
  if (ch === '"' || ch === "'" || ch === '`') {
    let cursor = index + 1;
    while (cursor < source.length) {
      if (source[cursor] === '\\') { cursor += 2; continue; }
      if (source[cursor] === ch) { cursor += 1; break; }
      cursor += 1;
    }
    const chunk = source.slice(index, cursor);
    const newlines = chunk.match(/\n/g);
    return { next: cursor, code: newlines ? '\n'.repeat(newlines.length) : ' ', last: ')' };
  }
  if (ch === '/' && regexStartAllowed(state.last)) {
    let cursor = index + 1;
    let inClass = false;
    while (cursor < source.length) {
      const current = source[cursor];
      if (current === '\\') { cursor += 2; continue; }
      if (current === '\n') break;
      if (current === '[') inClass = true;
      else if (current === ']') inClass = false;
      else if (current === '/' && !inClass) { cursor += 1; break; }
      cursor += 1;
    }
    while (cursor < source.length && /[a-z]/i.test(source[cursor])) cursor += 1;
    return { next: cursor, code: ' ', last: ')' };
  }
  return null;
}

function stripCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const state = { last: '' };
  while (i < source.length) {
    const skipped = scanQuotedOrComment(source, i, state);
    if (skipped) {
      out += skipped.code;
      state.last = skipped.last;
      i = skipped.next;
      continue;
    }
    const ch = source[i];
    out += ch;
    if (!/\s/.test(ch)) state.last = ch;
    i += 1;
  }
  return out;
}

function scanBalanced(source, start) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [pairs[source[start]]];
  assert.ok(stack[0], '配对扫描必须从括号开始');
  let i = start + 1;
  const state = { last: '' };
  while (i < source.length) {
    const skipped = scanQuotedOrComment(source, i, state);
    if (skipped) {
      state.last = skipped.last;
      i = skipped.next;
      continue;
    }
    const ch = source[i];
    if (pairs[ch]) {
      stack.push(pairs[ch]);
      state.last = ch;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (stack[stack.length - 1] !== ch) return -1;
      stack.pop();
      if (!stack.length) return i;
      state.last = ch;
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) state.last = ch;
    i += 1;
  }
  return -1;
}

function wbsConfirmSource() {
  const start = injectSource.indexOf('    function wbsConfirm(opts) {');
  const end = injectSource.indexOf('    var alive = true;', start);
  assert.ok(start > 0 && end > start, '找不到 wbsConfirm 源码切片');
  return injectSource.slice(start, end);
}

function wbsConfirmCallBlocks() {
  const calls = [];
  const callPattern = /\bwbsConfirm\s*\(/g;
  let match;
  while ((match = callPattern.exec(injectSource))) {
    const before = injectSource.slice(Math.max(0, match.index - 20), match.index);
    if (/function\s*$/.test(before)) continue;
    const open = injectSource.indexOf('(', match.index);
    const close = scanBalanced(injectSource, open);
    assert.ok(close > open, 'wbsConfirm 调用必须完整闭合');
    calls.push(injectSource.slice(match.index, close + 1));
  }
  assert.ok(calls.length > 0, '注入层必须存在真实的 wbsConfirm 调用');
  return calls;
}

function wbsI18nDict() {
  const marker = 'var WBS_I18N_EN = ';
  const start = injectSource.indexOf(marker);
  assert.ok(start > 0, '找不到 WBS_I18N_EN 字典');
  const brace = injectSource.indexOf('{', start + marker.length - 1);
  assert.ok(brace > start, 'WBS_I18N_EN 必须是对象字面量');
  const end = scanBalanced(injectSource, brace);
  assert.ok(end > brace, 'WBS_I18N_EN 对象必须闭合');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext('this.__dict = (' + injectSource.slice(brace, end + 1) + ');', sandbox, { filename: 'wbs-i18n-en.extract.js' });
  return sandbox.__dict;
}

function makeSandbox() {
  const listeners = {};
  const addedNodes = [];
  const mounts = [];
  const removedListeners = [];
  const addedListenerOptions = [];
  function mountOn(name) {
    return {
      appendChild: function (node) {
        mounts.push({ target: name, node: node });
        addedNodes.push(node);
      },
    };
  }
  const body = mountOn('body');
  const submittedKeydownCapture = [];
  const sandbox = {
    panel: mountOn('panel'),
    root: mountOn('root'),
    document: {
      body: body,
      activeElement: { isConnected: true, focus: function () {} },
      createElement: function () {
        const el = makeElement();
        const ok = makeElement();
        const cancel = makeElement();
        ok.getAttribute = function (k) { return k === 'data-wbs-confirm' ? 'ok' : null; };
        cancel.getAttribute = function (k) { return k === 'data-wbs-confirm' ? 'cancel' : null; };
        el._map = {
          '[data-wbs-confirm="ok"]': ok,
          '[data-wbs-confirm="cancel"]': cancel,
        };
        return el;
      },
      addEventListener: function (type, fn, capture) {
        submittedKeydownCapture.push(capture);
        (listeners[type] = listeners[type] || []).push(fn);
        addedListenerOptions.push({ type: type, fn: fn, capture: capture });
      },
      removeEventListener: function (type, fn, capture) {
        removedListeners.push({ type: type, fn: fn, capture: capture });
        listeners[type] = (listeners[type] || []).filter(function (f) { return f !== fn; });
      },
    },
    esc: function (v) { return String(v == null ? '' : v); },
    sessTr: function (v) { return v; },
    applyI18n: function () {},
  };
  vm.createContext(sandbox);
  vm.runInContext(wbsConfirmSource(), sandbox, { filename: 'inject-wbsConfirm.js' });
  return {
    sandbox, listeners, addedNodes, mounts, removedListeners, addedListenerOptions,
    keydownCapture: submittedKeydownCapture,
  };
}

function makeElement() {
  const el = {
    tagName: 'DIV',
    isConnected: false,
    attrs: {},
    children: [],
    focused: false,
    removed: false,
    classList: {
      _set: {},
      add: function (n) { this._set[n] = true; },
      remove: function (n) { delete this._set[n]; },
      contains: function (n) { return !!this._set[n]; },
    },
    setAttribute: function (k, v) { this.attrs[k] = String(v); },
    getAttribute: function (k) { return k in this.attrs ? this.attrs[k] : null; },
    appendChild: function (child) { this.children.push(child); },
    focus: function () { this.focused = true; },
    addEventListener: function (type, fn) { this._handlers = this._handlers || {}; (this._handlers[type] = this._handlers[type] || []).push(fn); },
    querySelector: function (sel) { return (this._map || {})[sel] || null; },
    remove: function () { this.removed = true; },
  };
  el.className = '';
  el.innerHTML = '';
  Object.defineProperty(el, 'textContent', {
    get: function () { return el._text || ''; },
    set: function (v) { el._text = String(v); },
  });
  return el;
}

function fire(el, type, event) {
  ((el._handlers || {})[type] || []).forEach(function (fn) { fn(event); });
}

test('注入层无原生 confirm alert prompt', () => {
  const code = stripCommentsAndStrings(injectSource);
  const nativeDialog = /(?:^|[^A-Za-z0-9_$.])(?:(?:window|globalThis|self)\s*\.\s*)?(confirm|alert|prompt)\s*\(/g;
  const hits = [];
  let match;
  while ((match = nativeDialog.exec(code))) {
    hits.push(match[1] + ' @ line ' + (code.slice(0, match.index).match(/\n/g) || []).length + 1);
  }
  assert.deepEqual(hits, [], '不应再调用原生 confirm/alert/prompt（含裸调用与 globalThis 形式）');
});

test('六处确认入口都改成 wbsConfirm', () => {
  const calls = wbsConfirmCallBlocks();
  const titles = [
    '清理空壳会话',
    '重启客户端',
    '切回当前账号',
    '清理失效同步记录',
    '合并重复副本',
  ];
  const titlePattern = (title) => new RegExp(
    "title\\s*:\\s*(?:(?:wbsCleanupTr|sessTr|tr)\\s*\\(\\s*)?(['\"`])" + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\1'
  );
  for (const title of titles) {
    const pattern = titlePattern(title);
    const matched = calls.filter((block) => pattern.test(block));
    assert.ok(matched.length >= 1, '缺少真实 wbsConfirm 调用，标题 ' + title);
  }
  // 重启客户端在会话加载失败与切回账号失败两处入口都要走自绘确认。
  const restartCalls = calls.filter((block) => titlePattern('重启客户端').test(block));
  assert.ok(restartCalls.length >= 2, '重启客户端两处入口都要改成 wbsConfirm');
});

test('wbsConfirm 挂在面板内且焦点默认落在取消', () => {
  const ctx = makeSandbox();
  ctx.sandbox.wbsConfirm({ title: '切回当前账号', lines: ['只改归属'], okText: '切回' });
  assert.equal(ctx.addedNodes.length, 1, '弹窗挂到面板');
  const cls = ctx.addedNodes[0].className;
  assert.match(cls, /wbs-modal-mask/, '用自绘遮罩样式');
  assert.match(cls, /wbs-modal-mask-panel/, '只覆盖面板，不盖住整个窗口');
  assert.match(cls, /wbs-confirm-mask/, '确认框专用层级');
  const cancel = ctx.addedNodes[0]._map['[data-wbs-confirm="cancel"]'];
  assert.ok(cancel && cancel.focused, '焦点在取消');
});

test('确认遮罩压过面板内其他弹窗，四产品共用同一实现', () => {
  const css = injectSource.replace(/\/\*[\s\S]*?\*\//g, '');
  let found = false;
  let pos = 0;
  while ((pos = css.indexOf('.wbs-confirm-mask', pos)) >= 0) {
    const brace = css.indexOf('{', pos);
    const close = brace < 0 ? -1 : css.indexOf('}', brace + 1);
    if (brace < 0 || close < 0) break;
    // 选择器从前一个规则结束/换行处开始，允许类顺序、空白与引号变化。
    const boundary = Math.max(
      css.lastIndexOf('}', pos),
      css.lastIndexOf('{', pos),
      css.lastIndexOf(';', pos),
      css.lastIndexOf('\n', pos)
    );
    const selector = css.slice(boundary + 1, brace);
    const body = css.slice(brace + 1, close);
    const compounds = selector.split(',').map((part) => part.trim());
    const hasCompound = compounds.some((part) =>
      /\.wbs-modal-mask(?![\w-])/.test(part) &&
      /\.wbs-modal-mask-panel(?![\w-])/.test(part) &&
      /\.wbs-confirm-mask(?![\w-])/.test(part)
    );
    if (hasCompound && /z-index\s*:\s*2147483647(?!\d)/.test(body)) {
      found = true;
      break;
    }
    pos = close + 1;
  }
  assert.ok(found, '确认遮罩必须压过面板内其他弹窗（z-index:2147483647），从重复副本弹窗里触发确认时不能被父遮罩盖住');
  const src = wbsConfirmSource();
  assert.doesNotMatch(src, /PROFILE_ID|codebuddy|workbuddy/, '确认框不按产品分叉，国际版同步生效');
});

test('点取消和 Esc 都不提交，只有点确定才执行 onConfirm 一次', () => {
  function setup() {
    const ctx = makeSandbox();
    let confirmed = 0;
    ctx.sandbox.wbsConfirm({
      title: '切回当前账号',
      lines: ['只改归属'],
      okText: '切回',
      onConfirm: function () { confirmed += 1; },
    });
    const mask = ctx.addedNodes[0];
    return { ctx, mask, count: function () { return confirmed; } };
  }
  const a = setup();
  fire(a.mask, 'click', { target: a.mask });
  assert.equal(a.count(), 0, '点遮罩不提交');
  const b = setup();
  const cancel = b.mask._map['[data-wbs-confirm="cancel"]'];
  fire(b.mask, 'click', { target: cancel });
  assert.equal(b.count(), 0, '点取消不提交');
  const c = setup();
  (c.ctx.listeners.keydown || []).forEach(function (fn) {
    fn({ key: 'Escape', stopPropagation: function () {} });
  });
  assert.equal(c.count(), 0, 'Esc 不提交');
  const d = setup();
  const ok = d.mask._map['[data-wbs-confirm="ok"]'];
  fire(d.mask, 'click', { target: ok });
  fire(d.mask, 'click', { target: ok });
  assert.equal(d.count(), 1, '连点确定只提交一次');
});

test('确认框支持列出将清理的条目与截断说明', () => {
  const ctx = makeSandbox();
  ctx.sandbox.wbsConfirm({
    title: '清理空壳会话',
    lines: ['只清理没有标题也没有正文的会话'],
    list: [{ title: '空壳会话 sess-1', sub: '所属账号 甲 · 创建于 2026/01/02 03:04' }],
    listMore: '仅列出前 1 个 共 3 个',
    okText: '清理',
  });
  const html = ctx.addedNodes[0].innerHTML;
  assert.match(html, /class="wbs-confirm-list" role="list"/, '必须渲染清理条目列表');
  assert.match(html, /class="wbs-confirm-list-main" data-wbs-i18n-skip="1">空壳会话 sess-1</, '主行展示条目并跳过二次翻译');
  assert.match(html, /class="wbs-confirm-list-sub" data-wbs-i18n-skip="1">所属账号 甲/, '副行展示账号与时间');
  assert.match(html, /class="wbs-confirm-list-more" data-wbs-i18n-skip="1">仅列出前 1 个 共 3 个</, '截断时给出总数');
  assert.match(injectSource, /\.wbs-confirm-list\{[^}]*max-height/, '清单区域要限高滚动，不能把确认框撑破');
});

test('取消、遮罩、Esc 都回调 onCancel 且只回调一次，确定不回调 onCancel', () => {
  function setup() {
    const ctx = makeSandbox();
    const calls = { onConfirm: 0, onCancel: 0 };
    ctx.sandbox.wbsConfirm({
      title: '切回当前账号',
      lines: ['只改归属'],
      okText: '切回',
      onConfirm: function () { calls.onConfirm += 1; },
      onCancel: function () { calls.onCancel += 1; },
    });
    return { ctx: ctx, mask: ctx.addedNodes[0], calls: calls };
  }
  const byMask = setup();
  fire(byMask.mask, 'click', { target: byMask.mask });
  assert.equal(byMask.calls.onCancel, 1, '点遮罩触发 onCancel');
  assert.equal(byMask.calls.onConfirm, 0);
  assert.equal(byMask.mask.removed, true, '关闭后移除遮罩');
  fire(byMask.mask, 'click', { target: byMask.mask._map['[data-wbs-confirm="ok"]'] });
  assert.equal(byMask.calls.onCancel, 1, '关闭后不能再触发取消回调');
  assert.equal(byMask.calls.onConfirm, 0, '已取消的确认框不能反悔提交');

  const byCancel = setup();
  fire(byCancel.mask, 'click', { target: byCancel.mask._map['[data-wbs-confirm="cancel"]'] });
  assert.equal(byCancel.calls.onCancel, 1, '点取消触发 onCancel');
  assert.equal(byCancel.calls.onConfirm, 0);

  const byEsc = setup();
  let stopped = 0;
  (byEsc.ctx.listeners.keydown || []).forEach(function (fn) {
    fn({ key: 'Escape', stopPropagation: function () { stopped += 1; } });
  });
  assert.equal(stopped, 1, 'Esc 在捕获阶段拦下面板自身关闭');
  assert.equal(byEsc.calls.onCancel, 1, 'Esc 触发 onCancel');
  assert.equal(byEsc.calls.onConfirm, 0);
  assert.equal(byEsc.ctx.listeners.keydown.length, 0, '关闭后移除键盘监听');

  const byOk = setup();
  fire(byOk.mask, 'click', { target: byOk.mask._map['[data-wbs-confirm="ok"]'] });
  assert.equal(byOk.calls.onConfirm, 1, '确定触发 onConfirm');
  assert.equal(byOk.calls.onCancel, 0, '确定不触发 onCancel');
  fire(byOk.mask, 'click', { target: byOk.mask._map['[data-wbs-confirm="cancel"]'] });
  assert.equal(byOk.calls.onCancel, 0, '确定之后再点取消不再回调');
  assert.equal(byOk.calls.onConfirm, 1, '确定只提交一次');
});

test('挂载顺序按 panel root body 兜底，关闭后恢复原焦点', () => {
  const onRoot = makeSandbox();
  onRoot.sandbox.panel = null;
  onRoot.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  assert.equal(onRoot.mounts.length, 1);
  assert.equal(onRoot.mounts[0].target, 'root', '没有面板时挂到 root');

  const onBody = makeSandbox();
  onBody.sandbox.panel = null;
  onBody.sandbox.root = null;
  onBody.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  assert.equal(onBody.mounts.length, 1);
  assert.equal(onBody.mounts[0].target, 'body', '面板与 root 都不可用时退回 body');
  assert.match(onBody.mounts[0].node.className, /wbs-modal-mask-panel/, '退回 body 仍沿用面板确认框样式');

  const ctx = makeSandbox();
  let restored = 0;
  ctx.sandbox.document.activeElement = { isConnected: true, focus: function () { restored += 1; } };
  ctx.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  const mask = ctx.addedNodes[0];
  assert.equal(mask._map['[data-wbs-confirm="cancel"]'].focused, true, '打开时焦点默认落在取消');
  assert.equal(ctx.addedListenerOptions.length, 1, '只注册一个键盘监听');
  assert.equal(ctx.addedListenerOptions[0].type, 'keydown');
  assert.equal(ctx.addedListenerOptions[0].capture, true, '键盘监听走捕获阶段');
  fire(mask, 'click', { target: mask._map['[data-wbs-confirm="cancel"]'] });
  assert.equal(restored, 1, '关闭后焦点回到打开前的元素');
  assert.equal(ctx.removedListeners.length, 1, '关闭时解绑键盘监听');
  assert.equal(ctx.removedListeners[0].fn, ctx.addedListenerOptions[0].fn, '解绑同一个处理函数');
  assert.equal(ctx.removedListeners[0].capture, true, '解绑时捕获标志一致');

  const disconnected = makeSandbox();
  let staleFocused = 0;
  disconnected.sandbox.document.activeElement = { isConnected: false, focus: function () { staleFocused += 1; } };
  disconnected.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  fire(disconnected.addedNodes[0], 'click', { target: disconnected.addedNodes[0] });
  assert.equal(staleFocused, 0, '原焦点已断开时不再抢回焦点');
});

test('自动化保留档位下拉复用会话筛选的 base-select 外观', () => {
  const tag = injectSource.match(/<select\b[^>]*\bid\s*=\s*(?:"wbs-auto-retention-select"|'wbs-auto-retention-select')[^>]*>/);
  assert.ok(tag, '自动化保留档位下拉必须存在');
  const classMatch = tag[0].match(/\bclass\s*=\s*(["'])([^"']*)\1/);
  assert.ok(classMatch, '自动化下拉必须带类名');
  const classes = classMatch[2].split(/\s+/).filter(Boolean);
  assert.ok(classes.includes('wbs-sess-select'), '自动化下拉要直接复用会话筛选的内置下拉类 wbs-sess-select');
  assert.ok(classes.includes('wbs-sess-scope-select'), '自动化下拉要复用会话筛选的 wbs-sess-scope-select 外观');
  // 档位那一行整体复用执行范围那格：不再维护自绘 label/select 类与组合覆盖规则。
  assert.doesNotMatch(injectSource, /class\s*=\s*["']wbs-auto-retention-label["']|class\s*=\s*["'][^"']*wbs-auto-retention-select(?![\w-])/, '不再有自绘类名');
  assert.doesNotMatch(injectSource, /\.wbs-auto-retention-label\s*\{|\.wbs-auto-retention-select[.{:]/, '不再有自绘下拉样式');
  assert.match(injectSource, /@supports\s*\(\s*appearance\s*:\s*base-select\s*\)/, 'base-select 弹层样式还在');
});

test('新增文案都有英文译文', () => {
  const dict = wbsI18nDict();
  const keys = [
    '只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后先进入回收站 7 天后永久删除',
    '只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后无法恢复',
    '取消',
    '切回当前账号',
    '清理空壳会话',
    '重启客户端',
    '重启后恢复调试连接 未保存的编辑内容会丢失',
    '重启',
    '切回',
    '把归属其他账号的会话改到当前账号 不复制会话文件',
    '清理失效同步记录',
    '只移除指向已不存在会话的同步记录 不删除会话文件',
    '清理',
    '没有可清理的失效同步记录',
    '没有可清除的运行日志',
    '没有可清理的临时项目',
    '临时项目 {n}',
    '修改于',
    '仅列出前 {n} 个 共 {m} 个',
    '所属账号',
    '创建于',
    '删除于',
    '同源副本',
    '未知账号',
    '核对中',
    '将清理 {n} 个空壳会话',
    '将永久清理 {n} 个会话 其中同源副本 {m} 个',
    '将移除失效成员 {n} 个 失效会话组 {m} 个 映射 {p} 个 索引 {q} 个',
    '没有成员',
    '已结束',
    '未记录结束时间',
    '合并重复副本',
    '只移除该副本的同步记录 不删除会话文件',
    '保留会话',
    '移除会话',
    '合并',
  ];
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(dict, key), '缺少英文译文: ' + key);
    assert.equal(typeof dict[key], 'string', '英文译文必须是字符串: ' + key);
    assert.ok(dict[key].trim().length > 0, '英文译文不能为空: ' + key);
  }
});
