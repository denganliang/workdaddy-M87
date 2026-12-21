'use strict';

// 界面文案门禁回归：ui-design-router 的文案规则落到注入层。
// 铁律：界面上只有「是什么 / 值多少 / 下一步做什么」，不出现方括号、
// 星号、中文引号、解释性冒号与括号补充说明。改文案时不得把这些符号带回来。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function loadI18n() {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return sandbox;
}

const sandbox = loadI18n();
const en = (value) => sandbox.wbsTranslateString(value, 'en');

// 抽取词典里所有中文 key，逐条检查符号。只匹配行首的完整 '中文': '英文' 条目。
function chineseKeys() {
  const out = [];
  const entry = /^\s*(['"])(.*?)\1\s*:\s*(['"])(.*?)\3\s*,?\s*$/;
  for (const line of injectSource.split('\n')) {
    const m = entry.exec(line);
    if (!m || !/[\u4e00-\u9fff]/.test(m[2])) continue;
    out.push(m[2]);
  }
  return out;
}

test('i18n 中文 key 不含方括号、星号、中文引号与解释性冒号', () => {
  const keys = chineseKeys();
  assert.ok(keys.length > 200, '词典规模不能被误判为空');
  for (const key of keys) {
    assert.doesNotMatch(key, /[\[【〔［][^\]】〕］\n]{1,30}[\]】〕］]/, `方括号分类名不该出现在文案：${key}`);
    assert.doesNotMatch(key, /\*/, `星号不该出现在文案：${key}`);
    assert.doesNotMatch(key, /[“”‘’「」『』]/, `中文引号不该出现在文案：${key}`);
    assert.doesNotMatch(key, /(?<=[\u4e00-\u9fff])[：:](?=[\u4e00-\u9fff])/, `解释性冒号不该出现在文案：${key}`);
  }
});

test('i18n 中文 key 不含括号补充说明', () => {
  for (const key of chineseKeys()) {
    assert.doesNotMatch(key, /（[^）]{1,40}）/, `括号补充说明不该出现在文案：${key}`);
  }
});

test('危险操作与空态文案保留信息但去掉了装饰符号', () => {
  const cases = [
    ['还没有分组 先起个名字 再把工作目录勾进来', '空态去掉解释性冒号'],
    ['部分账号查询失败 横线表示查询失败 暂无数据', '图例去掉星号'],
    ['风险：命令执行不再受沙箱保护', '风险前缀不应重新出现'],
  ];
  assert.ok(injectSource.includes(cases[0][0]), cases[0][1]);
  assert.ok(injectSource.includes(cases[1][0]), cases[1][1]);
  assert.ok(!injectSource.includes(cases[2][0]), cases[2][1]);
  assert.ok(!injectSource.includes('官方客户端的“删除”'), '删除说明去掉中文引号');
});

test('关于页描述精简为中英对照，不再堆砌营销说明', () => {
  const zh = '{brand} 本机回环 CDP 注入 多账号备份 会话同步 免打扰模式 主题外观 账号与配置留在本机';
  assert.ok(injectSource.includes(zh), '关于页中文描述已精简');
  assert.doesNotMatch(en(zh), /[\u4e00-\u9fff]/, '关于页英文描述已就位');
  assert.ok(!injectSource.includes('让 AI 无人值守跑长任务'), '营销说明不该回退');
});

test('主题与壁纸提示文案不带中文引号', () => {
  assert.ok(injectSource.includes("themeText('已应用主题 {name}',"), '主题提示改为空格分隔');
  assert.doesNotMatch(en('已应用主题 {name}'), /[\u4e00-\u9fff“”‘’「」]/, '主题提示有干净英文译文');
  assert.ok(!injectSource.includes('已应用主题「{name}」'), '带「」的旧模板不该回退');
});

test('清理后的文案在英文界面有对应译文', () => {
  const cases = [
    '还没有分组 先起个名字 再把工作目录勾进来',
    '拾取模式 移动鼠标高亮元素 点击选中 Esc 退出',
    '积分 无限',
    '更新完成 成功',
  ];
  for (const value of cases) {
    assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
});

// 提示文本门禁：提示/说明/空态文案不再使用标点符号，短语之间用空格分隔。
test('提示文本不使用标点符号，短语之间用空格分隔', () => {
  const hintClass = /(?:wbs-[a-z0-9-]*(?:hint|note|desc|empty|sub|pcard-sub|ask-hint)[a-z0-9-]*|wbs-settings-copy)/;
  const banned = /[，。；：、！？…（）「」『』“”‘’《》【】]/;
  const lines = injectSource.split('\n');
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    if (!hintClass.test(line)) continue;
    if (/^\s*['"]\./.test(line) && /\{/.test(line) && /\}/.test(line)) continue;
    const strRe = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g;
    let m;
    while ((m = strRe.exec(line))) {
      const text = m[0].slice(1, -1);
      if (!/[\u4e00-\u9fff]/.test(text)) continue;
      if (/^\s*(?:\.|#|margin|font|padding|color|display|line-height)/.test(text)) continue;
      if (text.length > 400) continue;
      if (banned.test(text)) violations.push(`L${i + 1}: ${text}`);
    }
  }
  assert.deepEqual(violations, [], '提示文本仍有标点符号：\n' + violations.slice(0, 6).join('\n'));
});

test('切换账号同步说明按需求改写，短语之间用空格且无标点', () => {
  const first = '每个会话单独选择是否同步 可以指定同步到哪些账号';
  const second = '切换账号需要复制已建立连接的会话文件';
  assert.ok(injectSource.includes("'" + first + "'"), '对话框说明应去掉标点');
  assert.ok(injectSource.includes("'" + second + "'"), '切换账号说明应改写为建立连接的会话文件');
  assert.doesNotMatch(en(first), /[\u4e00-\u9fff]/, '第一条说明必须有英文译文');
  assert.doesNotMatch(en(second), /[\u4e00-\u9fff]/, '第二条说明必须有英文译文');
});

test('注入层字符串文案不含中文标点且不用标点拼接', () => {
  const banned = /[，。；：、！？…「」『』“”‘’《》【】（）·]/;
  const dictStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const dictEnd = injectSource.indexOf('function wbsTranslateString', dictStart);
  assert.ok(dictStart > 0 && dictEnd > dictStart, '词典范围必须可定位');
  const lineStarts = [0];
  for (let k = 0; k < injectSource.length; k++) if (injectSource[k] === '\n') lineStarts.push(k + 1);
  const lineOf = (pos) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const isCss = (text) => /^\s*\.[a-z0-9-]+\s*\{|\.wbs-|@media|font-size|rgba\(/.test(text);
  const violations = [];
  let i = 0;
  let prev = '';
  while (i < injectSource.length) {
    const ch = injectSource[i];
    if (ch === '/' && injectSource[i + 1] === '/') {
      const nl = injectSource.indexOf('\n', i);
      i = nl < 0 ? injectSource.length : nl;
      continue;
    }
    if (ch === '/' && injectSource[i + 1] === '*') {
      const end = injectSource.indexOf('*/', i + 2);
      i = end < 0 ? injectSource.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      let out = '';
      while (j < injectSource.length) {
        const c = injectSource[j];
        if (c === '\\') { out += injectSource.slice(j, j + 2); j += 2; continue; }
        if (c === ch) break;
        out += c;
        j++;
      }
      const line = lineOf(i);
      if (!isCss(out)) {
        const inDict = i >= dictStart && i < dictEnd;
        const isKey = inDict && /^\s*:/.test(injectSource.slice(j + 1));
        if (isKey && banned.test(out)) violations.push(`L${line} 词典 key: ${out.slice(0, 60)}`);
        else if (/[\u4e00-\u9fff]/.test(out) && banned.test(out)) violations.push(`L${line}: ${out.slice(0, 80)}`);
        else if (!inDict && /[，。；：、！？（）·「」『』“”‘’《》【】]/.test(out)) violations.push(`L${line} 标点拼接: ${out.slice(0, 80)}`);
      }
      i = j + 1;
      prev = 'str';
      continue;
    }
    if (ch === '/') {
      const before = injectSource.slice(Math.max(0, i - 30), i).trimEnd();
      const last = before.slice(-1);
      if (!prev || /[=(,:;!&|?{}\[]|return$|typeof$|case$/.test(last)) {
        let j = i + 1;
        let inClass = false;
        while (j < injectSource.length) {
          const c = injectSource[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '\n') break;
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j++; break; }
          j++;
        }
        i = j;
        prev = 'regex';
        continue;
      }
    }
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  assert.deepEqual(violations, [], '注入层仍有带标点文案或标点拼接：\n' + violations.slice(0, 8).join('\n'));
});

// 提示文本排版门禁：字号下限 12px、行高下限 1.5，小字提示改用次级文字色。
test('提示文本排版：字号不低于 12px 行高不低于 1.5', () => {
  const hintSelector = /\.wbs-[a-z0-9-]*(?:hint|note|desc|empty|sub|pcard-sub|ask-hint)[a-z0-9-]*/;
  const ruleRe = /([^{}\n]*)\{([^{}]*)\}/g;
  const violations = [];
  const lines = injectSource.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('{') || !line.includes('}') || !line.includes('.wbs-')) continue;
    if (/\b(function|if\s*\(|for\s*\(|return\s|=>)\b/.test(line)) continue;
    let m;
    while ((m = ruleRe.exec(line))) {
      const sel = m[1];
      const body = m[2];
      if (!hintSelector.test(sel)) continue;
      const fsMatch = /font-size\s*:\s*([\d.]+)px/.exec(body);
      if (fsMatch && parseFloat(fsMatch[1]) < 12) violations.push(`${sel.trim().slice(0, 80)} 字号 ${fsMatch[1]}px`);
      const lhMatch = /line-height\s*:\s*(\d*\.?\d+)(?![\d.])/.exec(body);
      if (lhMatch && parseFloat(lhMatch[1]) < 1.5) violations.push(`${sel.trim().slice(0, 80)} 行高 ${lhMatch[1]}`);
    }
  }
  assert.deepEqual(violations, [], '提示文本排版不达标：\n' + violations.slice(0, 8).join('\n'));
});

test('错误占位模板不抢占已有整句，动态错误英文风格一致', () => {
  // 整句必须命中字面量条目，不能被更长的 '保存失败 {error}' 模板抢走。
  assert.equal(en('保存失败 请重试'), 'Save failed, please try again', '整句保存失败译文保持原样');
  assert.equal(en('保存失败 timeout'), 'Save failed timeout', '动态错误模板正常生效');
  assert.equal(en('操作失败 timeout'), 'Operation failed timeout');
  assert.equal(en('清理失败 timeout'), 'Cleanup failed timeout');
  assert.equal(en('读取失效同步记录失败 timeout'), 'Failed to load stale sync records timeout');
  assert.equal(en('读取清理范围失败 timeout'), 'Failed to load the cleanup scope timeout');
  // 同批模板不带解释性冒号，且递归翻译后的动态错误不中英混杂。
  const errorTemplates = Object.keys(sandbox.WBS_I18N_EN).filter((key) => key.includes('{error}'));
  assert.ok(errorTemplates.length >= 5, '新增 {error} 模板必须仍在词典中');
  for (const key of errorTemplates) {
    assert.doesNotMatch(sandbox.WBS_I18N_EN[key], /:/, `动态错误译文不带冒号：${key}`);
    assert.doesNotMatch(sandbox.WBS_I18N_EN[key], /[\u4e00-\u9fff]/, `动态错误译文无中文：${key}`);
  }
  const dynamic = en('保存失败 会话同步尚未完成 请稍后切换账号');
  assert.doesNotMatch(dynamic, /[\u4e00-\u9fff]/, '动态错误整句翻译后无中文残留');
  assert.equal(dynamic, 'Save failed Session sync is still in progress. Switch accounts after it finishes');
});

test('连接结果 toast 与暂存空态有完整英文译文', () => {
  const cases = [
    ['已连接 2 项 切换账号时会同步过去', 'Connected 2 items Sessions will sync on account switch'],
    ['有 2 项连接失败', 'Could not connect 2 items'],
    ['全部会话暂无暂存', 'No stashed prompts in any session'],
    ['当前会话暂无暂存 可切换到全部会话', 'No stashed prompts in this session. Switch to All sessions to see the rest'],
    ['切换暂存显示范围', 'Switch stash scope'],
  ];
  for (const [source, expected] of cases) {
    const translated = en(source);
    assert.equal(translated, expected, `英文译文匹配：${source}`);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `英文模式无中文残留：${source}`);
  }
  assert.ok(injectSource.includes("'全部会话暂无暂存'"), '暂存全量空态仍在词典中');
  assert.ok(injectSource.includes("'当前会话暂无暂存 可切换到全部会话'"), '暂存当前空态仍在词典中');
});
