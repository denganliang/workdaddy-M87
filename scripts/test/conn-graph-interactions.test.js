'use strict';

// 会话连接图新交互的行为级测试：框选、右键平移、点线选择、批量断开、selbar/i18n、刷新清理。
// 直接运行 inject.js 里连接图整段真实源码，只把 DOM / Canvas / 网络提交换成可观察的替身。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start >= 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

// 翻译器：运行真实 WBS_I18N_EN + wbsTranslateString，模块级只建一次。
function loadTranslator() {
  const start = injectSource.indexOf('  var WBS_I18N_EN = {');
  const end = injectSource.indexOf('  function wbsIsBuiltinAutomation', start);
  assert.ok(start >= 0 && end > start, 'i18n 源码切片失败');
  const context = {
    navigator: { language: 'en' },
    localStorage: { getItem: function () { return null; }, setItem: function () {} },
    console: console,
  };
  vm.createContext(context);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__dict = WBS_I18N_EN;\nthis.__tr = wbsTranslateString;', context, { filename: 'inject-i18n.js' });
  return { dict: context.__dict, tr: context.__tr };
}

const i18n = loadTranslator();
const CJK_RE = /[\u4e00-\u9fff]/;

function edgeId(kind, key, owner, uid) {
  return String(kind || 'session') + '\u0001' + String(key || '') + '\u0001' + String(owner || '') + '\u0001' + String(uid === undefined || uid === null ? '' : uid);
}

function makeEdge(kind, key, owner, uid, y0, y1, color, extra) {
  return Object.assign({
    id: edgeId(kind, key, owner, uid),
    kind: kind, key: key, owner: owner, uid: uid,
    cwd: 'E:\\proj', label: key, color: color || '#336699', y0: y0, y1: y1,
  }, extra || {});
}

function graphModelFixture() {
  const nodes = [
    { kind: 'workspace', key: 'ws1', owner: 'u1', cwd: 'E:\\proj', label: '项目一', uids: ['a'], y: 10, h: 28, group: 'ws1', sessions: 1 },
    { kind: 'session', key: 's1', owner: 'u1', cwd: 'E:\\proj', label: '会话一', uids: ['a', 'b'], y: 40, h: 24, group: 'ws1' },
    { kind: 'session', key: 's2', owner: 'u1', cwd: 'E:\\proj', label: '会话二', uids: ['b'], y: 90, h: 24, group: 'ws1' },
    { kind: 'account', key: 'a', uid: 'a', label: '账号A', y: 16, h: 28, color: '#1e75c7' },
    { kind: 'account', key: 'b', uid: 'b', label: '账号B', y: 52, h: 28, color: '#068673' },
  ];
  const nodeByKey = Object.create(null);
  nodes.forEach(function (node) { nodeByKey[node.kind + ':' + node.key] = node; });
  const edges = [
    makeEdge('session', 's1', 'u1', 'a', 52, 30, '#1e75c7'),
    makeEdge('session', 's1', 'u1', 'b', 52, 66, '#068673'),
    makeEdge('session', 's2', 'u1', 'b', 102, 66, '#7b2ff7'),
    makeEdge('session', 's2', 'u1', 'hidden', 102, 66, '#999999', { hidden: true }),
  ];
  return {
    nodes: nodes, edges: edges, nodeByKey: nodeByKey,
    nodeW: 200, accX: 600, width: 900, height: 600,
    accY: { a: 16, b: 52 }, allY: 88, showAll: true,
    accColor: { a: '#1e75c7', b: '#068673', all: '#4f5fa3' },
    edgeHits: [], edgeTotal: 3,
    order: ['workspace:ws1', 'session:s1', 'session:s2', 'account:a', 'account:b'],
    targetOrder: ['workspace:ws1', 'session:s1', 'session:s2'],
    accOrder: ['account:a', 'account:b'],
    groups: [], accounts: [{ uid: 'a' }, { uid: 'b' }],
    layer: {
      nodeRelated: function () { return true; },
      nodeVisible: function () { return true; },
      accountVisible: function () { return true; },
      allVisible: function () { return true; },
    },
  };
}

function makeClassList(initial) {
  const set = new Set(initial || []);
  return {
    add: function (name) { set.add(name); },
    remove: function (name) { set.delete(name); },
    contains: function (name) { return set.has(name); },
    toggle: function (name, force) {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) { set.add(name); return true; }
      set.delete(name); return false;
    },
    values: function () { return Array.from(set); },
  };
}

