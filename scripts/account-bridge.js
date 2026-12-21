'use strict';

// 账号池互通：四个产品各自在 <dataDir>/accounts/<uid>.info 保存登录备份，
// uid 是同一套官方账号标识。这里只做两件事：
//   1. 只读扫描其他产品的账号备份，返回 identity 字段（不含 token）；
//   2. 把某一份备份原子复制进本产品的账号池，后续切换仍走官方原生流程。
//
// 不复制、不解析、不记录 accessToken / refreshToken 明文：整份文件按字节复制，
// 解密只发生在调用方传入的 decrypt 里，用于读取昵称与到期时间。

const fs = require('node:fs');
const path = require('node:path');
const { accountIdentity } = require('./account-identity');
const { normalizeTimestamp } = require('./token-refresh.js');

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// 国内版（cn）与国际版（intl）是两套官方登录体系：token 签发域不同，
// 备份既不能在本产品刷新，也不能用于切换。账号池互通只允许同区域产品之间进行；
// regionOf 缺省时保持旧行为，便于只关心文件读写的调用方复用。
function profileRegion(regionOf, profileId) {
  if (typeof regionOf !== 'function') return '';
  try { return String(regionOf(profileId) || ''); } catch (_) { return ''; }
}

function isCrossRegion(regionOf, currentProfileId, otherProfileId) {
  const current = profileRegion(regionOf, currentProfileId);
  const other = profileRegion(regionOf, otherProfileId);
  return !!(current && other && current !== other);
}

function accountDir(dataDir) {
  return path.join(dataDir, 'accounts');
}

/** 已解密会话里是否带着可用的登录凭据；只读字段，不发网络请求。 */
function credentialUsable(session, uid) {
  const acct = session && session.account;
  if (!acct || accountIdentity(acct) !== uid) return false;
  const auth = session.auth && typeof session.auth === 'object' ? session.auth : null;
  if (!auth) return false;
  return Boolean(auth.accessToken || auth.access_token || auth.refreshToken || auth.refresh_token);
}

function sessionFromContent(content, decrypt) {
  if (!content) return null;
  let parsed;
  try { parsed = JSON.parse(content.toString('utf8')); } catch (_) { return null; }
  if (typeof decrypt !== 'function') return parsed;
  try { return decrypt(parsed); } catch (_) { return parsed; }
}

function sessionFreshness(session) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
  return {
    lastRefresh: normalizeTimestamp(auth.lastRefreshTime) || 0,
    expiresAt: normalizeTimestamp(auth.expiresAt) || 0,
  };
}

/** 源备份必须比本产品已过期备份更新，避免用更旧的凭据覆盖。 */
function sourceIsFresher(sourceSession, localSession) {
  if (!localSession) return true;
  const source = sessionFreshness(sourceSession);
  const local = sessionFreshness(localSession);
  if (source.lastRefresh && local.lastRefresh) return source.lastRefresh > local.lastRefresh;
  if (source.expiresAt && local.expiresAt) return source.expiresAt > local.expiresAt;
  return true;
}

/**
 * 覆盖同步的前置校验：源凭据可用、未过期、内容与本产品不同且比本产品这份更新。
 * 避免把同一份死凭据或更旧的快照写回去改掉文件签名，让「已被服务端拒绝」的标记失效。
 */
function canReplaceWithSource(sourceContent, targetFile, id, options = {}) {
  const sourceSession = sessionFromContent(sourceContent, options.decrypt);
  if (!sourceSession) return false;
  const sourceAuth = sourceSession.auth && typeof sourceSession.auth === 'object' ? sourceSession.auth : {};
  const sourceExpiresAt = normalizeTimestamp(sourceAuth.expiresAt) || 0;
  const now = Number(options.now) || Date.now();
  if (sourceExpiresAt > 0 && sourceExpiresAt <= now) return false;
  if (!credentialUsable(sourceSession, id)) return false;
  let targetContent = null;
  try { targetContent = fs.readFileSync(targetFile); } catch (_) {}
  if (targetContent && Buffer.compare(targetContent, sourceContent) === 0) return false;
  // 本产品这份已被服务端拒绝时，源副本即使更旧也可能是唯一还活着的那条链，
  // 允许覆盖，由调用方随后的换发验证；其余情况仍要求源更新，避免把好的换坏。
  if (options.allowOlderSource === true) return true;
  return sourceIsFresher(sourceSession, sessionFromContent(targetContent, options.decrypt));
}

