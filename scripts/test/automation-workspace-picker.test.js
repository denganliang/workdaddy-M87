'use strict';

// WorkBuddy 新建任务页「选择分组」下拉（.cr-workspace-picker）的工作区绑定：
// 自动化不再悬停侧栏分组上的 hover-only「新建任务」按钮（页面隐藏/最小化时 :hover
// 不更新、CSS 过渡不推进，按钮永远不可点），改为点击顶部常驻「新建任务」页签打开
// 新建任务页，再在选择器里按 label / tooltip(cwd) 选中目标分组。这里锁住下拉的
// DOM/fiber 结构与选择流程，避免升级 WorkBuddy 后工作区绑定再次静默失效。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return daemonSource.slice(start, end);
}

function surfaceExpression(focusComposer = false) {
  const source = extract('function automationAgentSurfaceExpression', 'async function readAutomationAgentSurface');
  const factory = new Function(source + '\nreturn automationAgentSurfaceExpression;')();
  return factory(focusComposer);
}

function rect(x, y, width, height) {
  return { left: x, top: y, width, height, right: x + width, bottom: y + height };
}

function el(options = {}) {
  const attributes = { ...(options.attrs || {}) };
  const node = {
    tagName: options.tagName || 'DIV',
    className: options.className || '',
    innerText: options.text || '',
    textContent: options.text || '',
    children: options.children || [],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; },
    getBoundingClientRect() { return options.rect || rect(10, 10, 100, 30); },
    closest(selector) {
      if (options.closest && Object.prototype.hasOwnProperty.call(options.closest, selector)) return options.closest[selector];
      return null;
    },
    querySelector(selector) {
      if (options.querySelector && Object.prototype.hasOwnProperty.call(options.querySelector, selector)) return options.querySelector[selector];
      return null;
    },
    querySelectorAll(selector) {
      if (options.querySelectorAll && Object.prototype.hasOwnProperty.call(options.querySelectorAll, selector)) return options.querySelectorAll[selector];
      return [];
    },
    contains(other) { return other === node || (options.children || []).includes(other); },
    focus() { this.focused = true; },
  };
  if (options.fiber) node.__reactFiber$ = options.fiber;
  return node;
}

function style(overrides = {}) {
  return Object.assign({ display: 'block', visibility: 'visible' }, overrides);
}

const WORKSPACES = [
  { key: 'k-other', label: 'other', tooltip: 'D:\\Coding\\Project\\other' },
  { key: 'k-redmi', label: 'redmiK40', tooltip: 'D:\\Coding\\Project\\other\\redmiK40' },
  { key: 'k-njgl', label: 'njgl', tooltip: 'D:\\Coding\\Project\\other\\njgl' },
  { key: 'k-switch', label: 'Switch2Android', tooltip: 'D:\\Coding\\Project\\other\\Switch2Android' },
  { key: 'k-codex', label: 'CodexUsageMonitor', tooltip: 'D:\\Coding\\Project\\other\\CodexUsageMonitor' },
  { key: 'k-rpa', label: 'rpa-ui_detection_model', tooltip: 'D:\\Coding\\Project\\python\\rpa-ui_detection_model' },
];

function menuItem(spec, index, options = {}) {
  const selected = !!spec.selected;
  const attrs = {
    role: 'menuitemradio',
    'aria-checked': selected ? 'true' : 'false',
  };
  if (!options.omitPosinset) attrs['aria-posinset'] = String(options.posinset || index + 1);
  const fiber = options.noFiber ? null : {
    memoizedProps: { className: 'wb-dropdown__item cr-workspace-picker-popover__item' },
    return: {
      type: { name: 'DropdownMenuList' },
      memoizedProps: { items: options.fiberItems || WORKSPACES.map((item) => Object.assign({ selected: false }, item)) },
    },
  };
  return el({
    tagName: 'LI',
    className: 'wb-dropdown__item cr-workspace-picker-popover__item' + (selected ? ' wb-dropdown__item--selected cr-workspace-picker-popover__item--selected' : ''),
    text: spec.label,
    attrs,
    rect: rect(670, 261 + index * 34, 222, 32),
    fiber,
  });
}

