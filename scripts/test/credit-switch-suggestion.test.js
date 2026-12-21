'use strict';

// 积分不足切换建议与智能轮换都已整体删除。
//
// 删掉的是两条「自动/建议切换账号」链路：账号设置里的开关、悬浮提示条、
// 会话结束后的轮询与样式、工具栏智能轮换开关、轮换候选接口与两个候选计算模块；
// 「积分不足」健康徽标必须原样保留。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');
const daemonSource = read('scripts/daemon.js');
const profiles = require('../profiles.js');

test('面板里不再有积分不足切换建议的开关与提示条', () => {
  assert.doesNotMatch(injectSource, /data-rotation-reminder/, '账号设置里的开关已删除');
  assert.doesNotMatch(injectSource, /rotationReminderEnabled|rotationReminderKey/, '开关读写已删除');
  assert.doesNotMatch(injectSource, /showRotationNotice|closeRotationNotice/, '提示条生成与销毁已删除');
  assert.doesNotMatch(injectSource, /wbs-credit-rotation|wbs-fab-credit-alert/, '提示条样式已删除');
  assert.doesNotMatch(injectSource, /api\('\/api\/credit-rotation'/, '面板不再请求切换建议接口');
  assert.doesNotMatch(injectSource, /state\.rotationNotice/, '提示条状态已删除');
});

test('积分不足徽标保留，阈值与文案不变', () => {
  const start = injectSource.indexOf('function accountHealth(a) {');
  assert.ok(start > 0, '找不到账号健康判定');
  const body = injectSource.slice(start, start + 2400);
  assert.match(body, /label: creditLow \? '积分不足' : '模型限流'/, '积分不足徽标必须保留');
  assert.match(body, /a\.credits < 100/, '积分不足阈值不变');
  assert.match(body, /creditsStale !== true/, '积分缓存过期时不能误报积分不足');
});

test('面板里不再有智能轮换的开关、样式与轮换请求', () => {
  assert.doesNotMatch(injectSource, /smartRotation|SmartRotation/, '轮换状态与函数已删除');
  assert.doesNotMatch(injectSource, /data-act="smart-rotation"|wbs-smart-rotation/, '工具栏开关与样式已删除');
  assert.doesNotMatch(injectSource, /智能轮换/, '文案与提示已删除');
  assert.doesNotMatch(injectSource, /\/api\/accounts\/rotation-plan/, '面板不再请求轮换候选接口');
  assert.doesNotMatch(injectSource, /checkCreditRotationAfterSession|maybeSmartRotate/, '会话结束与积分刷新不再触发轮换');
});

test('自动续跑不再被轮换抑制：积分不足也照常发送', () => {
  assert.doesNotMatch(injectSource, /__wbsSmartRotationSuppressAutoContinue/, '抑制标记已彻底删除');
  assert.doesNotMatch(injectSource, /smart-rotation-suppress/, '抑制分支与日志已删除');
});

test('daemon 不再有轮换接口，候选计算模块已从仓库删除', () => {
  assert.doesNotMatch(daemonSource, /\/api\/accounts\/rotation-plan/, '轮换候选接口已删除');
  assert.doesNotMatch(daemonSource, /\/api\/credit-rotation/, '轮换建议接口已删除');
  assert.doesNotMatch(daemonSource, /require\('\.\/(rotation-plan|credit-rotation)\.js'\)/, '不再加载候选计算模块');
  assert.doesNotMatch(daemonSource, /refreshCreditRotationAccounts|selectRotationCandidate/, '轮换辅助函数已删除');
  for (const name of ['scripts/rotation-plan.js', 'scripts/credit-rotation.js']) {
    assert.equal(fs.existsSync(path.join(root, name)), false, `${name} 必须从仓库删除`);
  }
});

test('构建面同步：清单、打包脚本与发布校验都不再引用轮换模块', () => {
  for (const name of ['rotation-plan.js', 'credit-rotation.js']) {
    assert.equal(profiles.BUILD_RUNTIME_FILES.includes(name), false, `BUILD_RUNTIME_FILES 不再带 ${name}`);
  }
  assert.doesNotMatch(read('scripts/check-build-matrix.js'), /rotation-plan\.js/, '构建矩阵守卫不再要求轮换模块');
  assert.doesNotMatch(read('scripts/build-mac-dmg.sh'), /credit-rotation\.js/, 'macOS 壳不再给轮换模块设权限');
  assert.doesNotMatch(read('.github/workflows/release-windows.yml'), /rotation-plan\.js/, '便携包校验不再要求轮换模块');
});