/** 只读判断：本产品这个账号能否用源产品当前备份覆盖同步（不发网络请求、不写文件）。 */
function canSyncBridgeAccount(options = {}) {
  const { uid, sourceProfile, currentProfileId, dataDirOf } = options;
  const id = String(uid || '');
  if (!UID_RE.test(id) || !sourceProfile || !currentProfileId || sourceProfile === currentProfileId) return false;
  if (typeof dataDirOf !== 'function') return false;
  if (isCrossRegion(options.regionOf, currentProfileId, sourceProfile)) return false;
  let content;
  try { content = fs.readFileSync(path.join(accountDir(dataDirOf(sourceProfile)), id + '.info')); } catch (_) { return false; }
  const targetFile = path.join(accountDir(dataDirOf(currentProfileId)), id + '.info');
  try { return canReplaceWithSource(content, targetFile, id, options); } catch (_) { return false; }
}

function readBridgeAccount(file, uid, sourceProfile, decrypt, text) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
  let session = raw;
  if (typeof decrypt === 'function') {
    try { session = decrypt(raw); } catch (_) { return null; }
  }
  const acct = session && session.account;
  // 备份文件名使用账号身份（企业号为 wdent_*），account.uid 是官方原始 uid；
  // 必须按身份比较，否则企业账号会被当成“标识不匹配”静默跳过。
  if (!acct || accountIdentity(acct) !== uid) return null;
  const auth = session.auth && typeof session.auth === 'object' ? session.auth : {};
  const expiresAt = Number(auth.expiresAt) || 0;
  const rawNickname = acct.nickname;
  const nickname = typeof text === 'function'
    ? (text(rawNickname) || '')
    : (typeof rawNickname === 'string' ? rawNickname : '');
  return {
    uid,
    sourceProfile,
    nickname,
    uinTail: String(acct.uin || '').slice(-4),
    expiresAt,
    usable: credentialUsable(session, uid),
  };
}

/**
 * 列出其他产品里已登录过的账号。
 * options: { currentProfileId, profileIds, dataDirOf, decrypt, text, now }
 * 返回 { accounts, errors }；accounts 按 uid 去重，优先未过期且到期最晚的一份。
 */
function listBridgeAccounts(options = {}) {
  const { currentProfileId, profileIds, dataDirOf, decrypt, text } = options;
  const now = Number(options.now) || Date.now();
  if (!currentProfileId || !Array.isArray(profileIds) || typeof dataDirOf !== 'function') {
    throw new Error('账号互通扫描缺少必要参数');
  }
  const byUid = new Map();
  const errors = [];
  for (const profileId of profileIds) {
    if (!profileId || profileId === currentProfileId) continue;
    // 跨区账号不可用：不列出来，用户就不会导入一份永远登录不上的备份。
    if (isCrossRegion(options.regionOf, currentProfileId, profileId)) continue;
    const dir = accountDir(dataDirOf(profileId));
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (!name.endsWith('.info')) continue;
      const uid = name.slice(0, -'.info'.length);
      if (!UID_RE.test(uid)) continue;
      let item;
      try { item = readBridgeAccount(path.join(dir, name), uid, profileId, decrypt, text); }
      catch (error) { errors.push({ profileId, uid, error: error.message }); continue; }
      if (!item) continue;
      item.expired = item.expiresAt > 0 ? item.expiresAt <= now : false;
      const previous = byUid.get(uid);
      const better = !previous
        || (previous.expired && !item.expired)
        || (previous.expired === item.expired && item.expiresAt > previous.expiresAt);
      if (better) byUid.set(uid, item);
    }
  }
  const accounts = [...byUid.values()].sort((a, b) => {
    if (a.expired !== b.expired) return a.expired ? 1 : -1;
    return b.expiresAt - a.expiresAt;
  });
  return { accounts, errors };
}

