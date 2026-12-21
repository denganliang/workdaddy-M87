'use strict';

// 模型额度悬浮条的 token 换算比要取账号当日该模型的实际累加，而不是当前会话记账。
// 锁定四件事：按账号过滤扫描、按归一名累加（别名合并）、同一账号同一天走缓存、
// 读取失败降级为空表让展示层只给积分。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function dayTokensModule(state) {
  const start = daemonSource.indexOf('const MODEL_QUOTA_DAY_TOKENS_TTL_MS =');
  const end = daemonSource.indexOf('async function resolveModelQuotaForCurrentAccount()', start);
  assert.ok(start > 0 && end > start, '守护进程必须保留当日 token 累加函数');
  const sandbox = {
    Date, Math, Number, String, Array, Object, Map, Promise,
    log: () => {},
    DATA_DIR: 'data',
    PROFILE: { dataRoot: 'root' },
    path,
    listAccounts: () => [],
    codeBuddyFiles: null,
    codeBuddyForeignOwnerIds: () => [],
    sqliteQuery: async () => [],
    tokenOwnerPeriods: async () => null,
    tokenRequestOwners: async () => null,
    tokenLineageOwners: () => null,
    scanTokenStatsCached: async (root, options) => {
      state.calls = (state.calls || 0) + 1;
      state.lastOptions = options;
      return { models: state.models || [] };
    },
    modelQuotaMatchKey: (value) => String(value === undefined || value === null ? '' : value)
      .toLowerCase().replace(/[^a-z0-9]+/g, ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return sandbox;
}

test('当日 token 按账号过滤扫描，并按归一名累加模型别名', async () => {
  const state = {
    models: [
      { model: 'DeepSeek-V4.1-Flash', total: 300 },
      { model: 'deepseek-v4.1-flash', total: 200 },
      { model: 'hy4flash-free', total: 50 },
      { model: '', total: 999 },
    ],
  };
  const s = dayTokensModule(state);
  const byKey = await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  assert.equal(state.lastOptions.account, 'uid-a', '按当前账号过滤，不把别的账号 token 算进来');
  assert.equal(state.lastOptions.days, 1, '只取当日');
  assert.equal(byKey.get('deepseekv41flash'), 500, '大小写与连字符归一后合并到同一模型');
  assert.equal(byKey.get('hy4flashfree'), 50);
  assert.equal(byKey.has(''), false, '没有模型名的记录不归属');
});

test('同一账号同一天走缓存，换账号或换天重扫', async () => {
  const state = { models: [{ model: 'm', total: 10 }] };
  const s = dayTokensModule(state);
  await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  assert.equal(state.calls, 1, '同账号同天命中缓存');
  await s.modelQuotaDayTokenTotals('uid-b', '2026-12-15');
  assert.equal(state.calls, 2, '换账号重扫');
  await s.modelQuotaDayTokenTotals('uid-b', '2026-12-16');
  assert.equal(state.calls, 3, '换天重扫');
});

test('读不到模型数据时降级为空表，不中断额度接口，也不编 token 累加', async () => {
  const state = { models: null };
  const s = dayTokensModule(state);
  const byKey = await s.modelQuotaDayTokenTotals('uid-a', '2026-12-15');
  assert.equal(byKey.size, 0, '读不到数据返回空表，展示层据此只给积分');
});
