'use strict';

// CDP transport for sandboxed Electron pages. Routes still pass through the
// daemon's existing authentication, validation and handlers; no CSP changes.
const http = require('node:http');
const crypto = require('node:crypto');
const BINDING = '__wbsLocalApiRequest';
// 与 daemon 的 MAX_READ_BODY_BYTES（256MB）保持一致：桥接层不能比服务端更早
// 拒绝合法请求，否则同一份 JSON 导入在 WorkDaddy 能成功、在 CodeDaddy 却报
// 「本地 API 请求无效」。超大导入仍推荐 upload-start 分片路径（单条 CDP 报文
// 还受传输层上限约束）。
const MAX_BYTES = 256 * 1024 * 1024;
// 普通请求的在途上限：本地接口正常在毫秒级返回，120 秒只用于兜住卡死的调用。
const REQUEST_TIMEOUT_MS = 120000;
// 会话导入的最终回包要等 daemon 完成解密、解压、落盘与写库；1GB 归档在这种
// 等待里远超普通请求口径，必须单独放宽，否则桥接层会先于服务端掐断自己。
const UPLOAD_WAIT_MS = 300000;
// 需要以流式（Blob 分片）上传的路由：这些路径的请求体可能有几十 MB，
// 一次性塞进 JSON 载荷会撞上 CDP 报文体积上限，也会把渲染进程内存顶爆。
const CHUNKED_UPLOAD_PATHS = ['/api/sessions/import', '/api/theme-video/upload'];
const isChunkedUploadPath = path => CHUNKED_UPLOAD_PATHS.some(p => path === p || path.startsWith(p + '?'));