/**
 * 把另一产品的账号备份复制进本产品账号池，并用官方刷新接口当场换发一份属于本产品
 * 的凭据（options.separate）。这是四个产品能同时保住同一批账号的关键：
 * 复制过来的是一份快照，只有当本产品用自己的身份换发过一次，它才拥有独立的
 * refresh token 链，之后的每日保活互不影响；不换发就会一直和源产品共用同一条链，
 * 谁先刷新谁把对方刷成过期。
 *
 * 目标已存在时默认不覆盖：本产品可能已经有一份更新过的 token，覆盖会让登录态倒退。
 * options.overwrite（只给「本产品这份已过期/已被服务端拒绝」的自愈与手动同步路径用）
 * 允许用另一产品的备份覆盖，并同样立刻换发；覆盖前还会核对源凭据可用、未过期、
 * 比本产品这份更新且字节不同，避免把同一份死凭据或更旧的快照写回去。
 * 不换发就会带着一份死凭据继续留在账号池里。
 *
 * 换发失败时保留已导入的文件并回报状态，由界面提示重新登录。
 *
 * 返回 { uid, sourceProfile, imported, updated, alreadyPresent, separated, separateError }。
 * separateError: '' | 'refresh-failed' | 'refresh-threw'
 */
async function importBridgeAccount(options = {}) {
  const { uid, sourceProfile, currentProfileId, dataDirOf } = options;
  const id = String(uid || '');
  if (!UID_RE.test(id)) throw new Error('账号标识无效');
  if (!sourceProfile || !currentProfileId || sourceProfile === currentProfileId) throw new Error('源产品无效');
  // 直接调用导入接口时也要拦一次：跨区备份写进本产品账号池只会多一个切不过去的账号。
  if (isCrossRegion(options.regionOf, currentProfileId, sourceProfile)) {
    throw new Error('仅支持同区域账号互通 国内版与国际版的登录互不通用');
  }
  if (typeof dataDirOf !== 'function') throw new Error('账号互通导入缺少数据目录解析');
  const sourceFile = path.join(accountDir(dataDirOf(sourceProfile)), id + '.info');
  let content;
  try { content = fs.readFileSync(sourceFile); } catch (_) { throw new Error('源账号备份不存在'); }
  let parsed;
  try { parsed = JSON.parse(content.toString('utf8')); } catch (_) { throw new Error('源账号备份不是有效 JSON'); }
  const account = parsed && (parsed.account || parsed);
  if (!account || accountIdentity(account) !== id) throw new Error('源账号备份标识不匹配');
  const targetDir = accountDir(dataDirOf(currentProfileId));
  const targetFile = path.join(targetDir, id + '.info');
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  let updated = false;
  if (fs.existsSync(targetFile)) {
    if (options.overwrite !== true) {
      return { uid: id, sourceProfile, imported: false, updated: false, alreadyPresent: true, separated: false, separateError: '' };
    }
    // 覆盖只给本产品这份已失效的自愈/手动同步路径用：仍要求源凭据可用、未过期、
    // 比本产品这份更新且内容确实不同，避免把同一份死凭据或更旧的快照写回去
    // 改动文件签名，让「已被服务端拒绝」的标记被意外清掉。
    if (!canReplaceWithSource(content, targetFile, id, options)) {
      return { uid: id, sourceProfile, imported: false, updated: false, alreadyPresent: true, separated: false, separateError: '' };
    }
    updated = true;
  }
  const temp = targetFile + '.tmp';
  fs.writeFileSync(temp, content, { mode: 0o600 });
  fs.renameSync(temp, targetFile);
  try { fs.chmodSync(targetFile, 0o600); } catch (_) {}
  let separated = false;
  let separateError = '';
  if (typeof options.separate === 'function') {
    try {
      separated = (await options.separate(id)) === true;
    } catch (_) {
      separateError = 'refresh-threw';
    }
    if (!separated && !separateError) separateError = 'refresh-failed';
  }
  return { uid: id, sourceProfile, imported: true, updated, alreadyPresent: false, separated, separateError };
}

/**
 * 本地判断一份备份能不能直接用：只读文件，不发任何网络请求。
 * 只有凭据读不出来（加密信封取不到钥、缺 token）才算不可用；accessToken 是否临期
 * 交给切换时官方宿主自己续期，这里不下结论。
 */
function localCredentialUsable(dataDir, uid, decrypt) {
  const id = String(uid || '');
  if (!UID_RE.test(id)) return false;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(path.join(accountDir(dataDir), id + '.info'), 'utf8')); }
  catch (_) { return false; }
  let session = raw;
  if (typeof decrypt === 'function') {
    try { session = decrypt(raw); } catch (_) { return false; }
  }
  return credentialUsable(session, id);
}

