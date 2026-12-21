#!/usr/bin/env node
//
// agents-core.js — 多 Agent 工具链共享基础原语（零依赖，随 agent-toolkit 分发）
//
// 职责：统一主仓定位、Worktree 枚举、机器状态文件增量读写、原子落盘、
//       订阅快照双层合并、一致性哈希账号分流（HRW）与可选本地扩展钩子装载。
//
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const IS_WIN = process.platform === 'win32';
export const STATE_FILE = '.machine-state.json';
export const LEGACY_STATE_FILE = '.mcp-state.json';
export const GLOBAL_POOL_META_FILE = '.global-pool.json';

/** 返回用户全局订阅快照目录（支持 AGENTS_SNAPSHOTS_DIR 测试覆盖）。 */
export function getGlobalSnapshotsDir() {
  return process.env.AGENTS_SNAPSHOTS_DIR || path.join(os.homedir(), '.claude', 'snapshots');
}

/** 是否已启用用户全局模型池模式（全局快照目录含 .global-pool.json）。 */
export function isGlobalModelPoolActive() {
  return fs.existsSync(path.join(getGlobalSnapshotsDir(), GLOBAL_POOL_META_FILE));
}

/** 读取全局快照池元数据（providers / modelLimits / defaultSubscription 等）。 */
export function readGlobalPoolMeta() {
  const metaPath = path.join(getGlobalSnapshotsDir(), GLOBAL_POOL_META_FILE);
  if (!fs.existsSync(metaPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  } catch (err) {
    throw new Error(`全局快照池元数据解析失败 (${metaPath}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`全局快照池元数据根节点必须为 JSON 对象 (${metaPath})`);
  }
  return parsed;
}

function runGit(args, cwd = process.cwd()) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

export function realOrResolve(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * 枚举全部有效 Git Worktree（跳过 bare 与 prunable 僵尸项）。
 * git worktree list --porcelain 首条永远是主工作区。
 */
export function listWorktrees(defaultRoot = process.cwd()) {
  const raw = runGit(['worktree', 'list', '--porcelain'], defaultRoot);
  if (!raw) {
    return [{ path: path.resolve(defaultRoot), branch: '', detached: false }];
  }
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.path && !cur.bare && !cur.prunable) {
      out.push({ path: cur.path, branch: cur.branch || '', detached: Boolean(cur.detached) });
    }
    cur = null;
  };
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      flush();
      cur = { path: line.slice('worktree '.length).trim(), branch: '', detached: false, bare: false, prunable: false };
    } else if (!cur) {
      continue;
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim();
    } else if (line === 'detached') {
      cur.detached = true;
    } else if (line === 'bare') {
      cur.bare = true;
    } else if (line.startsWith('prunable')) {
      cur.prunable = true;
    }
  }
  flush();
  return out.length > 0 ? out : [{ path: path.resolve(defaultRoot), branch: '', detached: false }];
}

/**
 * 定位 Git 主仓库根目录（即使在任意子 worktree 中调用也准确返回主仓，不依赖分支名是否为 master）。
 */
export function findMainRepo(cwd = process.cwd()) {
  const worktrees = listWorktrees(cwd);
  if (worktrees.length > 0 && runGit(['rev-parse', '--git-dir'], cwd)) {
    return worktrees[0].path;
  }
  const top = runGit(['rev-parse', '--show-toplevel'], cwd);
  return top || path.resolve(cwd);
}

/** 相对家目录的规范路径（用 / 分隔），用于跨路径稳定哈希种子。 */
export function relFromHome(targetPath) {
  const realTarget = realOrResolve(targetPath);
  const realHome = realOrResolve(os.homedir());
  const rel = path.relative(realHome, realTarget);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join('/');
  }
  return realTarget.split(path.sep).join('/');
}

/** 槽位账号绑定 seed：rotation salt 参与哈希，保证切换与同步结果一致且可持久化。 */
export function slotSeed(host, wtPath, salt = '') {
  return `${host}:wt:${relFromHome(wtPath)}:${salt}`;
}

/**
 * Rendezvous Hashing（HRW）：对动态规模 N 的账号池为固定 seed 稳定选出得分最高的账号。
 * 池不变时 100% 幂等，池增删账号仅迁移 ~1/N 槽位。
 */
export function pickRendezvousAccount(seed, accounts) {
  let bestName = '';
  let bestKey = '';
  let bestScore = '';
  for (const [name, key] of Object.entries(accounts || {})) {
    if (!name || !key) continue;
    const score = crypto.createHash('sha256').update(`${seed}\0${name}`).digest('hex');
    if (!bestName || score > bestScore || (score === bestScore && name < bestName)) {
      bestName = name;
      bestKey = key;
      bestScore = score;
    }
  }
  return { accountName: bestName, key: bestKey };
}

/**
 * 显式轮换账号池 salt：当池规模 >= 2 且传入 currentKey 时，保证选出不同于 currentKey 的账号。
 */
export function rotateSlotSalt({ host, wtPath, accounts, currentKey = '', currentSalt = '' }) {
  const entries = Object.entries(accounts || {}).filter(([k, v]) => k && v);
  if (entries.length === 0) return { salt: currentSalt || '', accountName: '', key: '' };
  const base = Date.now();
  let last = { salt: String(base), accountName: '', key: '' };
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidateSalt = attempt === 0 ? String(base) : `${base}-${attempt}`;
    if (candidateSalt === currentSalt) continue;
    const picked = pickRendezvousAccount(slotSeed(host, wtPath, candidateSalt), accounts);
    last = { salt: candidateSalt, accountName: picked.accountName, key: picked.key };
    if (entries.length < 2 || !currentKey || picked.key !== currentKey) {
      return last;
    }
  }
  return last;
}

/** 同目录临时文件 + rename 原子落盘，避免中途异常留下半截损坏配置。 */
export function writeFileAtomic(filePath, content, mode = null) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    if (mode !== null && !IS_WIN) {
      try { fs.chmodSync(tmpPath, mode); } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

/** 仅内容实际变化时原子落盘，避免无谓的 mtime 抖动。 */
export function writeIfChangedAtomic(filePath, content, mode = null) {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf-8') === content) {
      return false;
    }
  } catch {}
  writeFileAtomic(filePath, content, mode);
  return true;
}

/** 读取主仓机器状态原始 JSON（兼容旧 .mcp-state.json）；存在但损坏时显式抛出异常以免静默丢状态。 */
export function readMachineStateRaw(rootDir) {
  for (const f of [STATE_FILE, LEGACY_STATE_FILE]) {
    const p = path.join(rootDir, f);
    if (!fs.existsSync(p)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    } catch (err) {
      throw new Error(`状态文件解析失败 (${p}): ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`状态文件根节点必须为 JSON 对象 (${p})`);
    }
    return parsed;
  }
  return null;
}