function newTaskDocument(options = {}) {
  const pickerLabel = el({
    className: 'cr-input-footer-item__label',
    text: options.boundLabel || '',
    attrs: { 'data-text': options.boundLabel || '' },
    rect: rect(700, 590, 80, 20),
  });
  const picker = options.noPicker ? null : el({
    tagName: 'BUTTON',
    className: 'cr-input-footer-item cr-workspace-picker',
    text: options.boundLabel || '',
    rect: rect(677, 590, 120, 32),
    querySelector: { '.cr-input-footer-item__label': pickerLabel },
  });

  const composer = options.newTask
    ? el({
      tagName: 'DIV',
      className: '_editable_1cxd2_1',
      rect: rect(200, 600, 600, 80),
      closest: { '.wb-home-composer': {} },
    })
    : null;
  if (composer) {
    composer.cloneNode = () => ({ querySelectorAll: () => [], innerText: '', textContent: '' });
  }
  const newTaskTab = options.newTask || options.topButton
    ? el({
      tagName: 'BUTTON',
      className: 'conversation-list-tab-button conversation-list-tab-button-box' + (options.newTask ? ' active' : ''),
      text: '新建任务',
      attrs: { 'aria-label': '新建任务' },
      rect: rect(113, 97.5, 120, 28),
    })
    : null;
  const menuItems = Array.isArray(options.menuItems) ? options.menuItems : [];

  const selectors = {
    '.cr-workspace-picker': picker ? [picker] : [],
    'li.cr-workspace-picker-popover__item': menuItems,
    'button.conversation-list-tab-button.active,button.conversation-list-tab-button.conversation-list-tab-button-box': newTaskTab ? [newTaskTab] : [],
    '[contenteditable="true"],textarea': composer ? [composer] : [],
    'button.conversation-list-tab-button.conversation-list-tab-button-box,button.conversation-list-tab-button,button[aria-label="新建任务"],button[aria-label="New Task"]': newTaskTab ? [newTaskTab] : [],
  };
  const documentValue = {
    querySelector(selector) {
      if (selector === '.cr-workspace-picker') return picker;
      return null;
    },
    querySelectorAll(selector) { return selectors[selector] || []; },
    elementFromPoint() { return options.elementAtPoint || null; },
  };
  return { documentValue, menuItems };
}

function probe(documentValue) {
  const expression = surfaceExpression(false);
  const fn = new Function('document', 'getComputedStyle', 'window', 'return ' + expression);
  return fn(documentValue, (node) => (node && node.__style) || style(), {});
}

function navHarness(initial, handlers = {}) {
  const source = extract('// 归一化工作目录：统一分隔符', 'async function ensureAutomationNewTask');
  const calls = [];
  const logs = [];
  let state = JSON.parse(JSON.stringify(initial));
  let fakeNow = 1000000;
  const apply = (patch) => { state = Object.assign({}, state, patch); };
  const stubs = {
    readAutomationAgentSurface: async () => JSON.parse(JSON.stringify(state)),
    cdpMouseClick: async (from, x, y) => {
      calls.push({ type: 'click', from, x, y });
      if (handlers.click) handlers.click(from, x, y, apply, stubs);
    },
    cdpMouseMove: async (from, x, y) => {
      calls.push({ type: 'move', from, x, y });
      if (handlers.move) handlers.move(from, x, y, apply, stubs);
    },
    cdpSend: async (method, params) => {
      calls.push({ type: 'send', method, params });
      if (handlers.send) handlers.send(method, params, apply, stubs);
      return {};
    },
    sleep: async (ms) => {
      fakeNow += Number(ms) || 0;
      if (handlers.sleep) await handlers.sleep(ms);
    },
    Date: { now: () => fakeNow },
    log: () => {},
    appendRunLog: (line) => { logs.push(String(line)); },
    sqliteQuery: async (sql, params) => {
      calls.push({ type: 'sql', sql, params });
      if (handlers.sqliteQuery) return handlers.sqliteQuery(sql, params, () => state);
      return [];
    },
  };
  const factory = new Function(
    ...Object.keys(stubs),
    source + '\nreturn { normalizeAutomationWorkspaceCwd, automationPickerItemMatches, navigateAutomationWorkspace, verifyAutomationSessionWorkspaceCwd };'
  );
  return { api: factory(...Object.values(stubs)), calls, logs, getState: () => state };
}