/** 本产品账号池里已有的 uid 集合，用于给面板标注「已在本产品」。 */
function listLocalAccountIds(dataDir) {
  let names;
  try { names = fs.readdirSync(accountDir(dataDir)); } catch (_) { return []; }
  return names
    .filter((name) => name.endsWith('.info'))
    .map((name) => name.slice(0, -'.info'.length))
    .filter((uid) => UID_RE.test(uid));
}

/**
 * 一键导入：把其他产品里本产品还没有的账号依次复制进来并换发凭据；本产品已有但
 * 已过期（options.localExpired 返回 true）且源产品这份未过期的账号也会覆盖同步。
 *
 * 与单个导入完全相同的安全边界：已存在不覆盖、按字节复制、换发只走官方刷新接口。
 * 顺序执行而不是并发，避免同时向官方刷新接口发起多次请求；单个账号失败
 * （备份损坏、换发失败）只记录在该项结果里，不影响后续账号。
 * pending 超过 limit（默认 50）时直接拒绝，避免一次点击把几百个备份全灌进来。
 *
 * 返回 { results, total, skipped }：
 * - results[i] = { uid, nickname, sourceProfile, imported, updated, separated, separateError, error }
 * - skipped：其他产品里已有但本产品已存在且不需要同步的账号数
 */
async function importAllBridgeAccounts(options = {}) {
  const { currentProfileId, dataDirOf } = options;
  if (!currentProfileId || typeof dataDirOf !== 'function') throw new Error('账号互通批量导入缺少必要参数');
  const limit = Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 50;
  const listed = listBridgeAccounts(options);
  const local = new Set(listLocalAccountIds(dataDirOf(currentProfileId)));
  const isLocalExpired = typeof options.localExpired === 'function' ? options.localExpired : null;
  // 本产品已有但已失效、源产品这份又没有过期的账号也要进入批量队列：
  // 用新登录态覆盖并换发，否则「全部导入」会把它当已存在跳过。
  const needsSync = (item) => local.has(item.uid)
    && typeof isLocalExpired === 'function'
    && isLocalExpired(item.uid) === true
    && item.usable !== false
    && item.expired !== true;
  const pending = listed.accounts.filter((item) => !local.has(item.uid) || needsSync(item));
  if (pending.length > limit) {
    throw new Error(`待导入账号过多 ${pending.length} 个 上限 ${limit} 请先分批处理`);
  }
  const results = [];
  for (const item of pending) {
    let result;
    try {
      result = await importBridgeAccount({
        uid: item.uid,
        sourceProfile: item.sourceProfile,
        currentProfileId,
        dataDirOf,
        regionOf: options.regionOf,
        overwrite: local.has(item.uid) && typeof isLocalExpired === 'function' && isLocalExpired(item.uid) === true,
        decrypt: options.decrypt,
        now: options.now,
        separate: options.separate,
      });
    } catch (error) {
      result = {
        uid: item.uid,
        imported: false,
        updated: false,
        alreadyPresent: false,
        separated: false,
        separateError: '',
        error: error.message,
      };
    }
    results.push({
      uid: item.uid,
      nickname: item.nickname,
      sourceProfile: item.sourceProfile,
      imported: !!result.imported,
      updated: !!result.updated,
      alreadyPresent: !!result.alreadyPresent,
      separated: !!result.separated,
      separateError: result.separateError || '',
      error: result.error || '',
    });
  }
  return { results, total: pending.length, skipped: listed.accounts.length - pending.length };
}

function writeAccountFileAtomic(file, content) {
  const temp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
    throw error;
  }
}

/**
 * 把一个产品账号池里的备份逐字节镜像给同区域其它产品（只复制，绝不换发）。
 * 换发会轮换 refresh token 并吊销旧值，所以本产品刚换发成功后必须立刻把新凭据镜像出去，
 * 否则其它产品手里的那份旧值下一次换发就是 revoked，用户看到「导入的账号又过期了」。
 * 只覆盖比源更旧的副本；字节相同或对方更新时不动。
 * 返回 { results: [{ profileId, mirrored, error }] }
 */
