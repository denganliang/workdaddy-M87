'use strict';

// 模型下拉悬浮说明：官方目录里的 description 与活动 hover 文案要展示在每个模型行上，
// 链接（去使用等）与 HTML 不进界面；浮层挂 body 不随下拉滚动裁剪，关闭菜单就收起。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daemonSource = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function createNode(tag, className, text) {
  const node = {
    tagName: tag,
    className: className || '',
    children: [],
    attributes: {},
    hidden: false,
    isConnected: true,
    parentNode: null,
    style: {
      values: {},
      setProperty(key, value) { this.values[key] = String(value); },
      getPropertyValue(key) { return this.values[key] || ''; },
    },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    remove() { this.isConnected = false; if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((item) => item !== this); },
    getBoundingClientRect() {
      if (this.className === 'wbs-usage-model-info') {
        return { left: 0, top: 0, right: 240, bottom: 70, width: 240, height: 70 };
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    },
  };
  let textValue = text === undefined ? '' : String(text);
  Object.defineProperty(node, 'textContent', {
    get() { return textValue; },
    set(value) {
      textValue = String(value);
      if (!textValue) node.children = [];
    },
  });
  return node;
}

function createRow(id, name, rect) {
  const attrs = { 'data-usage-model-id': String(id), 'data-usage-model-name': String(name) };
  return {
    isConnected: true,
    parentNode: null,
    getAttribute(key) { return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null; },
    setAttribute(key, value) { attrs[key] = String(value); },
    closest() { return this; },
    contains() { return false; },
    getBoundingClientRect() { return rect || { left: 20, top: 140, right: 240, bottom: 172, width: 220, height: 32 }; },
  };
}

function loadHoverInfo() {
  const start = injectSource.indexOf('// ── 模型悬浮说明：');
  const end = injectSource.indexOf('// 模型下拉的额度灯：', start);
  assert.ok(start > 0 && end > start, '模型悬浮说明段落必须保持独立边界');
  const mounted = [];
  const doc = {
    querySelector() { return null; },
    elementFromPoint() { return null; },
  };
  const menu = {
    hidden: false,
    children: [],
    contains(node) { return node === this.hit; },
    hit: null,
    getBoundingClientRect() { return { left: 400, top: 80, right: 660, bottom: 380, width: 260, height: 300 }; },
  };
  const popover = {
    hidden: false,
    getBoundingClientRect() { return { left: 670, top: 60, right: 970, bottom: 520, width: 300, height: 460 }; },
  };
  const sandbox = {
    conversationUsage: { popover },
    modelQuotaOfficial: { models: [] },
    nativeTitlebarInset() { return 30; },
    WBS_LANGUAGE: 'zh',
    document: doc,
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      getComputedStyle() {
        return {
          getPropertyValue(name) {
            const vars = {
              '--wbs-usage-surface': '#1b1c21',
              '--wbs-usage-text': '#f2f3f5',
            };
            return vars[name] || '';
          },
        };
      },
    },
    Math, String, Array, Object, RegExp, Number, isFinite,
    el: createNode,
    mountPersistentOverlay(node) { mounted.push(node); node.isConnected = true; },
    usageModelRowInfo(item) {
      if (item && item.modelId === 'discount-only') return { note: '已按 50% 计价 今天 14:00 结束' };
      return { note: '' };
    },
    usageDiscountRule(modelId, modelName) {
      const name = String(modelId || '') + ' ' + String(modelName || '');
      if (/deepseek/i.test(name)) {
        return {
          infoZh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
          infoEn: 'Peak hours are Mon–Fri 09:00–12:00 and 14:00–18:00 at full price; 50% off at other times',
        };
      }
      return null;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(start, end) + '\nthis.__api = {' +
      'usageModelInfoClean, usageModelCatalogEntry, usageModelInfoLines, usageModelInfoTipNode,' +
      'hideUsageModelInfoTip, showUsageModelInfoTip, syncUsageModelInfoTip, positionUsageModelInfoTip, copyUsageModelInfoVars' +
      '}; this.__state = conversationUsage; this.__menu = null;',
    sandbox,
    { filename: 'model-hover-info.extracted.js' },
  );
  // 直接把沙箱里的菜单实例与真实引用接上，方便测试 show/sync。
  sandbox.__state.modelMenu = menu;
  doc.elementFromPoint = () => menu.hit;
  return {
    sandbox,
    api: sandbox.__api,
    state: sandbox.__state,
    menu,
    mounted,
    doc,
    setModels(models) { sandbox.modelQuotaOfficial.models = models; },
    setLanguage(language) { sandbox.WBS_LANGUAGE = language; },
  };
}