/** 读取主仓机器状态：合并默认值同时完整保留全部未知字段（如遥测/扩展字段）。 */
export function readMachineState(rootDir, defaults = {}) {
  const raw = readMachineStateRaw(rootDir);
  return raw ? { ...defaults, ...raw } : { ...defaults };
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

/**
 * 基于 O_CREAT|O_EXCL 锁文件的跨进程同步互斥锁（零依赖），带过期与死进程回收。
 * 持锁归属由锁文件内容中的唯一 token 决定，所有获取/释放路径均回读校验，杜绝误删他人新锁。
 * 陈锁回收先以临时目录中的 wx 凭证争抢「唯一回收权」，再二次校验锁内容未变才移除，
 * 消除「判定陈锁 → 回收」之间的竞态窗口：后来的等待者不会覆盖/删除他人刚建立的新锁。
 * 回收只针对 PID 已死的锁，不再对活进程的锁做 30s 强制抢占（宁可超时报错，也不破坏互斥）。
 */
export function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 30000, retryMs = 10 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
  const tokenLine = `${token}\n`;
  const claimPath = path.join(
    os.tmpdir(),
    `agent-toolkit-lock-${crypto.createHash('sha256').update(lockPath).digest('hex').slice(0, 16)}.claim`,
  );
  const isOwner = () => {
    try { return fs.readFileSync(lockPath, 'utf-8').trim() === token; } catch { return false; }
  };
  let owned = false;

  while (!owned) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeFileSync(fd, tokenLine, 'utf-8'); } finally { fs.closeSync(fd); }
      owned = isOwner();
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (owned) break;

    let staleContent = null;
    try {
      const st = fs.statSync(lockPath);
      const ageMs = Date.now() - st.mtimeMs;
      const content = fs.readFileSync(lockPath, 'utf-8').trim();
      const pid = parseInt(content.split(':')[0], 10);
      let alive = false;
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); alive = true; } catch (killErr) { if (killErr.code !== 'ESRCH') alive = true; }
      }
      if (!alive && ageMs > 200) staleContent = content;
    } catch {}

    if (staleContent !== null) {
      let claimFd = null;
      try {
        claimFd = fs.openSync(claimPath, 'wx');
      } catch (claimErr) {
        if (claimErr.code !== 'EEXIST') throw claimErr;
        // 凭证持有者崩溃会留下陈凭证，按同一阈值回收后下一轮重试
        try { if (Date.now() - fs.statSync(claimPath).mtimeMs > staleMs) fs.unlinkSync(claimPath); } catch {}
      }
      if (claimFd !== null) {
        try {
          fs.writeFileSync(claimFd, tokenLine, 'utf-8');
          // 二次校验：锁仍是判定时那份内容才移除；否则已有他人合法持锁，放弃本轮回收
          if (fs.readFileSync(lockPath, 'utf-8').trim() === staleContent) fs.unlinkSync(lockPath);
        } catch {
        } finally {
          fs.closeSync(claimFd);
          try { fs.unlinkSync(claimPath); } catch {}
        }
      }
    }

    if (Date.now() >= deadline) throw new Error(`获取状态文件锁超时 (${lockPath})`);
    sleepSync(retryMs);
  }

  try {
    return fn();
  } finally {
    if (isOwner()) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

/**
 * 增量更新主仓机器状态文件（原子写入 .machine-state.json，并清理旧 .mcp-state.json 残留）。
 * 基于最新落盘内容在文件锁保护下合并 patch（支持对象或 updater 函数），绝不擦除其它域写入的字段。
 */
export function patchMachineState(rootDir, patchOrUpdater) {
  const lockPath = path.join(rootDir, `${STATE_FILE}.lock`);
  return withFileLock(lockPath, () => {
    const current = readMachineStateRaw(rootDir) || {};
    const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(current) : patchOrUpdater;
    const next = { ...current, ...(patch || {}) };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
    writeFileAtomic(path.join(rootDir, STATE_FILE), `${JSON.stringify(next, null, 2)}\n`);
    const legacy = path.join(rootDir, LEGACY_STATE_FILE);
    if (fs.existsSync(legacy)) {
      try { fs.rmSync(legacy, { force: true }); } catch {}
    }
    return next;
  });
}

/** 列出指定快照目录（如 .claude 或 ~/.claude/snapshots）内全部有效订阅快照名。 */
export function listSnapshotNamesInDir(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(
      (f) =>
        /^settings\..+\.json$/.test(f) &&
        !f.includes('example') &&
        !f.includes('sample') &&
        !f.endsWith('.secrets.json') &&
        f !== 'settings.local.json',
    )
    .map((f) => f.slice('settings.'.length, -'.json'.length))
    .sort();
}

/** 列出指定工作区 .claude/ 下全部有效订阅快照名（排除 local / secrets / example / sample）。 */
export function listSnapshotNames(dir) {
  return listSnapshotNamesInDir(path.join(dir, '.claude'));
}

/** 汇总工作区、主仓与全局快照池全部可用订阅名（去重排序）。 */
export function listAvailableSnapshots(wtDir, rootDir) {
  const names = new Set([...listSnapshotNames(wtDir), ...listSnapshotNames(rootDir)]);
  if (isGlobalModelPoolActive()) {
    for (const name of listSnapshotNamesInDir(getGlobalSnapshotsDir())) names.add(name);
  }
  return Array.from(names).sort();
}

/** 从指定快照目录读取订阅快照并合并同目录 .secrets.json（无文件返回 null；JSON 损坏显式报错）。 */
export function loadSnapshotFromDir(snapDir, name) {
  const snapPath = path.join(snapDir, `settings.${name}.json`);
  if (!fs.existsSync(snapPath)) return null;
  let base;
  try {
    base = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
  } catch (err) {
    throw new Error(`订阅快照解析失败 (${snapPath}): ${err.message}`);
  }
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    throw new Error(`订阅快照根节点必须为 JSON 对象 (${snapPath})`);
  }
  const secretsPath = path.join(snapDir, `settings.${name}.secrets.json`);
  if (fs.existsSync(secretsPath)) {
    let secretsParsed;
    try {
      secretsParsed = JSON.parse(fs.readFileSync(secretsPath, 'utf-8'));
    } catch (err) {
      throw new Error(`订阅密钥文件解析失败 (${secretsPath}): ${err.message}`);
    }
    if (!secretsParsed || typeof secretsParsed !== 'object' || Array.isArray(secretsParsed)) {
      throw new Error(`订阅密钥文件根节点必须为 JSON 对象 (${secretsPath})`);
    }
    const secretsEnv = secretsParsed.env;
    if (secretsEnv && typeof secretsEnv === 'object') {
      base.env = { ...(base.env || {}), ...secretsEnv };
    }
  }
  return base;
}