const SURFACE_BASE = {
  ready: true,
  newTaskReady: true,
  activeNewTask: true,
  hasComposer: true,
  boundWorkspace: '选择分组',
  boundWorkspaceFull: '选择分组',
  pickerTrigger: { x: 737, y: 606 },
  pickerItems: [],
  button: null,
};

function pickerItemsFromMenu(selectedLabel) {
  return WORKSPACES.map((item, index) => ({
    label: item.label,
    cwd: item.tooltip,
    selected: item.label === selectedLabel,
    x: 781,
    y: 261 + index * 34 + 16,
    clickable: true,
  }));
}

test('选择分组下拉：读取 li 的 label / tooltip(cwd) / 选中态 / 坐标，忽略不匹配的节点', () => {
  const fiberItems = WORKSPACES.map((item) => Object.assign({ selected: item.label === 'other' }, item));
  const menu = WORKSPACES.map((item, index) => menuItem({ label: item.label, selected: item.label === 'other' }, index, { fiberItems }));
  // 底部「新建分组 / 选择本地文件夹 / 不使用分组」没有 popover item 类名，选择器只取
  // li.cr-workspace-picker-popover__item，不会把它们混进来。
  const { documentValue } = newTaskDocument({ newTask: true, boundLabel: 'other', menuItems: menu, elementAtPoint: menu[0] });
  const result = probe(documentValue);
  assert.equal(result.newTaskReady, true);
  assert.equal(result.boundWorkspace, 'other');
  assert.deepEqual(result.pickerTrigger, { x: 737, y: 606 });
  assert.equal(result.pickerItems.length, 6);
  assert.deepEqual(
    result.pickerItems.map((item) => item.label),
    ['other', 'redmiK40', 'njgl', 'Switch2Android', 'CodexUsageMonitor', 'rpa-ui_detection_model']
  );
  const other = result.pickerItems[0];
  assert.equal(other.cwd, 'D:\\Coding\\Project\\other');
  assert.equal(other.selected, true);
  assert.equal(other.clickable, true);
  assert.deepEqual({ x: other.x, y: other.y }, { x: 781, y: 277 });
  const njgl = result.pickerItems[2];
  assert.equal(njgl.cwd, 'D:\\Coding\\Project\\other\\njgl');
  assert.equal(njgl.selected, false);
  assert.equal('workspaces' in result, false);
});

test('选择分组下拉：aria-posinset 缺失或与 label 对不上时按 label 回退取 cwd', () => {
  const fiberItems = WORKSPACES.map((item) => Object.assign({ selected: false }, item)).reverse();
  const menu = [
    menuItem({ label: 'njgl' }, 0, { fiberItems, omitPosinset: true }),
    menuItem({ label: 'other' }, 1, { fiberItems, posinset: 99 }),
  ];
  const { documentValue } = newTaskDocument({ newTask: true, boundLabel: '选择分组', menuItems: menu });
  const result = probe(documentValue);
  assert.equal(result.pickerItems.length, 2);
  assert.deepEqual(result.pickerItems.map((item) => [item.label, item.cwd]), [
    ['njgl', 'D:\\Coding\\Project\\other\\njgl'],
    ['other', 'D:\\Coding\\Project\\other'],
  ]);
});

test('选择分组下拉未展开时 pickerItems 为空，仍给出触发按钮坐标', () => {
  const { documentValue } = newTaskDocument({ newTask: true, boundLabel: 'other' });
  const result = probe(documentValue);
  assert.deepEqual(result.pickerItems, []);
  assert.deepEqual(result.pickerTrigger, { x: 737, y: 606 });
  assert.equal(result.boundWorkspace, 'other');
});