function makeElement(extra) {
  const attrs = Object.create(null);
  const listeners = Object.create(null);
  const el = {
    hidden: false,
    disabled: false,
    style: {},
    innerHTML: '',
    textContent: '',
    value: '',
    id: '',
    title: '',
    className: '',
    offsetWidth: 220,
    offsetHeight: 40,
    isConnected: true,
    classList: makeClassList(),
    addEventListener: function (type, fn, opts) {
      (listeners[type] = listeners[type] || []).push({ fn: fn, capture: opts === true || !!(opts && opts.capture) });
    },
    removeEventListener: function () {},
    setAttribute: function (k, v) { attrs[k] = String(v); },
    getAttribute: function (k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute: function (k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    removeAttribute: function (k) { delete attrs[k]; },
    closest: function () { return null; },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    getBoundingClientRect: function () { return { left: 0, top: 0, width: 900, height: 600, right: 900, bottom: 600 }; },
    focus: function () {},
    appendChild: function () {},
    remove: function () {},
    contains: function () { return false; },
    __attrs: attrs,
    __listeners: listeners,
  };
  if (extra) {
    Object.keys(extra).forEach(function (key) { el[key] = extra[key]; });
  }
  return el;
}

function dispatchElement(el, type, event) {
  const list = (el.__listeners[type] || []).slice();
  const ordered = list.filter(function (item) { return item.capture; }).concat(list.filter(function (item) { return !item.capture; }));
  let immediate = false;
  let called = 0;
  event.stopPropagation = function () { event.__stopped = true; };
  event.stopImmediatePropagation = function () { immediate = true; event.__stopped = true; };
  for (let i = 0; i < ordered.length; i++) {
    if (immediate) break;
    ordered[i].fn(event);
    called += 1;
  }
  return called;
}

function pointerEvent(extra) {
  const ev = Object.assign({
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    button: 0,
    cancelable: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    target: makeElement(),
    preventDefault: function () { this.__prevented = (this.__prevented || 0) + 1; },
  }, extra || {});
  return ev;
}

function createGraphSandbox(opts) {
  opts = opts || {};
  const state = { readOnly: !!opts.readOnly, lang: opts.lang || 'zh' };
  const storage = Object.create(null);
  const winListeners = Object.create(null);
  let timerSeq = 1;
  const timers = new Map();
  const intervals = new Map();
  let rafSeq = 1;
  const rafs = new Map();
  const calls = {
    renderConnGraph: 0,
    renderSessions: 0,
    loadSyncSettings: 0,
    api: [],
    loadSessions: 0,
    refreshSessionsSilently: 0,
    toast: [],
    submit: [],
    paintConnEdges: 0,
    refreshVisual: 0,
    buildModel: 0,
    deleteSelected: 0,
    resetConnView: 0,
  };

  function fakeSetTimeout(fn, ms) {
    const id = timerSeq++;
    timers.set(id, { fn: fn, ms: ms });
    return id;
  }
  function fakeClearTimeout(id) { timers.delete(id); }
  function fakeSetInterval(fn, ms) {
    const id = timerSeq++;
    intervals.set(id, { fn: fn, ms: ms });
    return id;
  }
  function fakeClearInterval(id) { intervals.delete(id); }
  function fakeRAF(fn) {
    const id = rafSeq++;
    rafs.set(id, fn);
    return id;
  }
  function fakeCancelRAF(id) { rafs.delete(id); }

  const marqueeEl = makeElement({ hidden: true });
  const confirmEl = makeElement({ hidden: true });
  const selBarEl = makeElement({ hidden: true });
  const tipEl = makeElement({ hidden: true });
  const zoomEl = makeElement({ textContent: '100%' });
  const roEl = makeElement({ hidden: true });
  const hintHead = makeElement();
  const hintSep = makeElement();
  const hintTail = makeElement();
  const footEl = makeElement();
  const svgEl = makeElement();
  const worldEl = makeElement();
  const strokes = [];
  const ctx = {
    lineCap: '',
    lineJoin: '',
    lineWidth: 1,
    strokeStyle: '',
    globalAlpha: 1,
    __strokes: strokes,
    setTransform: function () {},
    clearRect: function () {},
    save: function () {},
    restore: function () {},
    beginPath: function () {},
    moveTo: function () {},
    bezierCurveTo: function () {},
    setLineDash: function () {},
    isPointInStroke: function () { return false; },
    stroke: function () {
      strokes.push({ style: ctx.strokeStyle, width: ctx.lineWidth, alpha: ctx.globalAlpha });
    },
  };
  const edgesEl = makeElement({
    width: 0, height: 0, clientWidth: 900, clientHeight: 600,
    getContext: function () { return ctx; },
  });
  const nodeEls = opts.nodeEls || [];
  const canvas = makeElement({
    isConnected: true,
    clientWidth: 900,
    clientHeight: 600,
    querySelector: function (sel) {
      if (sel === '.wbs-conn-edges') return edgesEl;
      if (sel === '.wbs-conn-svg') return svgEl;
      if (sel === '.wbs-conn-world') return worldEl;
      if (sel === '#wbs-conn-marquee') return marqueeEl;
      if (sel === '#wbs-conn-confirm') return confirmEl;
      if (sel === '#wbs-conn-selbar') return selBarEl;
      return null;
    },
    querySelectorAll: function (sel) {
      if (sel === '.wbs-conn-node') return nodeEls;
      return [];
    },
  });

  const ensureEls = {
    '#wbs-conn-x': makeElement(),
    '#wbs-conn-canvas': canvas,
    '#wbs-conn-fit': makeElement(),
    '#wbs-conn-search': makeElement({ value: '' }),
    '#wbs-conn-search-clear': makeElement(),
    '#wbs-conn-layers-list': makeElement(),
    '#wbs-conn-layers-accounts': makeElement(),
    '#wbs-conn-foot': footEl,
    '#wbs-conn-selbar': selBarEl,
    '#wbs-conn-confirm': confirmEl,
    '#wbs-conn-ro': roEl,
    '#wbs-conn-hint-text': hintHead,
    '#wbs-conn-hint-sep': hintSep,
    '#wbs-conn-hint-text2': hintTail,
    '#wbs-conn-zoom': zoomEl,
    '#wbs-conn-tip': tipEl,
    '#wbs-conn-marquee': marqueeEl,
  };

  const store = Object.create(null);
  const byId = {
    'wbs-conn-canvas': canvas,
    'wbs-conn-edges': edgesEl,
    'wbs-conn-tip': tipEl,
    'wbs-conn-zoom': zoomEl,
  };
  const doc = {
    hidden: false,
    documentElement: makeElement(),
    body: makeElement({
      appendChild: function (node) {
        if (node) {
          if (node.id) store[node.id] = node;
          node.parentNode = doc.body;
        }
        return node;
      },
      getAttribute: function () { return null; },
    }),
    getElementById: function (id) {
      if (store[id]) return store[id];
      if (byId[id]) return byId[id];
      return null;
    },
    createElement: function (tag) {
      const el = makeElement();
      el.tagName = String(tag || 'div').toUpperCase();
      el.querySelector = function (sel) { return ensureEls[sel] || null; };
      el.appendChild = function (child) {
        if (child) {
          if (child.id) store[child.id] = child;
          child.parentNode = el;
        }
        return child;
      };
      el.insertBefore = el.appendChild;
      return el;
    },
    createElementNS: function (ns, tag) { return doc.createElement(tag); },
    querySelector: function () { return null; },
  };
  const win = {
    addEventListener: function (type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener: function () {},
    devicePixelRatio: 1,
    matchMedia: function () { return { matches: false, addEventListener: function () {}, removeEventListener: function () {} }; },
    localStorage: {
      getItem: function (key) { return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null; },
      setItem: function (key, value) { storage[key] = String(value); },
      removeItem: function (key) { delete storage[key]; },
    },
  };

  const sandbox = {
    console: console,
    window: win,
    document: doc,
    navigator: { language: 'zh' },
    localStorage: win.localStorage,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    requestAnimationFrame: fakeRAF,
    cancelAnimationFrame: fakeCancelRAF,
    setBuildTimeout: fakeSetTimeout,
    setBuildInterval: fakeSetInterval,
    PROFILE_ID: 'test-profile',
    esc: function (value) { return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); },
    escAttr: function (value) { return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); },
    sessTr: function (value) { return i18n.tr(value, state.lang); },
    toast: function (message, isErr) { calls.toast.push({ message: message, isErr: !!isErr }); },
    root: {},
    sessionsState: {
      list: opts.list || [],
      syncSettings: opts.syncSettings || {},
      syncSettingsAt: 99,
      uid: 'u1',
    },
    renderSessions: function () { calls.renderSessions += 1; },
    loadSyncSettings: function (force) {
      calls.loadSyncSettings += 1;
      calls.lastLoadSyncForce = force;
      return Promise.resolve({ ok: true });
    },
    api: function (url) {
      calls.api.push(String(url || ''));
      return Promise.resolve({ ok: true });
    },
    renderSyncSettings: function () {},
    loadSessions: function () { calls.loadSessions += 1; return Promise.resolve({ ok: true }); },
    refreshSessionsSilently: function () { calls.refreshSessionsSilently += 1; },
    renderConnGraph: function () { calls.renderConnGraph += 1; },
    submitSessConnection: function (ctxObj, enabled, uids, reqOpts) {
      calls.submit.push({
        ctx: Object.assign({}, ctxObj),
        enabled: enabled,
        uids: Array.isArray(uids) ? Array.from(uids) : uids,
        quiet: !!(reqOpts && reqOpts.quiet),
        reqOpts: reqOpts || null,
      });
      return Promise.resolve(true);
    },
    syncSettingsAccounts: function () { return opts.accounts || [{ uid: 'a' }, { uid: 'b' }]; },
    syncSettingsFingerprint: function () { return opts.fingerprint || 'fp'; },
    syncDefaultTargetUids: function () { return opts.defaultUids === undefined ? ['a', 'b'] : opts.defaultUids; },
    resolveAccountLabel: function (account, fallback) { return fallback || String(account && account.uid || ''); },
    canonicalWorkspaceUI: function (cwd) { return String(cwd || ''); },
    shortWs: function (cwd) { return String(cwd || ''); },
    isTaskSessionRecordUI: function () { return false; },
    isSharedPoolEnabledUI: function () { return !!state.readOnly; },
    Path2D: function () { this.moveTo = function () {}; this.bezierCurveTo = function () {}; },
    MutationObserver: undefined,
    ResizeObserver: undefined,
  };

  vm.createContext(sandbox);
  vm.runInContext(sliceBetween('/* ---------- 连接图：一个大窗口', '    function wireSessPop() {', '连接图'), sandbox, { filename: 'inject-conn-graph.js' });

  const real = {
    renderConnGraph: sandbox.renderConnGraph,
    paintConnEdges: sandbox.paintConnEdges,
    connRefreshSelectionVisual: sandbox.connRefreshSelectionVisual,
    connBuildModel: sandbox.connBuildModel,
    connGraphDisconnectSelected: sandbox.connGraphDisconnectSelected,
    connGraphClick: sandbox.connGraphClick,
    connRenderSelBar: sandbox.connRenderSelBar,
    connPruneSelections: sandbox.connPruneSelections,
    connGraphHitEdge: sandbox.connGraphHitEdge,
    resetConnView: sandbox.resetConnView,
  };
  sandbox.__real = real;

  sandbox.connGraphReadOnly = function () { return !!state.readOnly; };
  sandbox.connGraphUidLabel = function (uid) {
    if (uid === 'all') return i18n.tr('全部账号', state.lang);
    return '账号' + uid;
  };
  sandbox.renderConnGraph = function () { calls.renderConnGraph += 1; };
  sandbox.paintConnEdges = function () { calls.paintConnEdges += 1; };
  sandbox.connRefreshSelectionVisual = function () {
    calls.refreshVisual += 1;
    return real.connRefreshSelectionVisual.apply(this, arguments);
  };
  sandbox.connBuildModel = function () {
    calls.buildModel += 1;
    return real.connBuildModel.apply(this, arguments);
  };
  sandbox.connDeleteSelected = function () { calls.deleteSelected += 1; };
  sandbox.connGraphHitEdge = function () { return null; };

  sandbox.__state = state;
  sandbox.__calls = calls;
  sandbox.__storage = storage;
  sandbox.__timers = timers;
  sandbox.__intervals = intervals;
  sandbox.__rafs = rafs;
  sandbox.__winEmit = function (type, ev) {
    (winListeners[type] || []).slice().forEach(function (fn) { fn(ev); });
  };
  sandbox.__canvasEmit = function (type, ev) { return dispatchElement(canvas, type, ev); };
  sandbox.__dom = {
    canvas: canvas, edgesEl: edgesEl, ctx: ctx, strokes: strokes,
    marqueeEl: marqueeEl, confirmEl: confirmEl, selBarEl: selBarEl,
    tipEl: tipEl, zoomEl: zoomEl, roEl: roEl,
    hintHead: hintHead, hintSep: hintSep, hintTail: hintTail,
    footEl: footEl, svgEl: svgEl, worldEl: worldEl, ensureEls: ensureEls,
  };
  sandbox.__runTimer = function (id) {
    const item = timers.get(id);
    if (!item) return;
    timers.delete(id);
    item.fn();
  };
  sandbox.__flushTimers = function () {
    Array.from(timers.keys()).forEach(function (id) {
      const item = timers.get(id);
      if (!item) return;
      timers.delete(id);
      item.fn();
    });
  };
  return sandbox;
}

async function settle(rounds) {
  const count = rounds === undefined ? 12 : rounds;
  for (let i = 0; i < count; i++) await Promise.resolve();
  await new Promise(function (resolve) { setImmediate(resolve); });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
  return { promise: promise, resolve: resolve, reject: reject };
}

function nodeTarget(kind, attrs) {
  const map = Object.assign({ 'data-conn-kind': kind }, attrs || {});
  const el = {
    getAttribute: function (name) { return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null; },
    closest: function (selector) {
      if (selector === '[data-conn-kind]') return el;
      return null;
    },
  };
  return el;
}

function clickEvent(extra) {
  return Object.assign({
    target: makeElement(),
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
  }, extra || {});
}

function startLeftDrag(sandbox, options) {
  const opts = options || {};
  const down = pointerEvent(Object.assign({
    button: 0, pointerId: opts.pointerId || 1,
    clientX: opts.fromX === undefined ? 30 : opts.fromX,
    clientY: opts.fromY === undefined ? 45 : opts.fromY,
  }, opts.down || {}));
  sandbox.__canvasEmit('pointerdown', down);
  const move = pointerEvent(Object.assign({
    button: 0, pointerId: down.pointerId,
    clientX: opts.toX === undefined ? 70 : opts.toX,
    clientY: opts.toY === undefined ? 50 : opts.toY,
  }, opts.move || {}));
  sandbox.__winEmit('pointermove', move);
  return { down: down, move: move };
}

function endLeftDrag(sandbox, pointerId, x, y) {
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: pointerId || 1, clientX: x, clientY: y }));
}

function runMarqueeUpdate(sandbox, marquee, event) {
  sandbox.connMarquee = marquee;
  event.preventDefault = function () {};
  sandbox.connMarqueeUpdate(event);
}

function snapshotOf(sandbox) {
  return sandbox.connGraphSelectionSnapshot();
}

function ensureMask(sandbox) {
  return sandbox.ensureConnGraph();
}

function maskKeydown(sandbox, key, target, extra) {
  const mask = sandbox.document.getElementById('wbs-conn-graph');
  assert.ok(mask && mask.__listeners && mask.__listeners.keydown && mask.__listeners.keydown.length, 'mask keydown 未挂载');
  const ev = Object.assign({
    key: key,
    target: target || { tagName: 'DIV' },
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    preventDefault: function () { this.__prevented = true; },
    stopPropagation: function () { this.__stopped = true; },
  }, extra || {});
  mask.__listeners.keydown[0].fn(ev);
  return ev;
}

// ===== 1. 手势基础 =====

