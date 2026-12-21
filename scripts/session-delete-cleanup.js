'use strict';

// 删除会话时被占用的消息文件延迟清理队列。
//
// 客户端备份/索引服务会短暂锁住 projects/.../<id>.jsonl 或 workspace/sessions/<id>/，
// Windows 上 rm/rename 会直接抛 EBUSY/EPERM。删除接口不能让一次文件锁把整单事务
// 回滚（用户点了删除却永远失败），所以先把数据库行删掉，把没搬走/没删掉的会话 id
// 记进本队列，由后续定时重试清理残留文件。清理前先确认库里没有同 id 的会话，
// 避免误删后来恢复或同名导入的正文。

const fs = require('node:fs');
const path = require('node:path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const CLEANUP_FILE = 'session-delete-cleanup.json';
const CLEANUP_VERSION = 1;
const DEFAULT_RETRY_DELAY_MS = 30 * 1000;
const MAX_ENTRIES = 200;

function text(value) {
  return value == null ? '' : String(value).trim();
}

function validSessionId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 200 &&
    id !== '.' && id !== '..' && !/[\\/\x00-\x1f\x7f]/.test(id);
}

function createSessionDeleteCleanupQueue(options = {}) {
  const dataDir = text(options.dataDir);
  if (!dataDir) throw new Error('缺少清理队列数据目录');
  const file = path.join(dataDir, CLEANUP_FILE);
  const removeFiles = typeof options.removeFiles === 'function' ? options.removeFiles : null;
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs > 0
    ? Number(options.retryDelayMs)
    : DEFAULT_RETRY_DELAY_MS;

  let entries = [];
  let loaded = false;
  let timer = null;
  let flushing = null;
  const lastErrorLogged = new Map();

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.entries) ? parsed.entries : []);
      const seen = new Set();
      for (const item of list) {
        const rawId = item && typeof item === 'object' ? item.id : item;
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!validSessionId(id) || seen.has(id)) continue;
        seen.add(id);
        entries.push({ id, at: Number(item && typeof item === 'object' ? item.at : 0) || Date.now() });
      }
    } catch (error) {
      log('清理队列文件损坏 已忽略: ' + (error && error.message || error));
    }
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try { load(); }
    catch (error) { log('读取清理队列失败: ' + (error && error.message || error)); }
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      replaceFileWithRetry(file, JSON.stringify({ version: CLEANUP_VERSION, entries }, null, 2), 0o600);
    } catch (error) {
      // 落盘失败不能让删除失败：保留内存条目，本进程定时器仍会重试。
      log('写入清理队列失败（本次进程仍会重试）: ' + (error && error.message || error));
    }
  }

  function scheduleRetry(delay = retryDelayMs) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch((error) => log('重试清理残留会话文件失败: ' + (error && error.message || error)));
    }, delay);
    if (timer.unref) timer.unref();
  }

  function enqueue(id) {
    ensureLoaded();
    const value = text(id);
    if (!validSessionId(value)) return false;
    if (entries.some((entry) => entry.id === value)) return false;
    entries.push({ id: value, at: Date.now() });
    while (entries.length > MAX_ENTRIES) entries.shift();
    save();
    scheduleRetry();
    return true;
  }

  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      ensureLoaded();
      if (!entries.length) return { cleaned: 0, remaining: 0 };
      const snapshot = entries.slice();
      const dropped = new Set();
      let cleaned = 0;
      for (const entry of snapshot) {
        const id = entry.id;
        let alive = false;
        let checkFailed = false;
        try {
          alive = isAlive ? !!(await isAlive(id)) : false;
        } catch (_) {
          // 查询失败不能当成会话已不存在，保留条目下次再试。
          checkFailed = true;
        }
        if (checkFailed) {
          const message = '无法确认会话是否仍存在';
          if (lastErrorLogged.get(id) !== message) {
            lastErrorLogged.set(id, message);
            log('残留会话检查失败 ' + id + ' 稍后重试');
          }
          continue;
        }
        if (alive) {
          // 会话仍存在（例如从回收站恢复或同名导入），放弃清理这一项。
          dropped.add(entry);
          continue;
        }
        try {
          if (removeFiles) await removeFiles(id);
          dropped.add(entry);
          cleaned += 1;
          lastErrorLogged.delete(id);
          log('已清理残留会话文件 ' + id);
        } catch (error) {
          const message = String(error && error.message || error);
          if (lastErrorLogged.get(id) !== message) {
            lastErrorLogged.set(id, message);
            log('残留会话文件仍无法清理 ' + id + ' 稍后重试: ' + message);
          }
        }
      }
      if (dropped.size) {
        entries = entries.filter((entry) => !dropped.has(entry));
        save();
      }
      if (entries.length) scheduleRetry();
      return { cleaned, remaining: entries.length };
    })();
    try { return await flushing; }
    finally { flushing = null; }
  }

  return {
    enqueue,
    flush,
    start() {
      ensureLoaded();
      if (entries.length) return flush();
      return Promise.resolve({ cleaned: 0, remaining: 0 });
    },
    pendingIds() {
      ensureLoaded();
      return entries.map((entry) => entry.id);
    },
    stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

module.exports = {
  CLEANUP_FILE,
  createSessionDeleteCleanupQueue,
};