test('未在新建任务页时：只暴露顶部常驻「新建任务」页签按钮，侧栏入口只作旧版兜底', () => {
  const { documentValue } = newTaskDocument({ topButton: true, noPicker: true });
  const result = probe(documentValue);
  assert.equal(result.newTaskReady, false);
  assert.deepEqual(result.button, { x: 173, y: 111.5 });
  assert.equal(result.pickerTrigger, null);
  assert.equal(result.pickerItems.length, 0);
  const expression = surfaceExpression(false);
  // 常驻入口候选里不能混入 hover-only 的侧栏按钮
  const candidatesLine = expression.split('\n').find((line) => line.includes('var candidates=')) || '';
  assert.equal(candidatesLine.includes('workspace-new-task-button'), false);
  // 侧栏入口只作为选择器不可用时的旧版兜底来源暴露
  assert.match(expression, /legacyWorkspaces:legacyWorkspaceList/);
  assert.deepEqual(result.legacyWorkspaces, []);
});

test('cwd 匹配：正/反斜杠、尾部分隔符归一化后精确比对；workspace 名只比 label', () => {
  const { api } = navHarness(SURFACE_BASE);
  const item = { label: 'njgl', cwd: 'D:\\Coding\\Project\\other\\njgl' };
  assert.equal(api.normalizeAutomationWorkspaceCwd('D:\\Coding\\Project\\other\\njgl\\'), 'D:/Coding/Project/other/njgl');
  assert.equal(api.normalizeAutomationWorkspaceCwd('D:/Coding/Project/other/njgl/'), 'D:/Coding/Project/other/njgl');
  assert.equal(api.automationPickerItemMatches(item, 'D:/Coding/Project/other/njgl', ''), true);
  assert.equal(api.automationPickerItemMatches(item, 'D:\\Coding\\Project\\other\\njgl', ''), true);
  assert.equal(api.automationPickerItemMatches(item, 'D:/Coding/Project/other/other', ''), false);
  assert.equal(api.automationPickerItemMatches(item, '', 'njgl'), true);
  assert.equal(api.automationPickerItemMatches(item, '', 'nj'), false);
  assert.equal(api.automationPickerItemMatches(item, 'D:/Coding/Project/other/njgl', 'njgl'), true);
  assert.equal(api.automationPickerItemMatches(item, 'D:/Coding/Project/other/njgl', 'other'), false);
  // 协议里常见的重复分隔符混写：D:////Projects////foo
  assert.equal(api.normalizeAutomationWorkspaceCwd('D:////Coding//Project///other/njgl//'), 'D:/Coding/Project/other/njgl');
  assert.equal(api.automationPickerItemMatches(item, 'D:////Coding////Project//other/njgl', ''), true);
  // UNC 路径保留开头双斜杠
  assert.equal(api.normalizeAutomationWorkspaceCwd('\\\\server\\share\\\\dir\\'), '//server/share/dir');
  // Windows 盘符路径大小写不敏感
  assert.equal(api.automationPickerItemMatches(item, 'd:/coding/project/other/NJGL/', ''), true);
  // 非 Windows 路径保持大小写敏感
  assert.equal(api.automationPickerItemMatches({ label: 'x', cwd: '/Home/User/proj' }, '/home/user/proj', ''), false);
  assert.equal(api.automationPickerItemMatches({ label: 'x', cwd: '/Home/User/proj' }, '/Home/User/proj', ''), true);
});

test('cwd 模式：先点顶部常驻页签，再打开选择器选中目标分组并校验绑定', async () => {
  const harness = navHarness({ ready: false, newTaskReady: false, hasComposer: false, button: { x: 173, y: 111.5 }, boundWorkspace: null, pickerTrigger: null, pickerItems: [] }, {
    click(from, x, y, apply) {
      if (from === 'automation:ensureNewTask') {
        apply({ ready: true, newTaskReady: true, hasComposer: true, button: null, boundWorkspace: '选择分组', pickerTrigger: { x: 737, y: 606 }, pickerItems: [] });
      } else if (from === 'automation:openWorkspacePicker') {
        apply({ pickerItems: pickerItemsFromMenu('other') });
      } else if (from === 'automation:workspacePickerItem') {
        apply({ boundWorkspace: 'njgl', boundWorkspaceFull: 'njgl', pickerItems: [] });
      }
    },
  });
  const result = await harness.api.navigateAutomationWorkspace({ cwd: 'D:/Coding/Project/other/njgl', workspace: '' });
  assert.deepEqual(result, { ok: true, bound: 'njgl', label: 'njgl', cwd: 'D:\\Coding\\Project\\other\\njgl' });
  assert.deepEqual(harness.calls.filter((call) => call.type === 'click').map((call) => call.from), [
    'automation:ensureNewTask',
    'automation:openWorkspacePicker',
    'automation:workspacePickerItem',
  ]);
  const pick = harness.calls.find((call) => call.from === 'automation:workspacePickerItem');
  assert.deepEqual({ x: pick.x, y: pick.y }, { x: 781, y: 261 + 2 * 34 + 16 });
});