test('左键拖动超过 4px 进入框选：左键不平移、预览实时且不重建整图，拖动后 click 被吞掉', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  sandbox.connView = { x: 10, y: 20, k: 1 };
  sandbox.connGraphOpen = function () { return true; };
  sandbox.wireConnGraphViewport(sandbox.__dom.canvas);
  let bubbleClicks = 0;
  sandbox.__dom.canvas.addEventListener('click', function () { bubbleClicks += 1; });

  const down = pointerEvent({ button: 0, pointerId: 1, clientX: 40, clientY: 70 });
  sandbox.__canvasEmit('pointerdown', down);
  assert.ok(sandbox.connPress, '左键按下进入待定手势');
  assert.equal(sandbox.connPan, null, '左键不创建平移手势');

  // 未超过 4px：还停在待定状态，不开始框选、不改变视图
  sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 1, clientX: 42, clientY: 71 }));
  assert.ok(sandbox.connPress, '微移仍是待定手势');
  assert.equal(sandbox.connMarquee, null, '未超过阈值不开始框选');
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y, k: sandbox.connView.k }, { x: 10, y: 20, k: 1 });

  // 超过 4px：进入框选，不改变视图、不进入平移
  sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 1, clientX: 190, clientY: 90 }));
  assert.ok(sandbox.connMarquee, '超过阈值进入框选');
  assert.equal(sandbox.connPress, null, '待定手势让位给框选');
  assert.equal(sandbox.connPan, null, '左键拖动永远不会变成平移');
  assert.equal(sandbox.__dom.canvas.classList.contains('is-marquee'), true);
  assert.equal(sandbox.__dom.canvas.classList.contains('is-panning'), false);
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y, k: sandbox.connView.k }, { x: 10, y: 20, k: 1 }, '左键拖动不移动视图');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1'], '框选预览实时更新选中节点');
  assert.equal(sandbox.connEdgeSel.length, 0, '该框只盖住节点不盖住曲线');
  assert.equal(sandbox.__calls.renderConnGraph, 0, '预览期间不重建整图 DOM');
  assert.ok(sandbox.__calls.refreshVisual >= 1, '预览只走局部选中视觉刷新');
  assert.equal(sandbox.__calls.paintConnEdges >= 1, true);
  assert.equal(sandbox.__dom.marqueeEl.hidden, false, '框选覆盖层实时显示');

  // 松手提交：重建一次图，并吞掉浏览器补发的 click
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: 1, clientX: 190, clientY: 90 }));
  assert.equal(sandbox.connMarquee, null);
  assert.equal(sandbox.__dom.marqueeEl.hidden, true);
  assert.equal(sandbox.__dom.canvas.classList.contains('is-marquee'), false);
  assert.equal(sandbox.__calls.renderConnGraph, 1, '提交时按打开状态重建一次');

  const swallowed = pointerEvent({ target: sandbox.__dom.canvas });
  const called = sandbox.__canvasEmit('click', swallowed);
  assert.equal(swallowed.__stopped, true, '拖动后的 click 在捕获阶段被拦截');
  assert.equal(bubbleClicks, 0, '后续冒泡监听收不到被吞掉的 click');
  assert.equal(called >= 1, true);

  // 下一次真正点击不能被误吞
  const normal = pointerEvent({ target: sandbox.__dom.canvas });
  sandbox.__canvasEmit('click', normal);
  assert.equal(normal.__stopped, undefined, '普通点击不被拦截');
  assert.equal(bubbleClicks, 1, '普通点击正常到达业务监听');
});

test('右键拖动超过 4px 平移；未超阈值与未移动松开无动作；拖动后 click 被吞', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  sandbox.connView = { x: 10, y: 20, k: 1 };
  sandbox.connGraphOpen = function () { return true; };
  sandbox.wireConnGraphViewport(sandbox.__dom.canvas);
  let bubbleClicks = 0;
  sandbox.__dom.canvas.addEventListener('click', function () { bubbleClicks += 1; });

  // 右键未移动就松开：无动作、不吞 click
  sandbox.__canvasEmit('pointerdown', pointerEvent({ button: 2, pointerId: 3, clientX: 100, clientY: 100 }));
  assert.ok(sandbox.connPan, '右键按下创建平移手势');
  assert.equal(sandbox.connPress, null, '右键不创建左键待定手势');
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: 3, clientX: 100, clientY: 100 }));
  assert.equal(sandbox.connPan, null);
  assert.equal(sandbox.connPanMoved, false);
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y }, { x: 10, y: 20 });
  const noMoveClick = pointerEvent({ target: sandbox.__dom.canvas });
  sandbox.__canvasEmit('click', noMoveClick);
  assert.equal(noMoveClick.__stopped, undefined, '右键轻点不吞正常 click');
  assert.equal(bubbleClicks, 1);

  // 右键微移不超过 4px：不进入平移
  sandbox.__canvasEmit('pointerdown', pointerEvent({ button: 2, pointerId: 4, clientX: 100, clientY: 100 }));
  sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 4, clientX: 103, clientY: 102 }));
  assert.equal(sandbox.connPan.moved, false, '位移 3x2 未超过 4px');
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y }, { x: 10, y: 20 });
  assert.equal(sandbox.__dom.canvas.classList.contains('is-panning'), false);
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: 4, clientX: 103, clientY: 102 }));
  assert.equal(sandbox.connPan, null);

  // 右键移动超过 4px：开始平移，拖后 click 被吞
  sandbox.__canvasEmit('pointerdown', pointerEvent({ button: 2, pointerId: 5, clientX: 100, clientY: 100 }));
  sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 5, clientX: 106, clientY: 97 }));
  assert.equal(sandbox.connPan.moved, true, '位移超过 4px 进入平移');
  assert.equal(sandbox.__dom.canvas.classList.contains('is-panning'), true);
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y }, { x: 16, y: 17 }, '视图跟着指针偏移');
  assert.equal(sandbox.connPress, null, '平移不产生左键待定手势');
  sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 5, clientX: 120, clientY: 110 }));
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y }, { x: 30, y: 30 });
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: 5, clientX: 120, clientY: 110 }));
  assert.equal(sandbox.connPan, null);
  assert.equal(sandbox.__dom.canvas.classList.contains('is-panning'), false);
  const panClick = pointerEvent({ target: sandbox.__dom.canvas });
  sandbox.__canvasEmit('click', panClick);
  assert.equal(panClick.__stopped, true, '平移拖动后的 click 被吞');
  assert.equal(bubbleClicks, 1);
});

test('框选手势与右键平移互斥，批量忙时禁止新左键手势', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  sandbox.wireConnGraphViewport(sandbox.__dom.canvas);

  startLeftDrag(sandbox);
  assert.ok(sandbox.connMarquee);
  sandbox.__canvasEmit('pointerdown', pointerEvent({ button: 2, pointerId: 9, clientX: 10, clientY: 10 }));
  assert.equal(sandbox.connPan, null, '框选进行中忽略右键');
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: 1, clientX: 70, clientY: 50 }));
  assert.equal(sandbox.connMarquee, null);

  sandbox.connEdgeBusy = true;
  sandbox.__canvasEmit('pointerdown', pointerEvent({ button: 0, pointerId: 10, clientX: 30, clientY: 45 }));
  assert.equal(sandbox.connPress, null, '批量任务期间不允许开始新的左键选择手势');
});

// ===== 2. 框选几何 =====

test('框选几何：节点正面积相交命中，账号节点不参与框选', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();

  const hit = sandbox.connMarqueeHitGraph(20, 42, 100, 60);
  assert.deepEqual(Array.from(hit.nodes), ['session:s1'], '与节点有正面积交叠即命中');
  assert.deepEqual(Array.from(hit.edges), [], 'x 未越过节点右边界，不命中曲线');

  const touch = sandbox.connMarqueeHitGraph(16, 10, 216, 42);
  assert.equal(touch.nodes.indexOf('session:s1') >= 0, true, '含边界的区域正常命中');
  const tangent = sandbox.connMarqueeHitGraph(216, 42, 240, 60);
  assert.equal(tangent.nodes.indexOf('session:s1') >= 0, false, '仅贴边零面积交集不命中节点');

  const acc = sandbox.connMarqueeHitGraph(600, 10, 780, 60);
  assert.deepEqual(Array.from(acc.nodes), [], '账号节点不参与框选');
  assert.deepEqual(Array.from(acc.edges), [], '账号列内不误命中曲线');

  const workspace = sandbox.connMarqueeHitGraph(20, 12, 80, 30);
  assert.deepEqual(Array.from(workspace.nodes), ['workspace:ws1'], '工作区节点可框选');
});

test('框选几何：按 Bezier 实际绘制曲线命中，仅在外接矩形内不命中，隐藏线条跳过', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();

  // 边 s2-b：x0=216, x1=600, y0=102, y1=66；t=0.5 时曲线点在 (435.75, 84)。
  const onCurve = sandbox.connMarqueeHitGraph(429, 78, 443, 90);
  const ids = Array.from(onCurve.edges);
  assert.deepEqual(ids, [edgeId('session', 's2', 'u1', 'b')], '曲线中点处命中真实 Bezier 线');
  assert.equal(ids.indexOf(edgeId('session', 's2', 'u1', 'hidden')), -1, '隐藏线条不命中');

  // 外接矩形 [216,600]x[66,102] 内，但曲线在左端贴着 y=102，不在左下角。
  const outsideCurve = sandbox.connMarqueeHitGraph(224, 66, 236, 74);
  assert.deepEqual(Array.from(outsideCurve.edges), [], '只在外接矩形内、离真实曲线很远时不命中');

  // 另取曲线 t≈0.25 附近的小框（约 x=346, y=96）应命中
  const rightPart = sandbox.connMarqueeHitGraph(340, 92, 352, 100);
  assert.ok(Array.from(rightPart.edges).indexOf(edgeId('session', 's2', 'u1', 'b')) >= 0, '曲线经过的小框命中');
});