/** 读取订阅快照并自动合并同目录个人密钥层（settings.<name>.secrets.json，无文件时为 no-op）。 */
export function loadSnapshotWithSecrets(dir, name) {
  return loadSnapshotFromDir(path.join(dir, '.claude'), name);
}

/** 解析订阅快照：工作区 → 主仓 → 全局快照池（本地仅缺 token 时自动继承全局 token）。 */
export function resolveSnapshot(wtDir, rootDir, name) {
  const local = loadSnapshotWithSecrets(wtDir, name) || (rootDir !== wtDir ? loadSnapshotWithSecrets(rootDir, name) : null);
  const globalSnap = isGlobalModelPoolActive() ? loadSnapshotFromDir(getGlobalSnapshotsDir(), name) : null;
  if (!local) return globalSnap;
  if (globalSnap?.env?.ANTHROPIC_AUTH_TOKEN && !local.env?.ANTHROPIC_AUTH_TOKEN) {
    return {
      ...local,
      env: { ...(local.env || {}), ANTHROPIC_AUTH_TOKEN: globalSnap.env.ANTHROPIC_AUTH_TOKEN },
    };
  }
  return local;
}

/** 按托管键清单写入非 undefined 值，未列入或值为 undefined 的用户键原样保留。 */
export function applyManagedKeys(existing, managed, keys) {
  const out = { ...(existing || {}) };
  for (const k of keys) {
    if (managed && managed[k] !== undefined) out[k] = managed[k];
  }
  return out;
}