const catalog = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    freeId: '',
    paidId: '',
    aliases: [],
    descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    descriptionEn: 'DeepSeek flagship model, supporting 1M context window, native multimodal model',
    promotions: [{
      zh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
      en: 'Peak hours are full price; off-peak is 50% off',
    }],
  },
  {
    id: 'hy4flash-free',
    name: 'Hy4 flash',
    freeId: 'hy4flash-free',
    paidId: 'hy4flash',
    aliases: ['hy4free'],
    descriptionZh: '更轻量、更高效的日常主力模型',
    descriptionEn: 'A leaner, more efficient everyday workhorse',
    promotions: [],
  },
];

test('说明清洗：链接整段删除（含去使用），标签与裸链接不进展示', () => {
  const { api } = loadHoverInfo();
  assert.equal(api.usageModelInfoClean('非高峰期积分5折去使用'), '非高峰期积分5折');
  assert.equal(api.usageModelInfoClean('<a href="https://x.test/a">去使用</a>限时免费'), '限时免费');
  assert.equal(api.usageModelInfoClean('见 https://x.test/doc 查看'), '见 查看');
  assert.equal(api.usageModelInfoClean('[去使用](https://x.test) 原生多模态'), '原生多模态');
  assert.equal(api.usageModelInfoClean('<p>第一行</p><p>第二行 &amp; 更多</p>'), '第一行\n第二行 & 更多');
  assert.equal(api.usageModelInfoClean(''), '');
  assert.equal(api.usageModelInfoClean(null), '');
});

test('悬浮说明按语言取 description 与活动文案，链接已去掉', () => {
  const { api, setModels, setLanguage } = loadHoverInfo();
  setModels(catalog);
  setLanguage('zh');
  assert.deepEqual(
    Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' })),
    [
      '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
      '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
    ],
  );
  setLanguage('en');
  assert.deepEqual(
    Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' })),
    [
      'DeepSeek flagship model, supporting 1M context window, native multimodal model',
      'Peak hours are full price; off-peak is 50% off',
    ],
  );
  // 别名与付费行 id 也要能归到目录里的说明。
  setLanguage('zh');
  assert.equal(api.usageModelCatalogEntry('hy4free', '').id, 'hy4flash-free', '别名命中目录');
  assert.equal(api.usageModelCatalogEntry('hy4flash', '').id, 'hy4flash-free', '付费行 id 命中目录');
  assert.deepEqual(
    Array.from(api.usageModelInfoLines({ modelId: 'hy4flash-free', modelName: 'Hy4 flash' })),
    ['更轻量、更高效的日常主力模型'],
  );
});