test('框选几何：缩放/平移后坐标换算正确，反向拖动命中与覆盖层一致', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  // 视图缩放 2 倍并平移：图形 (20,42)-(180,60) 对应画布 (60,114)-(380,150)
  sandbox.connView = { x: 20, y: 30, k: 2 };
  const snapshot = snapshotOf(sandbox);
  const marquee = {
    id: 11, rect: { left: 0, top: 0, width: 900, height: 600 },
    startX: 380, startY: 150, lastSx: 380, lastSy: 150,
    additive: false, baseFocus: [], baseEdges: [], snapshot: snapshot, lastSig: '',
  };
  runMarqueeUpdate(sandbox, marquee, { clientX: 60, clientY: 114 });
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1'], '反向拖动仍按视图变换正确命中');
  assert.deepEqual({ left: sandbox.__dom.marqueeEl.style.left, top: sandbox.__dom.marqueeEl.style.top, width: sandbox.__dom.marqueeEl.style.width, height: sandbox.__dom.marqueeEl.style.height },
    { left: '60px', top: '114px', width: '320px', height: '36px' }, '反向拖动覆盖层按包围盒归一化');

  // 同样的屏幕矩形在 1 倍视图下不该命中 s1（证明真的做了缩放/平移换算）
  sandbox.connView = { x: 0, y: 0, k: 1 };
  sandbox.connFocusSet([]);
  const marquee2 = Object.assign({}, marquee, { lastSig: '' });
  runMarqueeUpdate(sandbox, marquee2, { clientX: 60, clientY: 114 });
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '未变换坐标时相同屏幕框不会命中 s1');
});

test('框选几何：隐藏节点不进入模型也不命中', () => {
  const sandbox = createGraphSandbox({
    list: [
      { id: 's1', title: '会话一', cwd: 'E:\\proj', user_id: 'u1' },
      { id: 's2', title: '会话二', cwd: 'E:\\proj', user_id: 'u1' },
    ],
    accounts: [{ uid: 'a' }, { uid: 'b' }],
  });
  sandbox.readConnLayerState().hidden = { 'session:s1': true };
  const model = sandbox.__real.connBuildModel.call(sandbox);
  sandbox.connModel = model;
  assert.equal(model.nodes.some(function (n) { return n.kind === 'session' && n.key === 's1'; }), false, '隐藏会话不进入模型节点');
  const s2 = model.nodes.find(function (n) { return n.kind === 'session' && n.key === 's2'; });
  assert.ok(s2, 's2 仍在模型里');
  const hit = sandbox.connMarqueeHitGraph(0, s2.y - 1, 900, s2.y + s2.h + 1);
  assert.equal(Array.from(hit.nodes).indexOf('session:s1'), -1, '隐藏节点不会被框选');
  assert.ok(Array.from(hit.nodes).indexOf('session:s2') >= 0, '可见会话正常命中');
});

// ===== 3. 框选提交语义与恢复 =====

test('框选提交：普通替换清账号与待确认，普通空框清空，追加空框保留；预览只改选中视觉', () => {
  const nodeEls = [
    Object.assign(makeElement(), { getAttribute: function (k) { return k === 'data-conn-kind' ? 'session' : (k === 'data-conn-key' ? 's1' : null); } }),
    Object.assign(makeElement(), { getAttribute: function (k) { return k === 'data-conn-kind' ? 'session' : (k === 'data-conn-key' ? 's2' : null); } }),
    Object.assign(makeElement(), { getAttribute: function (k) { return k === 'data-conn-kind' ? 'account' : (k === 'data-conn-key' ? 'a' : null); } }),
  ];
  const sandbox = createGraphSandbox({ nodeEls: nodeEls });
  sandbox.connModel = graphModelFixture();
  sandbox.connGraphOpen = function () { return true; };
  sandbox.wireConnGraphViewport(sandbox.__dom.canvas);

  sandbox.connFocusSet(['session:s2', 'account:a']);
  sandbox.connEdgeSel.push(edgeId('session', 's2', 'u1', 'hidden'));
  sandbox.connGraphPicked = { mode: 'session', key: 's2' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  sandbox.connGraphSelAnchor = 1;
  sandbox.connGraphAccAnchor = 0;
  sandbox.connConfirmBox = { w: 200, h: 40 };

  // 普通替换框选：框住 s1，超过阈值
  startLeftDrag(sandbox, { fromX: 30, fromY: 45, toX: 180, toY: 60 });
  assert.ok(sandbox.connMarquee);
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1'], '普通框选替换原节点选择');
  assert.equal(sandbox.connEdgeSel.length, 0);
  assert.equal(sandbox.connGraphPicked, null, '框选清掉 picked');
  assert.equal(sandbox.connGraphPending, null, '框选清掉 pending');
  assert.deepEqual(sandbox.__calls.renderConnGraph, 0, '预览不重建整图');
  assert.equal(sandbox.__dom.marqueeEl.hidden, false);
  assert.equal(nodeEls[0].classList.contains('is-picked'), true, '预览直接切已有节点高亮类');
  assert.equal(nodeEls[1].classList.contains('is-picked'), false);
  assert.equal(nodeEls[2].classList.contains('is-picked'), false);
  endLeftDrag(sandbox, 1, 180, 60);
  assert.equal(sandbox.__calls.renderConnGraph, 1, '提交后重建一次');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1']);
  assert.equal(sandbox.connGraphSelAnchor, -1);
  assert.equal(sandbox.connGraphAccAnchor, -1);

  // 普通空框：清空节点与线条
  sandbox.connFocusSet(['session:s1']);
  sandbox.connEdgeSel.push(edgeId('session', 's1', 'u1', 'a'));
  startLeftDrag(sandbox, { fromX: 20, fromY: 250, toX: 40, toY: 260 });
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '普通空框清空节点选择');
  assert.equal(sandbox.connEdgeSel.length, 0, '普通空框清空线条选择');
  endLeftDrag(sandbox, 1, 40, 260);

  // 追加空框：保留原有目标节点与线条，但仍清账号与 pending
  sandbox.connFocusSet(['workspace:ws1', 'session:s1', 'account:a']);
  const keepEdge = edgeId('session', 's1', 'u1', 'a');
  sandbox.connEdgeSel.push(keepEdge);
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  startLeftDrag(sandbox, { fromX: 20, fromY: 250, toX: 40, toY: 260, down: { ctrlKey: true }, move: { ctrlKey: true } });
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['workspace:ws1', 'session:s1'], '追加空框保留目标节点且剔除账号');
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [keepEdge], '追加空框保留原有线条');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);
  endLeftDrag(sandbox, 1, 40, 260);
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [keepEdge]);
});

test('框选提交：Ctrl/Shift/Meta 追加并集（节点与线条）', () => {
  ['ctrl', 'shift', 'meta'].forEach(function (modifier) {
    const sandbox = createGraphSandbox();
    sandbox.connModel = graphModelFixture();
    sandbox.wireConnGraphViewport(sandbox.__dom.canvas);
    sandbox.connFocusSet(['session:s1', 'account:a']);
    const baseEdge = edgeId('session', 's1', 'u1', 'a');
    sandbox.connEdgeSel.push(baseEdge);
    const flags = {};
    if (modifier === 'ctrl') flags.ctrlKey = true;
    if (modifier === 'shift') flags.shiftKey = true;
    if (modifier === 'meta') flags.metaKey = true;
    // 框住 s2 节点与一条经过的线（s2-b 曲线中段）
    startLeftDrag(sandbox, { fromX: 20, fromY: 90, toX: 450, toY: 112, down: flags, move: modifier === 'meta' ? {} : flags });
    if (modifier === 'meta') {
      // Meta 在 move 事件上（真实浏览器 move 自带修饰键），重新测一次
      sandbox.connMarquee = null;
      sandbox.connFocusSet(['session:s1', 'account:a']);
      sandbox.connEdgeSel.length = 0;
      sandbox.connEdgeSel.push(baseEdge);
      const down = pointerEvent({ button: 0, pointerId: 1, clientX: 20, clientY: 90 });
      sandbox.__canvasEmit('pointerdown', down);
      sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 1, clientX: 450, clientY: 112, metaKey: true }));
    }
    const focus = sandbox.connFocusIds();
    assert.ok(focus.indexOf('session:s1') >= 0, modifier + ' 保留原目标节点');
    assert.ok(focus.indexOf('session:s2') >= 0, modifier + ' 并入框到的新节点');
    assert.equal(focus.indexOf('account:a'), -1, modifier + ' 追加时也剔除账号节点');
    assert.ok(sandbox.connEdgeSel.indexOf(baseEdge) >= 0, modifier + ' 保留原线条选择');
    assert.ok(sandbox.connEdgeSel.indexOf(edgeId('session', 's2', 'u1', 'b')) >= 0, modifier + ' 并入框到的线条');
    endLeftDrag(sandbox, 1, 450, 112);
  });
});

test('框选恢复：pointercancel 恢复原选择、picked/pending/锚点/确认条并隐藏覆盖层', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  sandbox.wireConnGraphViewport(sandbox.__dom.canvas);
  const oldEdge = edgeId('session', 's2', 'u1', 'b');
  sandbox.connFocusSet(['session:s2', 'account:a']);
  sandbox.connEdgeSel.push(oldEdge);
  const picked = { mode: 'session', key: 's2' };
  const pending = { action: 'link', uids: ['b'], accountUid: 'b' };
  sandbox.connGraphPicked = picked;
  sandbox.connGraphPending = pending;
  sandbox.connLayerSelAnchor = 3;
  sandbox.connGraphSelAnchor = 2;
  sandbox.connGraphAccAnchor = 1;
  sandbox.connConfirmBox = { w: 180, h: 42 };

  startLeftDrag(sandbox, { fromX: 30, fromY: 45, toX: 100, toY: 60 });
  assert.ok(sandbox.connMarquee);
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1'], '拖动中已改成新框选');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);

  sandbox.__winEmit('pointercancel', pointerEvent({ pointerId: 1 }));
  assert.equal(sandbox.connMarquee, null);
  assert.equal(sandbox.__dom.marqueeEl.hidden, true);
  assert.equal(sandbox.__dom.canvas.classList.contains('is-marquee'), false);
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s2', 'account:a'], '恢复原节点选择');
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [oldEdge], '恢复原线条选择');
  assert.deepEqual(sandbox.connGraphPicked, picked);
  assert.deepEqual(sandbox.connGraphPending, pending);
  assert.equal(sandbox.connLayerSelAnchor, 3);
  assert.equal(sandbox.connGraphSelAnchor, 2);
  assert.equal(sandbox.connGraphAccAnchor, 1);
  assert.equal(sandbox.connConfirmBox.w, 180);
  assert.equal(sandbox.connConfirmBox.h, 42);
});