function mirrorAccountFileToPeers(options = {}) {
  const { uid, sourceFile, currentProfileId, profileIds, dataDirOf } = options;
  const id = String(uid || '');
  if (!UID_RE.test(id) || !sourceFile || !currentProfileId || !Array.isArray(profileIds)) return { results: [] };
  if (typeof dataDirOf !== 'function') return { results: [] };
  let sourceContent;
  try { sourceContent = fs.readFileSync(sourceFile); } catch (_) { return { results: [] }; }
  const results = [];
  for (const profileId of profileIds) {
    if (!profileId || profileId === currentProfileId) continue;
    if (isCrossRegion(options.regionOf, currentProfileId, profileId)) continue;
    try {
      const targetFile = path.join(accountDir(dataDirOf(profileId)), id + '.info');
      if (!canReplaceWithSource(sourceContent, targetFile, id, options)) continue;
      fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
      writeAccountFileAtomic(targetFile, sourceContent);
      results.push({ profileId, mirrored: true, error: '' });
    } catch (error) {
      results.push({ profileId, mirrored: false, error: error && error.message ? error.message : String(error) });
    }
  }
  return { results };
}

/**
 * 把一份新登录备份同步到同区域的其它产品账号池（无感登录成功后使用）：
 *   1. 先同步写下每个同区域产品的账号备份，目标产品列表无需等待换发即可看到；
 *      目标已有备份时沿用覆盖同步规则，只有源凭据可用、未过期且更新才覆盖；
 *   2. 再逐个调用 options.separate(profileId, session) 用目标产品自己的刷新接口
 *      换发独立凭据，成功时把新 auth 写回目标文件；失败保留快照并回报。
 * 跨区域产品不写入：国内版与国际版的登录体系互不通用。
 * 返回 { results: [{ profileId, synced, separated, separateError, error }] }
 *
 * 注意：以「刚登录的会话」为源时不要传 separate。官方刷新接口会轮换 refresh token，
 * 拿源会话的 refresh token 去换发会把宿主正在使用的登录态当场吊销（真实事故：
 * 无感登录七分钟后全线 refresh token revoked）。换发只允许在没人使用该链时进行。
 */
async function syncBridgeAccountToPeers(options = {}) {
  const { uid, sourceSession, currentProfileId, profileIds, dataDirOf } = options;
  const id = String(uid || '');
  if (!UID_RE.test(id)) throw new Error('账号标识无效');
  if (!currentProfileId || !Array.isArray(profileIds) || typeof dataDirOf !== 'function') {
    throw new Error('账号同步缺少必要参数');
  }
  if (!sourceSession || !credentialUsable(sourceSession, id)) throw new Error('源账号凭据不可用');
  const sourceContent = Buffer.from(JSON.stringify(sourceSession, null, 2), 'utf8');
  const now = Number(options.now) || Date.now();
  const results = [];
  const targets = [];
  for (const profileId of profileIds) {
    if (!profileId || profileId === currentProfileId) continue;
    if (isCrossRegion(options.regionOf, currentProfileId, profileId)) continue;
    let targetFile = '';
    try {
      targetFile = path.join(accountDir(dataDirOf(profileId)), id + '.info');
      if (fs.existsSync(targetFile) && !canReplaceWithSource(sourceContent, targetFile, id, {
        decrypt: options.decrypt,
        now,
      })) continue;
      fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
      writeAccountFileAtomic(targetFile, sourceContent);
    } catch (error) {
      results.push({
        profileId,
        synced: false,
        separated: false,
        separateError: '',
        error: error && error.message ? error.message : String(error),
      });
      continue;
    }
    targets.push({ profileId, targetFile, session: sourceSession });
  }
  // 换发放在写入之后逐个 await：不并发请求官方刷新接口，避免 refresh token 风暴。
  for (const target of targets) {
    let separated = false;
    let separateError = '';
    if (typeof options.separate === 'function') {
      try {
        const outcome = await options.separate(target.profileId, target.session);
        const auth = outcome && outcome.ok === true ? outcome.auth : null;
        if (auth && typeof auth === 'object') {
          const nextSession = Object.assign({}, target.session, { auth });
          writeAccountFileAtomic(target.targetFile, Buffer.from(JSON.stringify(nextSession, null, 2), 'utf8'));
          separated = true;
        } else {
          separateError = outcome && outcome.error ? String(outcome.error) : 'refresh-failed';
        }
      } catch (_) {
        separateError = 'refresh-threw';
      }
    }
    results.push({ profileId: target.profileId, synced: true, separated, separateError, error: '' });
  }
  return { results };
}

module.exports = { UID_RE, accountDir, listBridgeAccounts, importBridgeAccount, importAllBridgeAccounts, listLocalAccountIds, localCredentialUsable, canSyncBridgeAccount, syncBridgeAccountToPeers, mirrorAccountFileToPeers };
