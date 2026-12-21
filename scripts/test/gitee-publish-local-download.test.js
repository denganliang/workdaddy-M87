'use strict';

// downloadToFile 的分片并发与回退行为；不发真实网络请求，用本地 HTTP 服务模拟 GitHub 资产。

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { downloadToFile } = require('../gitee-publish-local.js');

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn('http://127.0.0.1:' + port + '/asset.bin');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-gitee-dl-'));
}

function rangeHandler(payload, seen) {
  return (req, res) => {
    const header = String(req.headers.range || '');
    const match = header.match(/^bytes=(\d+)-(\d+)$/);
    if (!match) {
      seen.push('full');
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), payload.length - 1);
    seen.push(start + '-' + end);
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Length': slice.length,
      'Content-Range': 'bytes ' + start + '-' + end + '/' + payload.length,
    });
    res.end(slice);
  };
}

test('downloadToFile 按 Range 分片并发下载并拼装成完整文件', async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  const seen = [];
  const dir = makeTempDir();
  const dest = path.join(dir, 'asset.bin');
  try {
    await withServer(rangeHandler(payload, seen), async (url) => {
      await downloadToFile(url, dest, fetch, {
        expectedSize: payload.length,
        connections: 4,
        minRangeBytes: 64 * 1024,
        retryDelayMs: 1,
      });
    });
    assert.deepEqual(fs.readFileSync(dest), payload);
    assert.ok(seen.length >= 4, '必须拆成多个 Range 请求，实际: ' + seen.join(','));
    assert.ok(seen.every((item) => item !== 'full'), '支持 Range 时不应退回整文件下载');
    assert.deepEqual(fs.readdirSync(dir), ['asset.bin'], '分片与临时文件必须清理干净');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadToFile 单个分片偶发 500 会重试并成功', async () => {
  const payload = Buffer.alloc(256 * 1024, 7);
  let failures = 0;
  const dir = makeTempDir();
  const dest = path.join(dir, 'asset.bin');
  try {
    await withServer((req, res) => {
      if (req.headers.range && failures === 0) {
        failures += 1;
        res.writeHead(500);
        res.end('boom');
        return;
      }
      rangeHandler(payload, [])(req, res);
    }, async (url) => {
      await downloadToFile(url, dest, fetch, {
        expectedSize: payload.length,
        connections: 2,
        minRangeBytes: 64 * 1024,
        retryDelayMs: 1,
      });
    });
    assert.ok(failures >= 1, '必须实际触发过一次分片失败');
    assert.deepEqual(fs.readFileSync(dest), payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('服务器不支持 Range 时回退整文件单连接下载', async () => {
  const payload = Buffer.alloc(128 * 1024, 3);
  const seen = [];
  const dir = makeTempDir();
  const dest = path.join(dir, 'asset.bin');
  try {
    await withServer((req, res) => {
      seen.push(String(req.headers.range || 'no-range'));
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
    }, async (url) => {
      await downloadToFile(url, dest, fetch, {
        expectedSize: payload.length,
        connections: 4,
        minRangeBytes: 32 * 1024,
        retryDelayMs: 1,
      });
    });
    assert.deepEqual(fs.readFileSync(dest), payload);
    assert.ok(seen.some((item) => item.startsWith('bytes=')), '必须先尝试 Range');
    assert.equal(seen[seen.length - 1], 'no-range', '回退请求不应再带 Range');
    assert.deepEqual(fs.readdirSync(dir), ['asset.bin']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