function createRendererApiBridge({ token, port, send }) {
  let active = 0;
  const uploads = new Map();
  // 普通请求的在途句柄：页面取消（AbortSignal）时 daemon 侧必须一起中止，
  // 否则切页/取消导入后服务端还在读大文件。
  const inflight = new Map();
  function openRequest(path, method, contentType, size, timeoutMs) {
    let req;
    const result = new Promise((resolve, reject) => {
      req = http.request({hostname:'127.0.0.1',port:port(),path,method,
        headers:{'X-WorkDaddy-Token':token,'Content-Type':contentType,'Content-Length':size}}, res => {
        const chunks=[]; let received=0;
        res.on('data', chunk => {
          received+=chunk.length;
          if(received>MAX_BYTES) {res.destroy();reject(new Error('本地 API 响应过大'));}
          else chunks.push(chunk);
        });
        res.on('error',reject);
        res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString('base64'),
          contentType:String(res.headers['content-type'] || ''),count:Number(res.headers['x-workdaddy-count'] || 0)}));
      });
      req.setTimeout(timeoutMs || REQUEST_TIMEOUT_MS,()=>req.destroy(new Error('本地 API 请求超时')));
      req.on('error',reject);
    });
    result.catch(()=>{});
    return {req,result};
  }
  function closeUpload(id) {
    const upload=uploads.get(id);
    if(!upload)return;
    uploads.delete(id);clearTimeout(upload.timer);active--;
    upload.req.destroy();
  }
  return async function handleBinding(params) {
    if (params.name !== BINDING || !Number.isInteger(params.executionContextId)) return;
    let request;
    try { request = JSON.parse(params.payload); } catch (_) { return; }
    if (!request || typeof request.id !== 'string' || !/^[\w:-]{1,100}$/.test(request.id)) return;
    const supplied = Buffer.from(String(request.token || ''));
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return;
    const reply = value => send('Runtime.evaluate', {
      contextId: params.executionContextId,
      expression: 'window.__wbsApiBridgeReply && window.__wbsApiBridgeReply(' + JSON.stringify({id:request.id,...value}) + ')',
      returnByValue: false,
    }).catch(() => {}); // navigation destroys pending calls with their old context
    // 页面侧 AbortSignal 触发的取消：只中止对应请求，不产生回复
    //（页面已经 reject，回包也没人接收）。
    if (request.kind === 'cancel') {
      const key = String(request.targetId || '');
      const req = inflight.get(key);
      if (req) { inflight.delete(key); req.destroy(new Error('请求已取消')); }
      return;
    }
    if (['upload-chunk','upload-end','upload-cancel'].includes(request.kind)) {
      const upload=uploads.get(request.uploadId);
      if(!upload || upload.context!==params.executionContextId || upload.writing) {await reply({error:'上传任务不存在或正在处理'});return;}
      try {
        upload.writing=true;
        if(request.kind==='upload-cancel') {closeUpload(request.uploadId);await reply({status:204});return;}
        if(request.kind==='upload-end') {
          if(upload.offset!==upload.total)throw new Error('上传长度不匹配');
          // 分片已经发完，不再有数据活动；空闲计时必须停掉，否则服务端还在
          // 解压落盘时会被当成死连接销毁，大归档直接导入失败。
          clearTimeout(upload.timer);
          upload.req.end();
          const result=await upload.result;
          await reply(result);closeUpload(request.uploadId);return;
        }
        if(request.offset!==upload.offset || typeof request.body!=='string' || request.body.length>350000 ||
           !/^[A-Za-z0-9+/]*={0,2}$/.test(request.body))throw new Error('上传分片无效');
        const chunk=Buffer.from(request.body,'base64');
        if(!chunk.length || chunk.length>262144 || upload.offset+chunk.length>upload.total)throw new Error('上传分片过大');
        await new Promise((resolve,reject)=>upload.req.write(chunk,error=>error?reject(error):resolve()));
        upload.offset+=chunk.length;upload.writing=false;
        clearTimeout(upload.timer);upload.timer=setTimeout(()=>closeUpload(request.uploadId),120000);upload.timer.unref();
        await reply({status:204});
      } catch (_) {closeUpload(request.uploadId);await reply({error:'会话上传失败，请重新导入'});}
      return;
    }
    const path = request.path;
    const method = request.method || 'GET';
    const encoded = request.body == null ? '' : request.body;
    const contentType = request.contentType || 'application/json';
    const validEncoding = request.encoding == null || request.encoding === 'base64';
    const body = typeof encoded === 'string' ? Buffer.from(encoded, request.encoding === 'base64' ? 'base64' : 'utf8') : null;
    let url;
    try { url = new URL(path, 'http://127.0.0.1'); } catch (_) {}
    if (typeof path !== 'string' || !/^\/api\/[A-Za-z0-9_/-]+(?:\?[^#\r\n]*)?$/.test(path) ||
        !url || url.origin !== 'http://127.0.0.1' || !url.pathname.startsWith('/api/') ||
        !['GET','POST','DELETE'].includes(method) || !body || !validEncoding ||
        !['application/json','application/octet-stream'].includes(contentType) || encoded.length > MAX_BYTES * 1.4 || body.length > MAX_BYTES || active >= 32) {
      await reply({error:'本地 API 请求无效或过多'}); return;
    }
    if (request.kind==='upload-start') {
      if(!isChunkedUploadPath(path) || method!=='POST' || contentType!=='application/octet-stream' ||
         typeof request.uploadId!=='string' || !/^[\w:-]{1,100}$/.test(request.uploadId) || uploads.has(request.uploadId) ||
         !Number.isSafeInteger(request.totalBytes) || request.totalBytes<=0) {await reply({error:'上传请求无效'});return;}
      const opened=openRequest(path,method,contentType,request.totalBytes,UPLOAD_WAIT_MS);
      const upload={...opened,total:request.totalBytes,offset:0,writing:false,context:params.executionContextId};
      upload.timer=setTimeout(()=>closeUpload(request.uploadId),120000);upload.timer.unref();
      active++;uploads.set(request.uploadId,upload);
      await reply({status:204});return;
    }
    if(request.kind) {await reply({error:'请求类型无效'});return;}
    active++;
    const opened=openRequest(path,method,contentType,body.length);
    inflight.set(request.id, opened.req);
    try {
      opened.req.end(body);
      await reply(await opened.result);
    } catch (_) { await reply({error:'本地 API 请求失败'}); }
    finally { inflight.delete(request.id); active--; }
  };
}

function installRendererBridge(binding) {
  if (window.__wbsApiBridgeDispose) window.__wbsApiBridgeDispose();
  var pending = new Map(), serial = 0, prefix = crypto.randomUUID();
  // 本函数会被 toString 后注入渲染进程，等待上限必须写在函数体内。
  // 会话导入的收尾回包要等服务端解压落盘，按普通请求的 125 秒会误判超时。
  var UPLOAD_WAIT_MS = 300000;
  window.__wbsApiBridgeDispose = function () {
    pending.forEach(function (entry) { clearTimeout(entry.timer); entry.reject(new Error('面板已重新加载')); });
    pending.clear();
  };
  window.__wbsApiBridgeReply = function (reply) {
    var entry = pending.get(reply.id);
    if (!entry) return;
    pending.delete(reply.id); clearTimeout(entry.timer);
    if (reply.error) { entry.reject(new Error(reply.error)); return; }
    var bytes = Uint8Array.from(atob(reply.body || ''), function (ch) { return ch.charCodeAt(0); });
    var blob = new Blob([bytes], {type:reply.contentType || 'application/octet-stream'});
    entry.resolve({ok:reply.status >= 200 && reply.status < 300,
      json:function () { return blob.text().then(JSON.parse); }, blob:function () { return Promise.resolve(blob); },
      headers:{get:function (key) { return key.toLowerCase() === 'x-workdaddy-count' ? String(reply.count || 0) : null; }}});
  };
  function transmit(request, token, signal, waitMs) {
    return new Promise(function (resolve,reject) {
      var id=prefix+':'+(++serial);
      var timer=setTimeout(function(){pending.delete(id);reject(new Error('本地 API 请求超时'));},waitMs || 125000);
      pending.set(id,{resolve:resolve,reject:reject,timer:timer});
      if (signal) {
        var abort=function () {
          if (!pending.has(id)) return;
          pending.delete(id); clearTimeout(timer);
          // 通知 daemon 中止上游请求；页面侧立即失败，不等回复。
          try {window[binding](JSON.stringify({id:prefix+':cancel:'+(++serial),kind:'cancel',targetId:id,token:token}));}
          catch (_) {}
          reject(new Error('请求已取消'));
        };
        if (signal.aborted) { abort(); return; }
        try {signal.addEventListener('abort', abort, {once:true});} catch (_) {}
      }
      try {window[binding](JSON.stringify(Object.assign({},request,{id:id,token:token})));}
      catch (_) {pending.delete(id);clearTimeout(timer);reject(new Error('本地 API 尚未连接'));}
    });
  }
  // 注意：installRendererBridge 会被 toString() 后注入渲染进程，函数体不能引用
  // 模块作用域的变量（isChunkedUploadPath 等），白名单必须在函数内自己写。
  function bodyNeedsChunking(path, body) {
    if (!(body instanceof Blob)) return false;
    return path === '/api/sessions/import' ||
      path === '/api/theme-video/upload' || path.indexOf('/api/theme-video/upload?') === 0;
  }
  window.__wbsApiFetch = async function (path, options, token) {
    options=options || {};
    var body=options.body;
    var signal=options.signal;
    var contentType=options.headers && (options.headers['content-type'] || options.headers['Content-Type']);
    var request={path:path,method:options.method || 'GET',contentType:contentType};
    if(bodyNeedsChunking(path, body)) {
      var uploadId=prefix+':upload:'+(++serial);
      await transmit(Object.assign({},request,{kind:'upload-start',uploadId:uploadId,totalBytes:body.size}),token,signal);
      try {
        for(var offset=0;offset<body.size;offset+=262144) {
          var bytes=new Uint8Array(await body.slice(offset,offset+262144).arrayBuffer()),parts=[];
          for(var i=0;i<bytes.length;i+=16384)parts.push(String.fromCharCode.apply(null,bytes.subarray(i,i+16384)));
          await transmit({kind:'upload-chunk',uploadId:uploadId,offset:offset,body:btoa(parts.join(''))},token,signal);
        }
        return await transmit({kind:'upload-end',uploadId:uploadId},token,signal,UPLOAD_WAIT_MS);
      } catch(error) {transmit({kind:'upload-cancel',uploadId:uploadId},token).catch(function(){});throw error;}
    }
    return transmit(Object.assign({},request,{body:body}),token,signal);
  };
}

function rendererBridgeSource() { return '(' + installRendererBridge.toString() + ')(' + JSON.stringify(BINDING) + ');\n'; }
module.exports = { BINDING, createRendererApiBridge, rendererBridgeSource };
