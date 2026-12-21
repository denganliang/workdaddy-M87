'use strict';

// macOS 托管 runner 容量不足时，作业未取得 runner 即被取消。
// 自动重试只能针对「从未启动」的 macOS 作业，真实失败与其他作业失败都不允许触发重跑。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { decideRerun, isUnacquiredFailure, DEFAULT_MAX_ATTEMPTS } = require('../ci-rerun-macos.js');

const root = path.join(__dirname, '..', '..');
const rerunWorkflow = fs
  .readFileSync(path.join(root, '.github/workflows/macos-rerun.yml'), 'utf8')
  .replace(/\r\n/g, '\n');

function otherJobs() {
  return [
    {
      name: 'Verify syntax, version and tests',
      conclusion: 'success',
      runner_id: 1,
      runner_name: 'GitHub Actions 1000000001',
      steps: [{ name: 'Checkout' }],
    },
    {
      name: 'Plan release',
      conclusion: 'success',
      runner_id: 1,
      runner_name: 'GitHub Actions 1000000002',
      steps: [{ name: 'Checkout' }],
    },
    {
      name: 'Build Linux packages (amd64)',
      conclusion: 'success',
      runner_id: 1,
      runner_name: 'GitHub Actions 1000000003',
      steps: [{ name: 'Checkout' }],
    },
    {
      name: 'Build and publish',
      conclusion: 'skipped',
      runner_id: 0,
      runner_name: '',
      steps: [],
    },
  ];
}

function unacquiredMacJob() {
  return {
    name: 'Build macOS dmg packages',
    conclusion: 'cancelled',
    runner_id: 0,
    runner_name: '',
    steps: [],
  };
}

test('macOS 作业未取得 runner 被取消时只重跑失败作业', () => {
  const decision = decideRerun({
    attempt: 1,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    jobs: [...otherJobs(), unacquiredMacJob()],
  });
  assert.equal(decision.rerun, true, decision.reason);
  assert.match(decision.reason, /Build macOS dmg packages/);
});

test('macOS 作业执行过步骤或真实失败时不自动重跑', () => {
  const ranThenFailed = {
    ...unacquiredMacJob(),
    conclusion: 'failure',
    runner_id: 42,
    runner_name: 'GitHub Actions 1000000004',
    steps: [{ name: 'Checkout' }],
  };
  assert.equal(decideRerun({ attempt: 1, jobs: [...otherJobs(), ranThenFailed] }).rerun, false);
  const acquiredCancelled = {
    ...unacquiredMacJob(),
    runner_id: 42,
    runner_name: 'GitHub Actions 1000000004',
    steps: [{ name: 'Checkout' }],
  };
  assert.equal(decideRerun({ attempt: 1, jobs: [...otherJobs(), acquiredCancelled] }).rerun, false);
});

test('其他作业失败或超过最大重试次数时不重跑', () => {
  const siblingBroken = otherJobs();
  siblingBroken[2] = { ...siblingBroken[2], conclusion: 'failure' };
  assert.equal(decideRerun({ attempt: 1, jobs: [...siblingBroken, unacquiredMacJob()] }).rerun, false);
  assert.equal(decideRerun({ attempt: 4, jobs: [...otherJobs(), unacquiredMacJob()] }).rerun, false);
  assert.equal(decideRerun({ attempt: 3, jobs: [...otherJobs(), unacquiredMacJob()] }).rerun, true);
  assert.equal(decideRerun({ attempt: 1, jobs: otherJobs() }).rerun, false);
});

test('未取得 runner 的判定要求 runner_id=0、无 runner 名且无执行步骤', () => {
  assert.equal(isUnacquiredFailure(unacquiredMacJob()), true);
  assert.equal(isUnacquiredFailure({ ...unacquiredMacJob(), runner_id: 7 }), false);
  assert.equal(isUnacquiredFailure({ ...unacquiredMacJob(), runner_name: 'x' }), false);
  assert.equal(isUnacquiredFailure({ ...unacquiredMacJob(), steps: [{ name: 'Set up job' }] }), false);
  assert.equal(isUnacquiredFailure({ ...unacquiredMacJob(), conclusion: 'success' }), false);
});

test('自动重试工作流只在 Release 失败且由推送触发时运行，并具备 actions: write', () => {
  assert.match(rerunWorkflow, /workflows: \["Release"\]/);
  assert.match(rerunWorkflow, /types: \[completed\]/);
  assert.match(rerunWorkflow, /actions: write/);
  assert.match(rerunWorkflow, /github\.event\.workflow_run\.event == 'push'/);
  assert.match(rerunWorkflow, /github\.event\.workflow_run\.conclusion == 'failure'/);
  assert.match(rerunWorkflow, /node scripts\/ci-rerun-macos\.js/);
  assert.match(rerunWorkflow, /RUN_ID: \$\{\{ github\.event\.workflow_run\.id \}\}/);
});
