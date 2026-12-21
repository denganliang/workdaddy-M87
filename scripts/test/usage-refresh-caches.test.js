'use strict';

// 会话切换 / 换模型后的读数缓存失效：进了新会话小窗还停在旧模型与旧上下文，
// 是本轮反馈的核心症状。这里直接执行被改函数，锁住「切会话必须重新读 provider」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');

function slice(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start);
  assert.ok(start > 0 && end > start, `无法提取 ${from}`);
  return injectSource.slice(start, end);
}

function usageState() {
  return {
    surfaceId: 'S1',
    state: null,
    popover: { hidden: true },
    providerSubtree: null,
    domContextWindows: null,
    domContextWindowsAt: 0,
    limitCache: { id: 'S1', value: 300000, at: Date.now() },
    modelState: { contextLimit: 300000 },
    officialCache: { modelId: 'old-model' },
    officialCacheAt: Date.now(),
    metricsDirty: false,
  };
}

// 输入区祖先链上没有 providers，只能靠「向下补一次」的子树扫描命中：
// 这条路径才有缓存，也正是切会话时最容易拿到旧 provider 的一条。
function seedWithSubtreeProviders(modelId) {
  const providers = () => ({ contextUsage: { usageByCategory: {} }, model: { selectedModel: { id: modelId }, options: [] } });
  const child = { memoizedProps: { providers: providers() }, child: null, sibling: null, return: null };
  const rootFiber = { memoizedProps: {}, child, sibling: null, return: null };
  child.return = rootFiber;
  return { seed: { __reactFiber$test: rootFiber }, swap(newId) { modelId = newId; child.memoizedProps = { providers: providers() }; } };
}

function bridgeSandbox(state, seed) {
  const source = slice('function usageFiberOf(node) {', 'function usageOfficialContext() {');
  const sandbox = {
    conversationUsage: state,
    document: { querySelectorAll: (selector) => (selector === '[data-cr-input-toolbar]' ? [seed] : []) },
    wbsLiteModeActive: () => false,
    usageNumber: (value) => (typeof value === 'number' && isFinite(value) ? value : 0),
    USAGE_PROVIDER_SEEDS: ['[data-cr-input-toolbar]'],
  };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__bridge = usageProviderBridge; this.__reset = resetUsageProviderCaches;', sandbox, { filename: 'usage-refresh.extracted.js' });
  return sandbox;
}

test('切会话后子树 provider 缓存必须失效，不能沿用上一个会话的模型', () => {
  const state = usageState();
  const host = seedWithSubtreeProviders('old-model');
  const sandbox = bridgeSandbox(state, host.seed);
  assert.equal(sandbox.__bridge().model.selectedModel.id, 'old-model', '首次读取命中旧会话');
  host.swap('new-model');
  assert.equal(sandbox.__bridge().model.selectedModel.id, 'old-model', '同一会话内命中缓存，不重复扫子树');
  // 输入区节点被宿主复用：节点身份没变，只有会话变了。
  state.surfaceId = 'S2';
  assert.equal(sandbox.__bridge().model.selectedModel.id, 'new-model', '会话变了就必须重新读，缓存键带会话 id');
});

test('resetUsageProviderCaches 清掉全部读数缓存并标记重画', () => {
  const state = usageState();
  const host = seedWithSubtreeProviders('old-model');
  const sandbox = bridgeSandbox(state, host.seed);
  sandbox.__bridge();
  assert.ok(state.providerSubtree, '先写出一份缓存');
  sandbox.__reset();
  assert.equal(state.providerSubtree, null, '子树 provider 缓存作废');
  assert.equal(state.domContextWindows, null, '宿主档位表缓存作废');
  assert.equal(state.domContextWindowsAt, 0, '档位表缓存时间作废');
  assert.equal(state.limitCache, null, '上下文分母缓存作废');
  assert.equal(state.modelState, null, '模型选择器读数作废');
  assert.equal(state.officialCache, null, '官方读数快照作废');
  assert.equal(state.officialCacheAt, 0, '官方读数时间作废');
  assert.equal(state.metricsDirty, true, '下一拍必须重算指标');
});

test('官方读数缓存：浮层展开或生成中只缓存 400ms，空闲 1200ms，低负载 5000ms', () => {
  const source = slice('function usageOfficialCacheTtl() {', 'function usageOfficialContextCached() {');
  const state = usageState();
  state.popover = { hidden: false };
  let lite = false;
  const sandbox = {
    conversationUsage: state,
    wbsLiteModeActive: () => lite,
  };
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__ttl = usageOfficialCacheTtl;', sandbox, { filename: 'usage-ttl.extracted.js' });
  assert.equal(sandbox.__ttl(), 400, '浮层展开时读数要跟手');
  state.popover = { hidden: true };
  state.state = { live: { phase: 'streaming' } };
  assert.equal(sandbox.__ttl(), 400, '生成中同样要跟手');
  state.state = null;
  assert.equal(sandbox.__ttl(), 1200, '空闲时不必每拍扫 fiber');
  lite = true;
  assert.equal(sandbox.__ttl(), 5000, '低负载进一步收紧');
});

test('连登胶囊左右内边距对称，文字不再偏向一侧', () => {
  const rule = injectSource.match(/\.wbs-daily-rings\{[^}]*\}/);
  assert.ok(rule, '必须存在连登胶囊基础样式');
  const padding = rule[0].match(/padding:([^;}]+)/);
  assert.ok(padding, '胶囊要有内边距');
  const parts = padding[1].trim().split(/\s+/);
  assert.equal(parts.length, 2, `胶囊只有竖排与横排两档，实际 ${padding[1]}`);
  const [vertical, horizontal] = parts.map((value) => parseFloat(value));
  assert.ok(vertical >= 0 && horizontal > 0, `内边距必须可用，实际 ${padding[1]}`);
  assert.doesNotMatch(rule[0], /gap:/, '胶囊只有一个标签，不需要元素间距');
});