/**
 * 运行时按目录声明为三个模型槽位补 [1m] 窗口后缀（零私词纯函数，公开仓无目录时限空表即安全降级）。
 * 已带任意方括号后缀的值幂等跳过；仅当 limitsById[id].windowSuffix === true 时追加。
 */
export function decorateSlotModels(env, limitsById = {}) {
  if (!env || typeof env !== 'object') return env;
  const out = { ...env };
  const slots = ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'];
  for (const k of slots) {
    const raw = out[k];
    if (typeof raw !== 'string' || !raw || /\[[^\]]*\]\s*$/.test(raw)) continue;
    if (limitsById[raw]?.windowSuffix === true) out[k] = `${raw}[1m]`;
  }
  return out;
}

/**
 * 装载可选私有扩展钩子（不随公开 toolkit 分发）：
 * 1. 仓内同目录 agents-private.js 优先；
 * 2. 用户级私人 hooks 次之（~/.config/agents/private-hooks.mjs，可用 AGENTS_USER_PRIVATE_HOOKS 覆盖），
 *    让同一台机器上的多个私人仓共享同一份私人配置，而公开 toolkit 仍零私词。
 */
export async function loadOptionalPrivateHooks(scriptsDir) {
  const hooks = {};
  const extPath = path.join(scriptsDir, 'agents-private.js');
  if (fs.existsSync(extPath)) {
    Object.assign(hooks, await import(pathToFileURL(extPath).href));
  }
  const userPath =
    process.env.AGENTS_USER_PRIVATE_HOOKS ||
    path.join(os.homedir(), '.config', 'agents', 'private-hooks.mjs');
  if (fs.existsSync(userPath)) {
    const userHooks = await import(pathToFileURL(userPath).href);
    for (const [key, value] of Object.entries(userHooks)) {
      if (!(key in hooks)) hooks[key] = value;
    }
  }
  return hooks;
}

/** realpath 归一的直接执行判定（兼容 symlink 与 Windows junction）。 */
export function isDirectRun(metaUrl) {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(metaUrl))
    );
  } catch {
    return false;
  }
}