test('Esc 取消活动框选与平移：框选恢复原选择，平移回到按下前视图', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  sandbox.connView = { x: 10, y: 20, k: 1 };
  ensureMask(sandbox);
  sandbox.wireConnGraphViewport(sandbox.__dom.canvas);

  // Esc 取消框选
  sandbox.connFocusSet(['session:s2']);
  const oldEdge = edgeId('session', 's2', 'u1', 'b');
  sandbox.connEdgeSel.push(oldEdge);
  startLeftDrag(sandbox, { fromX: 40, fromY: 70, toX: 110, toY: 80 });
  assert.ok(sandbox.connMarquee);
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1']);
  const esc1 = maskKeydown(sandbox, 'Escape', { tagName: 'DIV' });
  assert.equal(esc1.__prevented, true);
  assert.equal(sandbox.connMarquee, null, 'Esc 取消框选');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s2'], 'Esc 恢复框选前选择');
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [oldEdge]);
  assert.equal(sandbox.__dom.marqueeEl.hidden, true);
  sandbox.__winEmit('pointerup', pointerEvent({ pointerId: 1, clientX: 110, clientY: 80 }));

  // Esc 取消平移
  sandbox.__canvasEmit('pointerdown', pointerEvent({ button: 2, pointerId: 7, clientX: 100, clientY: 100 }));
  sandbox.__winEmit('pointermove', pointerEvent({ pointerId: 7, clientX: 140, clientY: 130 }));
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y }, { x: 50, y: 50 });
  assert.equal(sandbox.connPan.moved, true);
  const esc2 = maskKeydown(sandbox, 'Escape', { tagName: 'DIV' });
  assert.equal(esc2.__prevented, true);
  assert.equal(sandbox.connPan, null, 'Esc 结束平移');
  assert.deepEqual({ x: sandbox.connView.x, y: sandbox.connView.y }, { x: 10, y: 20 }, 'Esc 恢复平移前视图');
  assert.equal(sandbox.__dom.canvas.classList.contains('is-panning'), false);
});

// ===== 4. 点线选择 =====

test('点线：普通点线清节点/picked/pending并仅选线，不立即发请求', () => {
  const sandbox = createGraphSandbox();
  const model = graphModelFixture();
  sandbox.connModel = model;
  const targetEdge = model.edges[0];
  sandbox.connGraphHitEdge = function () { return targetEdge; };
  sandbox.connFocusSet(['session:s1']);
  sandbox.connEdgeSel.push(edgeId('session', 's2', 'u1', 'b'));
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  sandbox.connGraphSelAnchor = 1;
  sandbox.connGraphAccAnchor = 2;

  sandbox.__real.connGraphClick.call(sandbox, clickEvent());
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [targetEdge.id], '只保留刚点的这条线');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '点线清掉节点选择');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);
  assert.equal(sandbox.connGraphSelAnchor, -1);
  assert.equal(sandbox.connGraphAccAnchor, -1);
  assert.equal(sandbox.__calls.submit.length, 0, '点线不发断开请求');
  assert.equal(sandbox.__calls.renderConnGraph, 1);
});

test('点线：Ctrl/Shift/Meta 切换选中，普通点击替换', () => {
  const sandbox = createGraphSandbox();
  const model = graphModelFixture();
  sandbox.connModel = model;
  const A = model.edges[0];
  const B = model.edges[1];
  const C = model.edges[2];
  let current = A;
  sandbox.connGraphHitEdge = function () { return current; };
  sandbox.connEdgeSel.push(A.id);

  current = B;
  sandbox.__real.connGraphClick.call(sandbox, clickEvent({ ctrlKey: true }));
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [A.id, B.id], 'Ctrl 加选线条');

  current = A;
  sandbox.__real.connGraphClick.call(sandbox, clickEvent({ ctrlKey: true }));
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [B.id], 'Ctrl 再点已选线条取消');

  current = C;
  sandbox.__real.connGraphClick.call(sandbox, clickEvent({ shiftKey: true }));
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [B.id, C.id], 'Shift 点线切换');

  current = B;
  sandbox.__real.connGraphClick.call(sandbox, clickEvent({ metaKey: true }));
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [C.id], 'Meta 点线切换');

  current = A;
  sandbox.__real.connGraphClick.call(sandbox, clickEvent());
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [A.id], '普通点线替换为单条');
});

test('点空白与点节点清掉线条选择；点节点恢复节点聚焦', () => {
  const sandbox = createGraphSandbox();
  const model = graphModelFixture();
  sandbox.connModel = model;
  const A = model.edges[0];
  sandbox.connGraphHitEdge = function () { return null; };
  sandbox.connEdgeSel.push(A.id);
  sandbox.connFocusSet(['session:s1']);
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };

  // 点空白
  sandbox.__real.connGraphClick.call(sandbox, clickEvent());
  assert.equal(sandbox.connEdgeSel.length, 0, '点空白清空线条');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '点空白清空节点');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);

  // 点节点
  sandbox.connEdgeSel.push(A.id);
  let hitCalls = 0;
  sandbox.connGraphHitEdge = function () { hitCalls += 1; return A; };
  const node = nodeTarget('session', {
    'data-conn-key': 's1', 'data-conn-uids': 'a,b', 'data-conn-label': '会话一',
    'data-conn-owner': 'u1', 'data-conn-cwd': 'E:\\proj',
  });
  sandbox.__real.connGraphClick.call(sandbox, clickEvent({ target: node }));
  assert.equal(hitCalls, 0, '点在节点上不再做线条命中');
  assert.equal(sandbox.connEdgeSel.length, 0, '点节点清空线条选择');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1']);
  assert.equal(sandbox.connGraphPicked.mode, 'session');
  assert.equal(sandbox.connGraphPicked.key, 's1');
});

test('只读：点线仍可选线查看，但 selbar 无断开入口且断开函数不发请求', () => {
  const sandbox = createGraphSandbox({ readOnly: true });
  const model = graphModelFixture();
  sandbox.connModel = model;
  const edge = model.edges[0];
  sandbox.connGraphHitEdge = function () { return edge; };
  sandbox.connFocusSet(['session:s2']);

  sandbox.__real.connGraphClick.call(sandbox, clickEvent());
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [edge.id], '只读视图点线仍可选中查看');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '只读点线清掉节点选择');

  // 只读 selbar 不应出现任何按钮
  const mask = makeElement();
  const bar = makeElement({ hidden: true });
  mask.querySelector = function (sel) { return sel === '#wbs-conn-selbar' ? bar : null; };
  sandbox.__real.connRenderSelBar.call(sandbox, mask, sandbox.connSelTargetIds(), true);
  assert.equal(bar.hidden, false);
  assert.match(bar.innerHTML, /只选|已选 1 条连接/, '只读也显示已选线条');
  assert.match(bar.innerHTML, /只读 不能改动/);
  assert.equal(/<button/.test(bar.innerHTML), false, '只读没有按钮入口');
  assert.equal(bar.innerHTML.indexOf('disconnect'), -1);

  // 直接调用断开也必须被只读拦住
  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  assert.equal(sandbox.__calls.submit.length, 0, '只读点断开不提交');
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [edge.id], '只读选中保持原样');
  assert.equal(sandbox.connEdgeBusy, false);
});

// ===== 5. 批量断开 =====

function setupDisconnectSandbox(opts) {
  const sandbox = createGraphSandbox(opts);
  sandbox.connModel = opts && opts.model ? opts.model : graphModelFixture();
  return sandbox;
}

test('批量断开：同目标多线聚合一次提交，uids 为剩余账号', async () => {
  const sandbox = setupDisconnectSandbox();
  const node = sandbox.connModel.nodeByKey['session:s1'];
  node.uids = ['a', 'b', 'c'];
  const edges = [
    makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111'),
    makeEdge('session', 's1', 'u1', 'b', 52, 66, '#222'),
  ];
  sandbox.connModel.edges = edges;
  sandbox.connEdgeSel.push(edges[0].id, edges[1].id);

  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  assert.equal(sandbox.connEdgeBusy, true, '提交期间上忙锁');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '提交瞬间清空同批节点选择');
  await settle();

  assert.equal(sandbox.__calls.submit.length, 1, '同目标多线只提交一次');
  const req = sandbox.__calls.submit[0];
  assert.equal(req.ctx.mode, 'session');
  assert.equal(req.ctx.key, 's1');
  assert.equal(req.ctx.uid, 'u1');
  assert.equal(req.enabled, true);
  assert.deepEqual(req.uids, ['c'], '按当前名单减去选中断开的两颗账号');
  assert.equal(req.quiet, true, '批量断开静默提交，避免 N 次 toast');
  assert.equal(sandbox.connEdgeBusy, false);
  assert.equal(sandbox.connEdgeSel.length, 0, '成功后清空选中');
  assert.equal(sandbox.sessionsState.syncSettingsAt, 0);
  assert.ok(sandbox.__calls.renderSessions >= 1);
  assert.ok(sandbox.__calls.loadSyncSettings >= 1);
  assert.ok(sandbox.__calls.loadSessions >= 1);
  assert.ok(sandbox.__calls.renderConnGraph >= 1);
  assert.equal(sandbox.__calls.toast.length, 1);
  assert.match(sandbox.__calls.toast[0].message, /已断开 2 条连接/);
  assert.equal(sandbox.__calls.toast[0].isErr, false);
});

