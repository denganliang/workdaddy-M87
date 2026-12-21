'use strict';

// CodeBuddy 空窗口会生成 ~/CodeBuddy/<时间戳>-<随机码> 工作区；
// 启动器必须优先带上上次真正打开过的项目文件夹。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  decodeFolderUri,
  isTempCodeBuddyWorkspace,
  pickLaunchWorkspace,
  getCodeBuddyLaunchWorkspaceArgs,
} = require('../codebuddy-launch-workspace.js');

test('识别 CodeBuddy 空窗口生成的临时工作区', () => {
  assert.equal(isTempCodeBuddyWorkspace('C:\\Users\\u\\CodeBuddy\\20261211075919-3elex7cj'), true);
  assert.equal(isTempCodeBuddyWorkspace('C:\\Users\\u\\CodeBuddy\\20261211075919-3ELEX7CJ'), true);
  assert.equal(isTempCodeBuddyWorkspace('C:\\Users\\u\\CodeBuddy\\Claw'), false);
  assert.equal(isTempCodeBuddyWorkspace('E:\\TraeDaddy'), false);
});

test('folderUri 解码失败时返回空串而不是抛错', () => {
  assert.equal(decodeFolderUri('file:///e%3A/TraeDaddy'), 'e:/TraeDaddy');
  assert.equal(decodeFolderUri('https://example.com'), '');
  assert.equal(decodeFolderUri('file:///%E0%A4%A'), '');
});

test('取最近一个真实存在的项目文件夹 跳过临时工作区和已删除目录', () => {
  const storage = {
    backupWorkspaces: {
      folders: [
        { folderUri: 'file:///c%3A/Users/u/CodeBuddy/20261210221153-k2z967jy' },
        { folderUri: 'file:///e%3A/WorkDaddy' },
        { folderUri: 'file:///c%3A/Users/u/CodeBuddy/20261211075919-3elex7cj' },
        { folderUri: 'file:///e%3A/TraeDaddy' },
      ],
    },
  };
  assert.equal(pickLaunchWorkspace(storage, () => true), 'e:/TraeDaddy', '最新的真实项目优先');
  assert.equal(pickLaunchWorkspace(storage, (p) => p === 'e:/WorkDaddy'), 'e:/WorkDaddy', '最后一个已删除时回退');
  assert.equal(pickLaunchWorkspace({ backupWorkspaces: { folders: [] } }, () => true), '', '没有候选时返回空');
});

test('三端启动脚本都带上次项目，四个产品包共用同一构建清单', () => {
  const root = path.join(__dirname, '..', '..');
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  const profiles = require('../profiles.js');
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('codebuddy-launch-workspace.js'), '新模块必须进入四个包的运行清单');
  assert.match(read('scripts/win-launcher.js'), /getCodeBuddyLaunchWorkspaceArgs\(PROFILE\.userDataRoot/, 'Windows 启动器接上新模块');
  const macApp = read('scripts/macos-app-shell/launcher');
  assert.match(macApp, /codebuddy-launch-workspace\.js/, 'macOS 应用壳接上新模块');
  assert.match(macApp, /--platform=darwin/, 'macOS 传 darwin');
  assert.match(read('scripts/relaunch-with-cdp.sh'), /--platform=darwin/, 'macOS 命令行启动同样处理');
  assert.match(read('scripts/relaunch-with-cdp-linux.sh'), /--platform=linux/, 'Linux 启动脚本同样处理');
  const products = Object.keys(profiles.BUILD_PRODUCTS || {});
  assert.deepEqual(products.sort(), ['codebuddy-cn', 'codebuddy-intl', 'workbuddy-ai', 'workbuddy-cn'], '四个产品包都要覆盖');
});

test('读取 userData 下的窗口备份，拼出启动参数', () => {
  const { pathToFileURL } = require('node:url');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-launch-ws-'));
  try {
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const storage = {
      backupWorkspaces: {
        folders: [
          { folderUri: pathToFileURL(path.join(root, 'CodeBuddy', '20261211075919-3elex7cj')).href },
          { folderUri: pathToFileURL(project).href },
        ],
      },
    };
    const globalStorage = path.join(root, 'User', 'globalStorage');
    fs.mkdirSync(globalStorage, { recursive: true });
    fs.writeFileSync(path.join(globalStorage, 'storage.json'), JSON.stringify(storage));
    assert.deepEqual(getCodeBuddyLaunchWorkspaceArgs(root, 'win32'), [project.replace(/\\/g, '/')]);
    assert.deepEqual(getCodeBuddyLaunchWorkspaceArgs(root, 'darwin'), [project.replace(/\\/g, '/')], 'macOS 同样带上次项目');
    assert.deepEqual(getCodeBuddyLaunchWorkspaceArgs(root, 'linux'), [project.replace(/\\/g, '/')], 'Linux 同样带上次项目');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