test('workspace 名模式：页面已经绑在目标分组上时不展开选择器', async () => {
  const harness = navHarness(Object.assign({}, SURFACE_BASE, { boundWorkspace: 'other', boundWorkspaceFull: 'other' }));
  const result = await harness.api.navigateAutomationWorkspace({ cwd: '', workspace: 'other' });
  assert.deepEqual(result, { ok: true, already: true, bound: 'other', label: 'other', cwd: '' });
  assert.equal(harness.calls.length, 0);
});

test('目标项已是选中项时：只发 Escape 收起下拉，不重复点击', async () => {
  const harness = navHarness(Object.assign({}, SURFACE_BASE, { boundWorkspace: 'njgl', boundWorkspaceFull: 'njgl' }), {
    click(from, x, y, apply) {
      if (from === 'automation:openWorkspacePicker') apply({ pickerItems: pickerItemsFromMenu('njgl') });
      if (from === 'automation:workspacePickerItem') throw new Error('不应点击已选中的项');
    },
    send(method, params, apply) {
      if (params && params.key === 'Escape') apply({ pickerItems: [] });
    },
  });
  const result = await harness.api.navigateAutomationWorkspace({ cwd: 'D:\\Coding\\Project\\other\\njgl', workspace: '' });
  assert.deepEqual(result, { ok: true, already: true, bound: 'njgl', label: 'njgl', cwd: 'D:\\Coding\\Project\\other\\njgl' });
  assert.equal(harness.calls.some((call) => call.type === 'send' && call.params.key === 'Escape'), true);
  assert.equal(harness.calls.some((call) => call.from === 'automation:workspacePickerItem'), false);
});

test('选择器里没有目标工作区时报错，并列出可选分组', async () => {
  const harness = navHarness(SURFACE_BASE, {
    click(from, x, y, apply) {
      if (from === 'automation:openWorkspacePicker') apply({ pickerItems: pickerItemsFromMenu('other') });
    },
  });
  await assert.rejects(
    () => harness.api.navigateAutomationWorkspace({ cwd: '', workspace: 'Hello World' }),
    /未在分组选择器中找到工作区 Hello World 可选 other, redmiK40, njgl, Switch2Android, CodexUsageMonitor, rpa-ui_detection_model/
  );
});

test('同名分组只给了 workspace 名时要求改用 cwd 精确指定；给出 cwd 则唯一命中', async () => {
  const dupItems = pickerItemsFromMenu('').concat([{ label: 'dup', cwd: 'D:\\Work\\dup-b', selected: false, x: 781, y: 600, clickable: true }]);
  dupItems.push({ label: 'dup', cwd: 'D:\\Work\\dup-a', selected: false, x: 781, y: 634, clickable: true });
  const handlers = {
    click(from, x, y, apply) {
      if (from === 'automation:openWorkspacePicker') apply({ pickerItems: dupItems });
      if (from === 'automation:workspacePickerItem') apply({ boundWorkspace: 'dup', boundWorkspaceFull: 'dup', pickerItems: [] });
    },
  };
  const byName = navHarness(SURFACE_BASE, handlers);
  await assert.rejects(
    () => byName.api.navigateAutomationWorkspace({ cwd: '', workspace: 'dup' }),
    /分组选择器中有多个匹配的工作区 dup 请改用 cwd 精确指定/
  );
  const byCwd = navHarness(SURFACE_BASE, handlers);
  const result = await byCwd.api.navigateAutomationWorkspace({ cwd: 'D:/Work/dup-a', workspace: '' });
  assert.deepEqual(result, { ok: true, bound: 'dup', label: 'dup', cwd: 'D:\\Work\\dup-a' });
  const pick = byCwd.calls.find((call) => call.from === 'automation:workspacePickerItem');
  assert.deepEqual({ x: pick.x, y: pick.y }, { x: 781, y: 634 });
});