test('目录没有活动文案时用时段规则补一行；自建模型的冒号后缀也查到目录', () => {
  const { api, setModels, setLanguage } = loadHoverInfo();
  setModels(catalog.map((row) => ({ ...row, promotions: [] })));
  setLanguage('zh');
  assert.deepEqual(
    Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' })),
    [
      '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
      '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
    ],
  );
  setLanguage('en');
  assert.deepEqual(
    Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' })),
    [
      'DeepSeek flagship model, supporting 1M context window, native multimodal model',
      'Peak hours are Mon–Fri 09:00–12:00 and 14:00–18:00 at full price; 50% off at other times',
    ],
  );
  assert.equal(api.usageModelCatalogEntry('custom-local:kimi-k3.1-pro', ''), null, '目录没有的模型不瞎配');
  setModels(catalog.concat([{ id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', descriptionZh: 'Kimi 旗舰', descriptionEn: 'Kimi flagship', promotions: [] }]));
  assert.equal(api.usageModelCatalogEntry('custom-local:kimi-k3.1-pro', 'Kimi · kimi-k3.1-pro:kimi-k3.1-pro').id, 'kimi-k3.1-pro', '冒号后的官方 id 能命中目录');
});

test('目录没有说明时用折扣说明兜底；完全没有信息就不弹空壳', () => {
  const { api, setModels } = loadHoverInfo();
  setModels([]);
  assert.deepEqual(
    Array.from(api.usageModelInfoLines({ modelId: 'discount-only', modelName: '折扣模型' })),
    ['已按 50% 计价 今天 14:00 结束'],
  );
  assert.deepEqual(Array.from(api.usageModelInfoLines({ modelId: 'unknown', modelName: '未知' })), []);
});

test('悬浮任意一行都显示对应模型的说明浮层，未知模型不显示', () => {
  const { api, state, setModels, mounted, menu } = loadHoverInfo();
  setModels(catalog);
  const row = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash');
  menu.hit = row;
  api.showUsageModelInfoTip(row);
  const tip = state.modelTip;
  assert.ok(tip && tip.id === 'wbs-usage-model-info', '浮层节点 id 固定');
  assert.equal(tip.hidden, false, '悬浮后浮层可见');
  assert.equal(mounted.length, 1, '浮层通过 persistent overlay 挂到 body');
  assert.equal(mounted[0], tip);
  assert.equal(state.modelTipRow, row);
  assert.deepEqual(tip.children.map((child) => child.textContent), [
    '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
  ]);
  assert.ok(tip.children.every((child) => child.getAttribute('data-wbs-i18n-skip') === '1'), '官方动态文案不参与界面翻译');
  assert.equal(tip.style.getPropertyValue('--wbs-usage-surface'), '#1b1c21', '主题变量从菜单复制');
  assert.equal(tip.style.left, '152px', '默认贴在菜单左侧，不靠向小窗');
  assert.equal(tip.style.top, '121px', '与悬浮行垂直居中');

  state.modelTipPointer = { x: 40, y: 150 };
  api.syncUsageModelInfoTip();
  assert.equal(state.modelTipRow, row, '指针仍在该行时保持显示');
  state.modelTipPointer = { x: 41, y: 151 };
  api.syncUsageModelInfoTip();
  assert.equal(state.modelTipRow, row, '重绘后按指针位置重新挂回当前行');

  const unknown = createRow('unknown-model', 'Unknown Model');
  api.showUsageModelInfoTip(unknown);
  assert.equal(tip.hidden, true, '没有说明的模型不弹空壳');
  menu.hit = null;
  api.syncUsageModelInfoTip();
  assert.equal(tip.hidden, true);
});

test('模型说明浮层自适应：左放不下翻到右侧，不压小窗，上下夹回安全区', () => {
  const { api, state, menu } = loadHoverInfo();
  state.modelMenu = menu;
  // 菜单贴屏幕左缘：左侧放不下 240px 浮层，只能翻到右侧。
  menu.getBoundingClientRect = () => ({ left: 10, top: 80, right: 270, bottom: 380, width: 260, height: 300 });
  const row = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash');
  menu.hit = row;
  api.showUsageModelInfoTip(row);
  const tip = state.modelTip;
  assert.equal(tip.style.left, '278px', '左侧空间不足时翻到菜单右侧');
  // 菜单贴顶：浮层垂直位置夹回顶部安全区 30px。
  menu.getBoundingClientRect = () => ({ left: 400, top: 20, right: 660, bottom: 320, width: 260, height: 300 });
  const highRow = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', { left: 420, top: 22, right: 640, bottom: 42, width: 220, height: 20 });
  menu.hit = highRow;
  api.showUsageModelInfoTip(highRow);
  assert.equal(tip.style.left, '152px', '左侧有空间时仍优先左侧');
  assert.equal(tip.style.top, '30px', '纵向夹在顶部菜单栏安全区下方');
  // 小窗在左、菜单翻到小窗右侧时，说明浮层改贴菜单右侧，避免压住小窗。
  state.popover.getBoundingClientRect = () => ({ left: 40, top: 60, right: 340, bottom: 520, width: 300, height: 460 });
  menu.getBoundingClientRect = () => ({ left: 350, top: 80, right: 610, bottom: 380, width: 260, height: 300 });
  menu.hit = row;
  api.showUsageModelInfoTip(row);
  assert.equal(tip.style.left, '618px', '小窗在左时说明浮层贴菜单右侧，永不遮挡小窗');
});

test('菜单关闭、重绘与销毁都要收起或摘除说明浮层', () => {
  assert.match(injectSource, /row\.setAttribute\('data-usage-model-id', String\(entry\.item\.id \|\| ''\)\);/, '模型行带 id 供悬浮查目录');
  assert.match(injectSource, /row\.setAttribute\('data-usage-model-name', name\);/, '模型行带名称兜底');
  assert.match(injectSource, /listen\(modelMenu, 'mousemove', function \(event\) \{[\s\S]{0,320}showUsageModelInfoTip\(row\);[\s\S]{0,120}else hideUsageModelInfoTip\(\);/, '鼠标移过模型行即显示说明');
  assert.match(injectSource, /listen\(modelMenu, 'mouseleave', function \(\) \{[\s\S]{0,120}hideUsageModelInfoTip\(\);/, '移出菜单即收起');
  assert.match(injectSource, /listen\(modelMenu, 'scroll', function \(\) \{[\s\S]{0,120}syncUsageModelInfoTip\(\);/, '滚动后按指针位置同步');
  assert.match(injectSource, /function closeUsageModelMenu\(\) \{[\s\S]{0,260}hideUsageModelInfoTip\(\);/, '关闭菜单必须收起浮层');
  assert.match(injectSource, /if \(conversationUsage\.modelTip\) conversationUsage\.modelTip\.remove\(\);/, '模块销毁要摘除说明浮层');
  assert.match(injectSource, /\.wbs-usage-model-info\{position:fixed;[^']*pointer-events:none/, '说明浮层固定定位且不拦截指针');
  assert.match(injectSource, /\.wbs-usage-model-info\[hidden\]\{display:none\}/, '隐藏态必须真正隐藏');
  assert.match(daemonSource, /descriptionZh: model\.descriptionZh \|\| '',\s*\n\s*descriptionEn: model\.descriptionEn \|\| '',\s*\n\s*badges: Array\.isArray\(model\.badges\)[\s\S]{0,80}?promotions: Array\.isArray\(model\.promotions\)/, '接口把说明、活动徽标与活动文案透传给面板');
});