test('批量断开：全账号与删空名单提交 enabled:false,uids:null；显式名单优先于继承', async () => {
  // 选中断开「全部账号」汇总线 -> 整条断开
  {
    const sandbox = setupDisconnectSandbox();
    const node = sandbox.connModel.nodeByKey['session:s1'];
    node.uids = null;
    const allEdge = makeEdge('session', 's1', 'u1', 'all', 52, 88, '#4f5fa3');
    sandbox.connModel.edges = [allEdge];
    sandbox.connEdgeSel.push(allEdge.id);
    sandbox.__real.connGraphDisconnectSelected.call(sandbox);
    await settle();
    assert.equal(sandbox.__calls.submit.length, 1);
    assert.equal(sandbox.__calls.submit[0].enabled, false);
    assert.equal(sandbox.__calls.submit[0].uids, null);
  }
  // 选中线刚好覆盖原名单全部账号 -> 删空，整条断开
  {
    const sandbox = setupDisconnectSandbox();
    const node = sandbox.connModel.nodeByKey['session:s1'];
    node.uids = ['a', 'b'];
    const eA = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111');
    const eB = makeEdge('session', 's1', 'u1', 'b', 52, 66, '#222');
    sandbox.connModel.edges = [eA, eB];
    sandbox.connEdgeSel.push(eA.id, eB.id);
    sandbox.__real.connGraphDisconnectSelected.call(sandbox);
    await settle();
    assert.equal(sandbox.__calls.submit.length, 1);
    assert.equal(sandbox.__calls.submit[0].enabled, false);
    assert.equal(sandbox.__calls.submit[0].uids, null);
  }
  // 会话自己显式设过名单：按显式名单减，不被继承名单放宽成全部账号
  {
    const sandbox = setupDisconnectSandbox({
      syncSettings: {
        sessionLineages: { u1: { s1: 'lin-1' } },
        sessionTargets: { 'lin-1': ['a', 'b'] },
      },
    });
    const node = sandbox.connModel.nodeByKey['session:s1'];
    node.uids = ['a', 'b', 'c'];
    const eA = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111');
    sandbox.connModel.edges = [eA];
    sandbox.connEdgeSel.push(eA.id);
    sandbox.__real.connGraphDisconnectSelected.call(sandbox);
    await settle();
    assert.equal(sandbox.__calls.submit.length, 1);
    assert.equal(sandbox.__calls.submit[0].enabled, true);
    assert.deepEqual(sandbox.__calls.submit[0].uids, ['b']);
  }
  // 显式 null（全部账号）的连接：保留账号表中其余账号，不误当空
  {
    const sandbox = setupDisconnectSandbox({
      accounts: [{ uid: 'a' }, { uid: 'b' }, { uid: 'c' }],
      syncSettings: {
        sessionLineages: { u1: { s1: 'lin-2' } },
        sessionTargets: { 'lin-2': null },
      },
    });
    const node = sandbox.connModel.nodeByKey['session:s1'];
    node.uids = ['a', 'b', 'c'];
    const eA = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111');
    sandbox.connModel.edges = [eA];
    sandbox.connEdgeSel.push(eA.id);
    sandbox.__real.connGraphDisconnectSelected.call(sandbox);
    await settle();
    assert.equal(sandbox.__calls.submit.length, 1);
    assert.equal(sandbox.__calls.submit[0].enabled, true);
    assert.deepEqual(sandbox.__calls.submit[0].uids, ['b', 'c']);
  }
});

test('批量断开：不同目标拆分，按工作区优先顺序执行，前一个完成才发下一个', async () => {
  const sandbox = setupDisconnectSandbox();
  const wsEdge = makeEdge('workspace', 'ws1', 'u1', 'a', 24, 30, '#111');
  const sEdge = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#222');
  sandbox.connModel.edges = [sEdge, wsEdge];
  sandbox.connModel.nodeByKey['workspace:ws1'].uids = ['a', 'b'];
  sandbox.connModel.nodeByKey['session:s1'].uids = ['a', 'b'];
  sandbox.connEdgeSel.push(sEdge.id, wsEdge.id);
  const first = deferred();
  const second = deferred();
  const requests = [];
  sandbox.submitSessConnection = function (ctxObj, enabled, uids, reqOpts) {
    requests.push({ ctx: Object.assign({}, ctxObj), enabled: enabled, uids: uids ? uids.slice() : uids });
    sandbox.__calls.submit.push({ ctx: Object.assign({}, ctxObj), enabled: enabled, uids: uids });
    return requests.length === 1 ? first.promise : second.promise;
  };

  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  await settle(3);
  assert.equal(requests.length, 1, '同一时间只跑一个请求');
  assert.equal(requests[0].ctx.mode, 'workspace', '工作区目标排在前');
  assert.equal(requests[0].ctx.key, 'ws1');
  assert.deepEqual(requests[0].uids, ['b']);

  first.resolve(true);
  await settle(3);
  assert.equal(requests.length, 2, '前一个成功后串行发下一个');
  assert.equal(requests[1].ctx.mode, 'session');
  assert.equal(requests[1].ctx.key, 's1');
  assert.deepEqual(requests[1].uids, ['b']);

  second.resolve(true);
  await settle();
  assert.equal(sandbox.connEdgeSel.length, 0);
  assert.equal(sandbox.connEdgeBusy, false);
});

test('批量断开：部分失败保留失败线可重试，成功线移除；再次断开只发失败那条', async () => {
  const sandbox = setupDisconnectSandbox();
  const e1 = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111');
  const e2 = makeEdge('session', 's2', 'u1', 'b', 102, 66, '#222');
  sandbox.connModel.nodeByKey['session:s1'].uids = ['a', 'b'];
  sandbox.connModel.nodeByKey['session:s2'].uids = ['a', 'b'];
  sandbox.connModel.edges = [e1, e2];
  sandbox.connEdgeSel.push(e1.id, e2.id);
  let failKey = 's1';
  const requestKeys = [];
  sandbox.submitSessConnection = function (ctxObj, enabled, uids, reqOpts) {
    requestKeys.push(ctxObj.key);
    sandbox.__calls.submit.push({ ctx: Object.assign({}, ctxObj), enabled: enabled, uids: uids });
    if (ctxObj.key === failKey) {
      if (reqOpts && typeof reqOpts.onError === 'function') reqOpts.onError(new Error('boom'));
      return Promise.resolve(null);
    }
    return Promise.resolve(true);
  };

  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  await settle();
  assert.deepEqual(requestKeys, ['s1', 's2']);
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [e1.id], '失败线保留选中，成功线移除');
  assert.equal(sandbox.connEdgeBusy, false);
  assert.equal(sandbox.__calls.toast.length, 1);
  assert.equal(sandbox.__calls.toast[0].isErr, true);
  assert.match(sandbox.__calls.toast[0].message, /已断开 1 条连接 1 条失败/);
  assert.match(sandbox.__calls.toast[0].message, /boom/);

  // 失败线重试：只提交这一条
  requestKeys.length = 0;
  sandbox.__calls.submit.length = 0;
  failKey = null;
  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  await settle();
  assert.deepEqual(requestKeys, ['s1'], '重试只发失败目标');
  assert.equal(sandbox.connEdgeSel.length, 0, '重试成功后清空选中');
  assert.match(sandbox.__calls.toast[sandbox.__calls.toast.length - 1].message, /已断开 1 条连接/);
  assert.equal(sandbox.__calls.toast[sandbox.__calls.toast.length - 1].isErr, false);
});

test('批量断开：忙锁阻止重复提交；混合选择只断线并清空同批节点', async () => {
  const sandbox = setupDisconnectSandbox();
  const e1 = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111');
  const e2 = makeEdge('session', 's1', 'u1', 'b', 52, 66, '#222');
  sandbox.connModel.nodeByKey['session:s1'].uids = ['a', 'b'];
  sandbox.connModel.edges = [e1, e2];
  sandbox.connEdgeSel.push(e1.id, e2.id);
  sandbox.connFocusSet(['session:s1', 'session:s2']);
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  sandbox.connGraphSelAnchor = 1;
  const gate = deferred();
  let submitCount = 0;
  sandbox.submitSessConnection = function (ctxObj, enabled, uids, reqOpts) {
    submitCount += 1;
    sandbox.__calls.submit.push({ ctx: Object.assign({}, ctxObj), enabled: enabled, uids: uids });
    return gate.promise;
  };

  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  assert.equal(sandbox.connEdgeBusy, true);
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);
  assert.equal(sandbox.connGraphSelAnchor, -1);
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '混合选择提交瞬间清空节点，避免第二次 Delete 变成删会话');
  // 重复调用被忙锁挡住（提交在微任务后真正发出）
  sandbox.__real.connGraphDisconnectSelected.call(sandbox);
  await settle(3);
  assert.equal(submitCount, 1, '忙锁期间重复断开不再提交');
  assert.equal(sandbox.__calls.deleteSelected, 0, '混合选择不会走删除会话');
  gate.resolve(true);
  await settle();
  assert.equal(sandbox.connEdgeSel.length, 0);
  assert.equal(sandbox.connEdgeBusy, false);
  assert.equal(submitCount, 1);
});

test('Delete：有线选中先断线并清节点；无线选才删节点；输入框/待确认/忙态不触发', () => {
  const sandbox = createGraphSandbox();
  ensureMask(sandbox);
  sandbox.connModel = graphModelFixture();
  const e1 = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111');
  sandbox.connModel.edges = [e1];

  let disconnectCalls = 0;
  let deleteCalls = 0;
  sandbox.connGraphDisconnectSelected = function () { disconnectCalls += 1; };
  sandbox.connDeleteSelected = function () { deleteCalls += 1; };

  // 有线选中：先断线
  sandbox.connEdgeSel.push(e1.id);
  sandbox.connFocusSet(['session:s1']);
  const ev1 = maskKeydown(sandbox, 'Delete', { tagName: 'DIV' });
  assert.equal(ev1.__prevented, true);
  assert.equal(disconnectCalls, 1);
  assert.equal(deleteCalls, 0, '有线选中不走会话删除');

  // 无线条但有目标节点：走删除会话
  sandbox.connEdgeSel.length = 0;
  sandbox.connFocusSet(['workspace:ws1']);
  const ev2 = maskKeydown(sandbox, 'Backspace', { tagName: 'DIV' });
  assert.equal(ev2.__prevented, true);
  assert.equal(disconnectCalls, 1);
  assert.equal(deleteCalls, 1, '无线条选中才走 connDeleteSelected');

  // 输入框内 Delete 不触发
  disconnectCalls = 0;
  deleteCalls = 0;
  sandbox.connEdgeSel.push(e1.id);
  sandbox.connFocusSet(['session:s1']);
  const ev3 = maskKeydown(sandbox, 'Delete', { tagName: 'INPUT' });
  assert.equal(ev3.__prevented, undefined);
  assert.equal(disconnectCalls, 0);
  assert.equal(deleteCalls, 0);

  // 待确认 / 忙态 / 只读 / 长按 repeat 均不触发
  const ev4 = maskKeydown(sandbox, 'Delete', { tagName: 'DIV' }, { repeat: true });
  assert.equal(ev4.__prevented, true);
  assert.equal(disconnectCalls, 0);
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  maskKeydown(sandbox, 'Delete', { tagName: 'DIV' });
  assert.equal(disconnectCalls, 0, '待确认时 Delete 不触发');
  sandbox.connGraphPending = null;
  sandbox.connEdgeBusy = true;
  const busyEv = maskKeydown(sandbox, 'Delete', { tagName: 'DIV' });
  assert.equal(busyEv.__prevented, true, '忙态吞掉 Delete 防止穿透');
  assert.equal(disconnectCalls, 0);
  sandbox.connEdgeBusy = false;
  sandbox.__state.readOnly = true;
  maskKeydown(sandbox, 'Delete', { tagName: 'DIV' });
  assert.equal(disconnectCalls, 0, '只读不触发断开');
});