test('侧栏 hover 入口只保留在旧版兜底里，主路径仍走分组选择器', () => {
  const navSource = extract('async function navigateAutomationWorkspace', 'async function closeAutomationWorkspacePicker');
  assert.equal(navSource.includes('cdpMouseMove'), false);
  assert.match(navSource, /navigateLegacyWorkspace\(\{/);
  const legacySource = extract('async function navigateLegacyWorkspace', '// 把「新建任务」页切到指定工作区');
  assert.match(legacySource, /cdpMouseMove\('automation:workspaceHover'/);
  assert.match(legacySource, /automation:workspaceNewTask/);
});

test('选择器缺失（新建任务页没有下拉入口）时降级放行，返回 deferred 交给落库后复核', async () => {
  const harness = navHarness(Object.assign({}, SURFACE_BASE, { pickerTrigger: null, pickerItems: [], boundWorkspace: '选择分组' }));
  const result = await harness.api.navigateAutomationWorkspace({ cwd: 'D:/Coding/Project/other/njgl', workspace: '' });
  assert.deepEqual(result, { ok: false, deferred: true, reason: 'picker-unavailable', cwd: 'D:/Coding/Project/other/njgl', name: '', label: '' });
  assert.equal(harness.calls.filter((call) => call.type === 'click').length, 0);
  assert.equal(harness.logs.includes('session:workspace:picker-unavailable'), true);
});

test('选择器点击后仍未展开时同样降级放行（reason=picker-not-open）', async () => {
  const harness = navHarness(SURFACE_BASE, {
    click(from, x, y, apply) {
      // 点开了触发按钮，但下拉始终没有候选项
      if (from !== 'automation:openWorkspacePicker') throw new Error('unexpected click ' + from);
    },
  });
  const result = await harness.api.navigateAutomationWorkspace({ cwd: '', workspace: 'njgl' });
  assert.deepEqual(result, { ok: false, deferred: true, reason: 'picker-not-open', cwd: '', name: 'njgl', label: 'njgl' });
  assert.equal(harness.logs.includes('session:workspace:picker-not-open'), true);
});

test('选择器不可用时回退旧版侧栏分组：悬停后点分组自己的新建任务并校验绑定', async () => {
  const entry = { cwd: 'D:\\Old\\proj', displayName: 'proj', groupKey: 'g', header: { x: 60, y: 200 }, button: { x: 200, y: 200 }, clickable: false };
  const harness = navHarness(Object.assign({}, SURFACE_BASE, { pickerTrigger: null, boundWorkspace: '选择分组', legacyWorkspaces: [entry] }), {
    move(from, x, y, apply) {
      assert.equal(from, 'automation:workspaceHover');
      apply({ legacyWorkspaces: [Object.assign({}, entry, { clickable: true })] });
    },
    click(from, x, y, apply) {
      if (from === 'automation:workspaceNewTask') apply({ boundWorkspace: 'proj', boundWorkspaceFull: 'proj' });
    },
  });
  const result = await harness.api.navigateAutomationWorkspace({ cwd: 'D:////Old//proj', workspace: '' });
  assert.deepEqual(result, { ok: true, bound: 'proj', label: 'proj', cwd: 'D:\\Old\\proj' });
  assert.equal(harness.logs.includes('session:workspace:legacy-fallback'), true);
  assert.deepEqual(
    harness.calls.filter((call) => call.type === 'move' || call.from).slice(0, 2).map((call) => call.type + ':' + call.from),
    ['move:automation:workspaceHover', 'click:automation:workspaceNewTask']
  );
});

test('旧版兜底里没有目标分组时仍降级放行（deferred，交给落库复核）', async () => {
  const entry = { cwd: 'D:\\Old\\proj', displayName: 'proj', header: { x: 1, y: 2 }, button: { x: 3, y: 4 }, clickable: false };
  const harness = navHarness(Object.assign({}, SURFACE_BASE, { pickerTrigger: null, legacyWorkspaces: [entry] }));
  const result = await harness.api.navigateAutomationWorkspace({ cwd: '', workspace: 'missing' });
  assert.equal(result.deferred, true);
  assert.equal(result.reason, 'picker-unavailable');
  assert.equal(harness.logs.includes('session:workspace:legacy-miss'), true);
});

test('发送后复核：目标 cwd 为空时跳过；落库 cwd 归一化后一致（Windows 大小写不敏感）则通过', async () => {
  const skipped = navHarness(SURFACE_BASE);
  const r0 = await skipped.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-1', expectedCwd: '', deferredReason: 'picker-unavailable' });
  assert.deepEqual(r0, { ok: false, skipped: true });
  assert.equal(skipped.calls.some((call) => call.type === 'sql'), false);
  assert.equal(skipped.logs.includes('session:workspace:db-verify-skipped:picker-unavailable'), true);

  const okHarness = navHarness(SURFACE_BASE, {
    sqliteQuery(sql, params) {
      assert.match(sql, /SELECT cwd FROM sessions WHERE id = \?/);
      assert.deepEqual(params, ['c-9']);
      return [{ cwd: 'D:\\Coding\\Project\\Other\\NJGL' }];
    },
  });
  const r1 = await okHarness.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-9', expectedCwd: 'd:////coding//project/other/njgl/', deferredReason: 'picker-not-open' });
  assert.deepEqual(r1, { ok: true, cwd: 'D:\\Coding\\Project\\Other\\NJGL' });
  assert.equal(okHarness.logs.some((line) => line.startsWith('session:workspace:db-verify:ok')), true);
});

test('发送后复核：落库 cwd 与目标不一致时直接报错（含降级路径）', async () => {
  const harness = navHarness(SURFACE_BASE, {
    sqliteQuery() { return [{ cwd: 'D:/Coding/Project/WorkBuddy/2026-12-15-10-00-00' }]; },
  });
  await assert.rejects(
    () => harness.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-2', expectedCwd: 'D:/Coding/Project/other/njgl', deferredReason: 'picker-unavailable' }),
    /会话已创建 但落库工作目录为 D:\/Coding\/Project\/WorkBuddy\/2026-12-15-10-00-00 与目标 D:\/Coding\/Project\/other\/njgl 不一致/
  );
  assert.equal(harness.logs.includes('session:workspace:db-verify:mismatch'), true);
});

test('发送后复核：会话迟迟未落库时超时直接报错（不能静默通过），并记日志', async () => {
  const harness = navHarness(SURFACE_BASE, { sqliteQuery() { return []; } });
  await assert.rejects(
    () => harness.api.verifyAutomationSessionWorkspaceCwd({ conversationId: 'c-3', expectedCwd: 'D:/Coding/Project/other', timeoutMs: 2000 }),
    /未能在 2 秒内确认会话落库的工作目录 目标 D:\/Coding\/Project\/other 请手动核对/
  );
  assert.equal(harness.logs.some((line) => line.startsWith('session:workspace:db-verify-timeout')), true);
  // 超时前确实按 250ms 间隔轮询过
  assert.equal(harness.calls.filter((call) => call.type === 'sql').length, 8);
});

test('能力协议按传入 profileId 动态生成 session.create 说明与示例，不固化默认产品文案', () => {
  const automation = require('../automation.js');
  const wbAiZh = automation.capabilityText('zh', 'workbuddy-ai');
  assert.match(wbAiZh, /WorkBuddy AI 默认目录/, '跨 profile 时客户端名必须跟随传入 profileId');
  assert.match(wbAiZh, /"cwd": "\/Users\/me\/project"/);
  const cnZh = automation.capabilityText('zh', 'codebuddy-cn');
  assert.match(cnZh, /CodeBuddy CN 默认目录/);
  assert.doesNotMatch(cnZh, /"cwd": "\/Users\/me\/project"/, '没有工作区选择器的产品示例不能带 cwd');
  const wbAiEn = automation.capabilityText('en', 'workbuddy-ai');
  assert.match(wbAiEn, /WorkBuddy AI default directory/);
  // 先渲染不支持工作区的产品，再渲染支持的 profile，不能互相污染。
  const wbZh = automation.capabilityText('zh', 'workbuddy-cn');
  assert.match(wbZh, /通过新建任务页底部的分组选择器绑定并校验/);
  assert.match(wbZh, /"cwd": "\/Users\/me\/project"/);
});

test('任务包预检/导入与内置任务校验透传 profileId，环境变量仅兜底', () => {
  const automation = require('../automation.js');
  const { previewPackage } = require('../automation-packages.js');
  const { previewImport } = require('../automation-transfer.js');
  const task = {
    schemaVersion: 3, id: 'profile-validation', name: 'profile validation', enabled: true,
    trigger: { type: 'manual' },
    steps: [{ op: 'session.create', message: '你好', cwd: '/tmp/project' }],
  };
  const document = { task };
  const oldProfileEnv = process.env.WBSWITCH_PROFILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-profile-validation-'));
  try {
    process.env.WBSWITCH_PROFILE = 'workbuddy-cn';
    const blocked = previewPackage(document, { runtime: { profileId: 'codebuddy-cn' } });
    assert.equal(blocked.compatible, false);
    assert.ok(blocked.issues.some(issue => issue.code === 'invalid_task' && /不支持为自动化新会话指定工作目录或工作区/.test(issue.message)), 'CodeDaddy 预检必须按传入 profileId 拒绝 cwd');
    const allowed = previewPackage(document, { runtime: { profileId: 'workbuddy-cn' } });
    assert.equal(allowed.compatible, true, 'WorkBuddy 预检继续允许 cwd');

    const payload = { content: JSON.stringify(task), encoding: 'utf8' };
    const importedBlocked = previewImport(payload, [], { profileId: 'codebuddy-cn' });
    assert.equal(importedBlocked.entries[0].compatible, false, '导入预检同样要按 profileId 拒绝');
    const importedAllowed = previewImport(payload, [], { profileId: 'workbuddy-cn' });
    assert.equal(importedAllowed.entries[0].compatible, true);

    // 不显式传 profileId 时环境变量仍作为兜底。
    assert.equal(previewPackage(document, { runtime: {} }).compatible, true);
    process.env.WBSWITCH_PROFILE = 'codebuddy-cn';
    assert.equal(previewPackage(document, { runtime: {} }).compatible, false);
    process.env.WBSWITCH_PROFILE = 'workbuddy-cn';

    const presetFile = path.join(dir, 'preset.json');
    fs.writeFileSync(presetFile, JSON.stringify(task));
    assert.throws(
      () => automation.installBuiltinTask(dir, presetFile, { id: 'codebuddy-cn', kind: 'codebuddy', apiHost: 'https://www.codebuddy.cn' }),
      /不支持为自动化新会话指定工作目录或工作区/,
      '内置任务校验必须使用传入 profile.id，而非环境变量'
    );
  } finally {
    if (oldProfileEnv === undefined) delete process.env.WBSWITCH_PROFILE;
    else process.env.WBSWITCH_PROFILE = oldProfileEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session.create 发送回执确认后调用 sessions.cwd 复核；ensure 对 deferred 结果不因绑定不符而抛错', () => {
  const sessionSlice = extract("if (op === 'session.create' && !isCodeBuddyProfile() && (detail.cwd || detail.workspace)) {", 'return lastReceipt;');
  assert.match(sessionSlice, /verifyAutomationSessionWorkspaceCwd\(\{/);
  assert.match(sessionSlice, /expectedWorkspaceCwd/);
  // 无法复核时必须显式标记，不能默认成功
  assert.match(sessionSlice, /workspaceVerified/);
  assert.match(sessionSlice, /session:workspace:unverified/);
  const ensureSlice = extract('async function ensureAutomationNewTask', 'const originalDraftText = surface.composerText;');
  assert.match(ensureSlice, /if \(navigated && navigated\.deferred\)/);
  assert.match(ensureSlice, /deferredWorkspace/);
  // 正常路径（非 deferred）仍必须在发送前校验页面绑定
  assert.match(ensureSlice, /新建任务页当前绑定工作区为/);
});