// ===== 6. selbar / i18n / 提示 =====

test('selbar：单线/多线/混合/节点/只读/忙态文案与按钮路由入口', () => {
  const sandbox = createGraphSandbox();
  sandbox.connModel = graphModelFixture();
  const mask = makeElement();
  const bar = makeElement({ hidden: true });
  mask.querySelector = function (sel) { return sel === '#wbs-conn-selbar' ? bar : null; };
  const A = sandbox.connModel.edges[0];
  const B = sandbox.connModel.edges[1];

  // 单线
  sandbox.connEdgeSel.push(A.id);
  sandbox.__real.connRenderSelBar.call(sandbox, mask, [], false);
  assert.equal(bar.hidden, false);
  assert.match(bar.innerHTML, /已选 1 条连接/);
  assert.match(bar.innerHTML, /data-conn-sel="clear"/);
  assert.match(bar.innerHTML, /data-conn-sel="disconnect"/);
  assert.match(bar.innerHTML, />断开连接</, '单线无节点时按钮叫断开连接');
  assert.equal(bar.innerHTML.indexOf('data-conn-sel="delete"'), -1);
  assert.equal(bar.innerHTML.indexOf('只读'), -1);

  // 多线
  sandbox.connEdgeSel.push(B.id);
  sandbox.__real.connRenderSelBar.call(sandbox, mask, [], false);
  assert.match(bar.innerHTML, /已选 2 条连接/);
  assert.match(bar.innerHTML, />断开 2 条连接</);
  assert.match(bar.innerHTML, /data-conn-sel="disconnect"/);

  // 混合：节点 + 线条，只给断开线条入口，不出现删除按钮
  sandbox.__real.connRenderSelBar.call(sandbox, mask, ['session:s1'], false);
  assert.match(bar.innerHTML, /已选 1 个节点 2 条连接/);
  assert.match(bar.innerHTML, />断开 2 条连接</);
  assert.equal(bar.innerHTML.indexOf('data-conn-sel="delete"'), -1, '混合态不给删除会话按钮');

  // 会话节点
  sandbox.connEdgeSel.length = 0;
  sandbox.__real.connRenderSelBar.call(sandbox, mask, ['session:s1'], false);
  assert.match(bar.innerHTML, /已选 1 个会话/);
  assert.match(bar.innerHTML, /data-conn-sel="delete"/);
  assert.match(bar.innerHTML, />删除</);
  assert.equal(bar.innerHTML.indexOf('data-conn-sel="disconnect"'), -1);

  // 工作区节点
  sandbox.__real.connRenderSelBar.call(sandbox, mask, ['workspace:ws1'], false);
  assert.match(bar.innerHTML, /已选 1 个工作区/);
  assert.match(bar.innerHTML, /data-conn-sel="delete"/);

  // 工作区 + 会话混合节点
  sandbox.__real.connRenderSelBar.call(sandbox, mask, ['workspace:ws1', 'session:s1'], false);
  assert.match(bar.innerHTML, /已选 2 项/);

  // 只读：文字带只读说明，没有按钮
  sandbox.connEdgeSel.push(A.id);
  sandbox.__real.connRenderSelBar.call(sandbox, mask, ['session:s1'], true);
  assert.match(bar.innerHTML, /已选 1 个节点 1 条连接/);
  assert.match(bar.innerHTML, /只读 不能改动/);
  assert.equal(/<button/.test(bar.innerHTML), false, '只读不渲染任何按钮');

  // 忙态：按钮禁用 + aria-busy
  sandbox.connEdgeBusy = true;
  sandbox.__real.connRenderSelBar.call(sandbox, mask, ['session:s1'], false);
  assert.match(bar.innerHTML, /data-conn-sel="disconnect"[^>]*disabled aria-disabled="true"/);
  assert.equal(bar.classList.contains('is-busy'), true);
  assert.equal(bar.getAttribute('aria-busy'), 'true');
  sandbox.connEdgeBusy = false;

  // 空选择隐藏并清理
  sandbox.connEdgeSel.length = 0;
  sandbox.__real.connRenderSelBar.call(sandbox, mask, [], false);
  assert.equal(bar.hidden, true);
  assert.equal(bar.innerHTML, '');
  assert.equal(bar.getAttribute('data-conn-sel-sig'), null);
  assert.equal(bar.getAttribute('aria-busy'), null);
});

test('i18n：新增中文文案在 WBS_I18N_EN 有对应英文且英文无中文残留，动态文案翻译正确', () => {
  const keys = [
    '点账号和会话或工作区连线 左键拖动框选 右键拖动平移',
    '共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移',
    '共享会话池开启 所有会话与工作区都连到全部账号 这里只查看',
    '点连线选中连接 再断开连接',
    '点连线断开',
    '已选 {n} 条连接',
    '已选 {n} 个工作区',
    '已选 {n} 个会话',
    '已选 {n} 项',
    '已选 {n} 个节点 {m} 条连接',
    '断开 {n} 条连接',
    '取消选择',
    '只读 不能改动',
    '已断开 {n} 条连接',
    '断开 {n} 条连接失败',
    '已断开 {n} 条连接 {m} 条失败',
    '断开连接失败 {reason}',
    '只查看 不能改动',
    '个连接',
    '项',
    '断开连接',
    '断开',
  ];
  keys.forEach(function (key) {
    assert.equal(typeof i18n.dict[key], 'string', '缺少英文翻译: ' + key);
    assert.ok(i18n.dict[key].length > 0, '英文翻译不能为空: ' + key);
    assert.equal(CJK_RE.test(i18n.dict[key]), false, '英文翻译残留中文: ' + key + ' -> ' + i18n.dict[key]);
  });

  const normalHint = i18n.tr('点账号和会话或工作区连线 左键拖动框选 右键拖动平移', 'en');
  assert.match(normalHint, /box select/i);
  assert.match(normalHint, /pan/i);
  assert.equal(CJK_RE.test(normalHint), false);
  const roHint = i18n.tr('共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移', 'en');
  assert.match(roHint, /box select/i);
  assert.match(roHint, /pan/i);
  assert.equal(CJK_RE.test(roHint), false);
  assert.equal(i18n.tr('点连线选中连接 再断开连接', 'en'), i18n.dict['点连线选中连接 再断开连接']);

  const dynamicCases = [
    ['已选 1 条连接', 'Selected 1 links'],
    ['已选 2 条连接', 'Selected 2 links'],
    ['已选 3 个工作区', 'Selected 3 workspaces'],
    ['已选 4 个会话', 'Selected 4 sessions'],
    ['已选 5 项', 'Selected 5 items'],
    ['已选 2 个节点 3 条连接', 'Selected 2 nodes and 3 links'],
    ['断开 2 条连接', 'Disconnect 2 links'],
    ['已断开 3 条连接', 'Disconnected 3 links'],
    ['断开 2 条连接失败', 'Could not disconnect 2 links'],
    ['已断开 2 条连接 1 条失败', 'Disconnected 2 links 1 failed'],
    ['断开连接失败 boom', 'Could not disconnect boom'],
  ];
  dynamicCases.forEach(function (pair) {
    const out = i18n.tr(pair[0], 'en');
    assert.equal(out, pair[1], pair[0] + ' 英文翻译不对');
    assert.equal(CJK_RE.test(out), false, pair[0] + ' 翻译残留中文');
  });
});

test('顶部提示包含框选/右键平移/点连线断开，中英文切换同步；切只读清空线条并更新提示', () => {
  const sandbox = createGraphSandbox({ lang: 'zh' });
  const mask = ensureMask(sandbox);
  // 初始 HTML 里三段提示齐全
  assert.match(mask.innerHTML, /左键拖动框选/);
  assert.match(mask.innerHTML, /右键拖动平移/);
  assert.match(mask.innerHTML, /点连线/);
  assert.match(mask.innerHTML, /断开连接/);

  // 走真实 renderConnGraph 的提示更新路径，外围重建替换成桩
  mask.hidden = false;
  const model = graphModelFixture();
  sandbox.connBuildModel = function () { return model; };
  sandbox.connEnsureShell = function () { return { cv: sandbox.__dom.edgesEl, svg: sandbox.__dom.svgEl }; };
  sandbox.renderConnLayers = function () {};
  sandbox.connRefreshNodes = function () {};
  sandbox.paintConnView = function () {};
  sandbox.connPlaceConfirm = function () {};
  sandbox.connHideTip = function () {};
  sandbox.connFocusSet(['session:s1']);
  const keepEdge = edgeId('session', 's1', 'u1', 'a');
  sandbox.connEdgeSel.push(keepEdge);
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  sandbox.renderConnGraph = sandbox.__real.renderConnGraph;

  sandbox.renderConnGraph();
  assert.equal(sandbox.__dom.hintHead.textContent, i18n.tr('点账号和会话或工作区连线 左键拖动框选 右键拖动平移', 'zh'));
  assert.equal(sandbox.__dom.roEl.hidden, true);
  assert.equal(sandbox.__dom.hintSep.hidden, false);
  assert.equal(sandbox.__dom.hintTail.hidden, false);
  assert.equal(sandbox.__dom.hintTail.textContent, i18n.tr('点连线选中连接 再断开连接', 'zh'));
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [keepEdge], '读写模式切换前线条仍在');

  // 切到英文后提示同步英文
  sandbox.__state.lang = 'en';
  sandbox.renderConnGraph();
  assert.match(sandbox.__dom.hintHead.textContent, /box select/i);
  assert.match(sandbox.__dom.hintHead.textContent, /pan/i);
  assert.equal(CJK_RE.test(sandbox.__dom.hintHead.textContent), false, '英文界面顶部提示无中文残留');
  assert.equal(CJK_RE.test(sandbox.__dom.hintTail.textContent), false);

  // 切只读：清空线条/待确认并更新只读提示，隐藏分隔与尾句
  sandbox.__state.readOnly = true;
  sandbox.renderConnGraph();
  assert.equal(sandbox.connEdgeSel.length, 0, '切只读清空旧线条选择');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);
  assert.equal(sandbox.__dom.roEl.hidden, false, '只读徽标显示');
  assert.equal(sandbox.__dom.hintSep.hidden, true);
  assert.equal(sandbox.__dom.hintTail.hidden, true);
  assert.equal(sandbox.__dom.hintHead.textContent, i18n.dict['共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移']);
  assert.match(sandbox.__dom.footEl.innerHTML, /只查看 不能改动|View only/);
  assert.equal(mask.classList.contains('is-readonly'), true);
});

// ===== 7. 刷新剪枝 / 手势期间不重绘 / Canvas 高亮 =====

test('刷新剪枝：模型消失的节点与线条被移除、重复边去重；搜索过滤后仍存在的保留', () => {
  const sandbox = createGraphSandbox();
  const model = graphModelFixture();
  const A = model.edges[0];
  const B = model.edges[1];
  sandbox.connFocusSet(['session:s1', 'session:gone', 'account:a']);
  sandbox.connEdgeSel.push(A.id, 'missing-edge', A.id);
  sandbox.__real.connPruneSelections.call(sandbox, {
    nodeByKey: { 'session:s1': model.nodeByKey['session:s1'] },
    edges: [A, B],
  });
  assert.deepEqual(Array.from(sandbox.connFocusIds()), ['session:s1'], '不存在的节点从 focus 剪掉');
  assert.deepEqual(Array.from(sandbox.connEdgeSel), [A.id], '不存在的线条剪掉，重复 id 去重');

  // 真实模型 + 搜索过滤：只留 s2 时，选中的 s1 线条被剪掉
  const searchSandbox = createGraphSandbox({
    list: [
      { id: 's1', title: '会话一', cwd: 'E:\\proj', user_id: 'u1' },
      { id: 's2', title: '会话二', cwd: 'E:\\proj', user_id: 'u1' },
    ],
    accounts: [{ uid: 'a' }, { uid: 'b' }],
  });
  searchSandbox.readConnLayerState().query = '会话二';
  searchSandbox.connGraphUidLabel = function (uid) { return uid === 'b' ? '会话二账号' : '其他账号'; };
  searchSandbox.connFocusSet(['session:s1', 'session:s2']);
  searchSandbox.connEdgeSel.push(
    edgeId('session', 's1', 'u1', 'a'),
    edgeId('session', 's2', 'u1', 'b')
  );
  const filteredModel = searchSandbox.__real.connBuildModel.call(searchSandbox);
  searchSandbox.__real.connPruneSelections.call(searchSandbox, filteredModel);
  assert.deepEqual(searchSandbox.connFocusIds(), ['session:s2'], '搜索隐藏的会话被剪掉');
  assert.deepEqual(Array.from(searchSandbox.connEdgeSel), [edgeId('session', 's2', 'u1', 'b')], '隐藏会话的边被剪掉，可见边保留');
});

test('全览/打开/关闭清空 connEdgeSel', () => {
  const sandbox = createGraphSandbox();
  const mask = ensureMask(sandbox);
  const e1 = edgeId('session', 's1', 'u1', 'a');

  // 全览按钮
  sandbox.connEdgeSel.push(e1);
  sandbox.connFocusSet(['session:s1']);
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  sandbox.connLayerSelAnchor = 2;
  sandbox.connGraphSelAnchor = 1;
  sandbox.connGraphAccAnchor = 0;
  sandbox.resetConnView = function () { sandbox.__calls.resetConnView += 1; };
  const fit = sandbox.__dom.ensureEls['#wbs-conn-fit'];
  const fitClick = fit.__listeners.click[0].fn;
  fitClick({ preventDefault: function () {} });
  assert.equal(sandbox.connEdgeSel.length, 0, '全览清空线条选择');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '全览清空节点选择');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);
  assert.equal(sandbox.connGraphSelAnchor, -1);
  assert.equal(sandbox.connGraphAccAnchor, -1);
  assert.equal(sandbox.connLayerSelAnchor, -1);
  assert.equal(sandbox.__calls.resetConnView, 1);
  assert.equal(sandbox.readConnLayerState().query, '');
  assert.equal(sandbox.readConnLayerState().focus.length, 0);

  // 关闭
  mask.hidden = false;
  sandbox.connEdgeSel.push(e1);
  sandbox.connFocusSet(['session:s1']);
  sandbox.connGraphPicked = { mode: 'session', key: 's1' };
  sandbox.connGraphPending = { action: 'link', uids: ['a'] };
  sandbox.closeConnGraph();
  assert.equal(mask.hidden, true);
  assert.equal(sandbox.connEdgeSel.length, 0, '关闭清空线条选择');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);

  // 重新打开
  sandbox.sessionsState.syncSettings = { mode: 'session' };
  sandbox.connEdgeSel.push(e1);
  sandbox.connFocusSet(['session:s1']);
  sandbox.resetConnView = function () { sandbox.__calls.resetConnView += 1; };
  sandbox.openConnGraph();
  assert.equal(mask.hidden, false);
  assert.equal(sandbox.connEdgeSel.length, 0, '打开时清空旧线条选择');
  assert.deepEqual(Array.from(sandbox.connFocusIds()), [], '打开时清空旧节点选择');
  assert.equal(sandbox.connGraphPicked, null);
  assert.equal(sandbox.connGraphPending, null);
  sandbox.stopConnGraphLive();
});

test('手势期间 live tick 与 renderConnGraph 不重建图，落定/失焦后恢复', async () => {
  const sandbox = createGraphSandbox({
    list: [{ id: 's1', title: '会话一', cwd: 'E:\\proj', user_id: 'u1' }],
    accounts: [{ uid: 'a' }],
  });
  const mask = ensureMask(sandbox);
  mask.hidden = false;
  sandbox.connGraphOpen = function () { return true; };
  sandbox.connBuildModel = function () { sandbox.__calls.buildModel += 1; return graphModelFixture(); };

  // connGraphMaybeRefresh：手势期间不重建
  sandbox.connMarquee = { id: 1 };
  sandbox.connGraphMaybeRefresh();
  assert.equal(sandbox.__calls.renderConnGraph, 0, '框选进行中数据刷新不重画');
  sandbox.connMarquee = null;
  sandbox.connGraphMaybeRefresh();
  assert.equal(sandbox.__calls.renderConnGraph, 1, '手势结束后正常刷新');
  sandbox.connGraphMaybeRefresh();
  assert.equal(sandbox.__calls.renderConnGraph, 1, '同一数据指纹不重复重建');

  // startConnGraphLive：手势期间 interval tick 直接跳过
  sandbox.startConnGraphLive();
  const intervalId = Array.from(sandbox.__intervals.keys())[0];
  assert.ok(intervalId, 'live interval 已启动');
  const tick = sandbox.__intervals.get(intervalId).fn;
  sandbox.__calls.api.length = 0;
  sandbox.connMarquee = { id: 2 };
  tick();
  assert.equal(sandbox.__calls.api.length, 0, '手势期间 live tick 不读设置');
  assert.equal(sandbox.__calls.refreshSessionsSilently, 0);
  sandbox.connMarquee = null;
  sandbox.sessionsState.list[0].title = '会话一 改';
  const rendersBefore = sandbox.__calls.renderConnGraph;
  tick();
  assert.equal(sandbox.__calls.api.length, 1, '手势结束后 live tick 恢复');
  assert.match(sandbox.__calls.api[0], /\/api\/sessions\/sync-settings/);
  await settle();
  assert.equal(sandbox.__calls.renderConnGraph, rendersBefore + 1, '数据变了落定后补一次重建');
  sandbox.stopConnGraphLive();

  // renderConnGraph 在框选期间只记 pending，不进入模型重建
  sandbox.renderConnGraph = sandbox.__real.renderConnGraph;
  sandbox.__calls.buildModel = 0;
  sandbox.connMarquee = { id: 3 };
  sandbox.renderConnGraph();
  assert.equal(sandbox.connRenderPending, true, '手势期间整图重绘记 pending');
  assert.equal(sandbox.__calls.buildModel, 0, '手势期间不重建模型/图 DOM');
  assert.equal(sandbox.__timers.size >= 1, true, '安排一次延迟补画');
  sandbox.connMarquee = null;
  mask.hidden = true; // 关闭/失焦后重试只清 pending，不触发 DOM 重建
  sandbox.__flushTimers();
  assert.equal(sandbox.connRenderPending, false, '失焦后清掉 pending');
});

test('paintConnEdges：节点 focus 过滤下，选中的线仍进入 edgeHits 并高亮绘制', () => {
  const sandbox = createGraphSandbox();
  const model = graphModelFixture();
  sandbox.connModel = model;
  sandbox.connMetrics = { vw: 900, vh: 600, dpr: 1 };
  sandbox.connView = { x: 0, y: 0, k: 1 };
  sandbox.connFocusSet(['session:s1']);
  const focusEdge = model.edges[0]; // s1-a 会出现在焦点边束里
  const selectedEdge = model.edges[2]; // s2-b 不在 s1 的焦点边束里
  sandbox.connEdgeSel.push(selectedEdge.id);
  sandbox.__dom.strokes.length = 0;

  sandbox.__real.paintConnEdges.call(sandbox);

  const hitIds = Array.from(model.edgeHits).map(function (edge) {
    return edge.id || edgeId(edge.kind, edge.key, edge.owner, edge.uid);
  });
  assert.ok(hitIds.indexOf(focusEdge.id) >= 0, '焦点边正常进入 edgeHits');
  assert.ok(hitIds.indexOf(selectedEdge.id) >= 0, '焦点之外的选中线仍进入 edgeHits 可命中');
  const strokes = sandbox.__dom.strokes;
  const glowAt = strokes.findIndex(function (item) { return item.style === '#4d6bfe'; });
  const selectedAt = strokes.findIndex(function (item) { return item.style === selectedEdge.color; });
  assert.ok(glowAt >= 0, '选中线画了蓝色光晕');
  assert.ok(selectedAt >= 0, '选中线按自己的账号色重描高亮芯线');
  assert.ok(glowAt < selectedAt, '先铺光晕再压亮芯线');
});
