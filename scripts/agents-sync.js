#!/usr/bin/env node
//
// agents-sync.js（pnpm agents:sync）
//
// 用途：项目层与 Worktree 槽位同构配置同步核心引擎（100% 通用零私词，随 agent-toolkit 分发）。
//   1. 以主仓 .claude/settings.*.json 端点快照为 SSOT，渲染多 Agent 运行时配置：
//      - Claude Code: .claude/settings.local.json（仅写 gitignored 运行时，绝不修改 tracked settings.json）
//      - OpenCode: opencode.jsonc
//      - CodeBuddy: .codebuddy/models.json + .codebuddy/settings.local.json
//      - Codex: .codex/config.toml（仅 MCP 段）
//      - Pi: .pi/settings.json
//   2. 项目级 MCP 聚合与全系广播（根 .mcp.json 聚合托管档位与自定义 server → Antigravity / OpenCode / CodeBuddy / Codex）
//   3. rules / skills 声明式补链（SSOT: .agents/；Claude 必管，其余 Agent 存在即接管）
//   4. 槽位同构扩散广播：自动发现全部 Git Worktree（兼容 herdr 等工具托管），
//      多账号池场景基于 Rendezvous Hashing 稳定分配独立 API Key，支持 --rotate 持久化轮换。
//      私仓可通过 PROJECT_MCP_OPT_INS 注入项目级 MCP 开关；启用态持久化在 .machine-state.json，后续无参数 sync 自动保留。
//
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadAgentsConfig } from './agents-config.js';
import {
  IS_WIN,
  findMainRepo,
  listWorktrees,
  slotSeed,
  pickRendezvousAccount,
  rotateSlotSalt,
  writeFileAtomic,
  writeIfChangedAtomic,
  patchMachineState,
  getGlobalSnapshotsDir,
  isGlobalModelPoolActive,
  readGlobalPoolMeta,
  listSnapshotNames,
  listSnapshotNamesInDir,
  loadSnapshotWithSecrets,
  resolveSnapshot,
  applyManagedKeys,
  decorateSlotModels,
  loadOptionalPrivateHooks,
  isDirectRun,
} from './agents-core.js';
import {
  AGENTS_REGISTRY,
  buildProfilesFromConfig,
  getFallbackProfile,
  loadMcpState,
  generateMcpJson,
  generateAntigravityMcpJson,
  renderOpenCodeMcp,
  renderCodexMcpToml,
} from './agents-registry.js';
import {
  CODEX_HOME_DIR,
  MODEL_STATE_FILE,
  buildEffectiveModelState,
  normalizeModelPresets,
  renderModelStateFile,
  rewriteCodexTopLevelConfig,
  slotKeyFor,
} from './agents-model.js';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

function log(msg) {
  console.log(`[AgentsSync] ${msg}`);
}

function resolvesTo(linkPath, targetPath) {
  try {
    const a = fs.realpathSync(linkPath);
    const b = fs.realpathSync(targetPath);
    return IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

function ensureLink(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch {}
  if (existing) {
    if (resolvesTo(linkPath, targetPath)) return;
    if (existing.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    } else {
      log(`  ⚠ [Link Warning] 目标 ${linkPath} 为真实目录而非软链，跳过覆盖以保护本地数据`);
      return;
    }
  }
  fs.symlinkSync(path.resolve(targetPath), linkPath, IS_WIN ? 'junction' : 'dir');
}

function ensureFileLink(linkPath, targetPath, { overwriteFile = false } = {}) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch {}
  if (existing) {
    if (resolvesTo(linkPath, targetPath)) return;
    if (existing.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    } else if (overwriteFile && existing.isFile()) {
      writeIfChangedAtomic(linkPath, fs.readFileSync(targetPath, 'utf-8'));
      return;
    } else {
      log(`  ⚠ [Link Warning] 目标 ${linkPath} 为真实文件而非软链，跳过覆盖以保护本地数据`);
      return;
    }
  }
  const relTarget = path.relative(path.dirname(linkPath), targetPath);
  try {
    fs.symlinkSync(relTarget, linkPath, 'file');
  } catch {
    writeIfChangedAtomic(linkPath, fs.readFileSync(targetPath, 'utf-8'));
  }
}

// 补链矩阵：根据 AGENTS_REGISTRY 动态生成
const LINK_MAP = {};
for (const agent of Object.values(AGENTS_REGISTRY)) {
  if (agent.projectDir && agent.projectLinks?.length > 0) {
    LINK_MAP[agent.projectDir] = agent.projectLinks;
  }
}
// Trae 无配置渲染管线，仅链接层（存在即接管）
LINK_MAP['.trae'] = ['rules', 'skills'];

// 存在即接管：Claude 为出厂默认必管；其余 Agent 仅在项目已有其目录时补链/渲染，绝不主动 mkdir
const OPTIONAL_AGENT_DIRS = new Set(['.codebuddy', '.trae', '.codex', '.pi']);
function agentDirActive(wtPath, dir) {
  return !OPTIONAL_AGENT_DIRS.has(dir) || fs.existsSync(path.join(wtPath, dir));
}

const KNOWN_AGENT_DIRS = ['.claude', '.codebuddy', '.opencode', '.trae'];
const DEPRECATED_AGENT_DIRS = ['.omp'];

function cleanupStaleLinks(wtPath) {
  for (const agent of [...KNOWN_AGENT_DIRS, ...DEPRECATED_AGENT_DIRS]) {
    const keep = LINK_MAP[agent] || [];
    const agentDir = path.join(wtPath, agent);
    let entries;
    try {
      entries = fs.readdirSync(agentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (keep.includes(e.name)) continue;
      const p = path.join(agentDir, e.name);
      let target;
      try {
        target = fs.readlinkSync(p);
      } catch {
        continue;
      }
      const resolved = path.resolve(agentDir, target);
      const rulesSrc = path.join(wtPath, '.agents', 'rules');
      const skillsSrc = path.join(wtPath, '.agents', 'skills');
      if (resolved === rulesSrc || resolved === skillsSrc) {
        const relPath = `${agent}/${e.name}`;
        if (isGitTracked(wtPath, relPath)) {
          log(`  ⚠ 跳过受 Git 追踪的链接 ${relPath}（如需清理请先执行 git rm）`);
          continue;
        }
        fs.rmSync(p, { recursive: true, force: true });
        log(`  ↧ 清理冗余链接 ${relPath}（原生读 .agents/ 或死配置）`);
      }
    }
  }
}

// 运行时密钥变量装配：mcp.keys 声明 变量名 → 订阅快照名；状态文件覆盖位与可选私有钩子可追加覆盖
function buildMcpKeys(cfg, mcpState, subscriptions, privateHooks = {}) {
  const keys = {};
  for (const [varName, subName] of Object.entries(cfg.mcp?.keys || {})) {
    keys[varName] = subscriptions.find((s) => s.name === subName)?.token || '';
  }
  if (mcpState.mcpKeyOverrides && typeof mcpState.mcpKeyOverrides === 'object') {
    for (const [k, v] of Object.entries(mcpState.mcpKeyOverrides)) {
      if (typeof v === 'string' && v) keys[k] = v;
    }
  }
  if (typeof privateHooks.applyExtraMcpKeys === 'function') {
    privateHooks.applyExtraMcpKeys(keys, mcpState, cfg);
  }
  return keys;
}

// 多订阅账号池解析：优先项目配置 keyPool，空池时由可选私有扩展兜底（如本机全局池缓存）
export function loadKeyPool(rootDir, cfg = null, privateHooks = {}) {
  const config = cfg || loadAgentsConfig(rootDir);
  const pool = config.keyPool;
  const map = {};
  if (pool?.docPath && pool?.pattern) {
    const docPath = path.join(rootDir, pool.docPath);
    if (fs.existsSync(docPath)) {
      const content = fs.readFileSync(docPath, 'utf-8');
      for (const m of content.matchAll(new RegExp(pool.pattern, 'g'))) {
        if (m[1] && m[2]) map[m[1].trim()] = m[2].trim();
      }
    }
  }
  if (Object.keys(map).length === 0 && typeof privateHooks.loadExtraKeyPool === 'function') {
    Object.assign(map, privateHooks.loadExtraKeyPool(rootDir));
  }
  return map;
}

// 通用模型上下文规格基线（专属模型规格由 agents.config.json#modelLimits 或私有扩展注入）
export const MODEL_LIMITS = {
  max: { context: 1000000, output: 131072 },
  pro: { context: 1000000, output: 131072 },
  flash: { context: 1000000, output: 131072 },
};
const UNKNOWN_LIMIT = { context: 1000000, output: 131072 };

// 托管键契约：仅列出真正受 applyManagedKeys 驱动的声明式键（值为 undefined 时保留原值）
export const MANAGED_KEYS = {
  piProject: ['defaultProvider', 'defaultModel', 'defaultThinkingLevel'],
};

export function stripJsoncComments(text) {
  return text.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1');
}

function isGitTracked(repoDir, relPath) {
  const norm = relPath.split(path.sep).join('/');
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', norm], { cwd: repoDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** I1 写前自检：引擎只允许写未受 Git 追踪的生成物，严禁修改 tracked 受控文件。 */
export function assertUntrackedOutput(wtPath, relPath) {
  const norm = relPath.split(path.sep).join('/');
  if (isGitTracked(wtPath, norm)) {
    throw new Error(
      `拒绝覆写受 Git 追踪的生成物 [${norm}]（位于 ${wtPath}）。请先执行 git rm --cached ${norm} 并确认已加入 .gitignore`,
    );
  }
}

export function loadSubscriptions(rootDir, cfg = null, extraLimits = {}, { includeGlobal = true, quiet = false } = {}) {
  const logInfo = (msg) => { if (!quiet) log(msg); };
  const config = cfg || loadAgentsConfig(rootDir);
  const useGlobal = includeGlobal && config.projectModelPool !== true && isGlobalModelPoolActive();
  const poolMeta = useGlobal ? readGlobalPoolMeta() : {};
  const providers = { ...(poolMeta.providers || {}), ...(config.providers || {}) };
  const limits = { ...MODEL_LIMITS, ...(poolMeta.modelLimits || {}), ...extraLimits, ...(config.modelLimits || {}) };
  const names = useGlobal
    ? Array.from(new Set([...listSnapshotNames(rootDir), ...listSnapshotNamesInDir(getGlobalSnapshotsDir())])).sort()
    : listSnapshotNames(rootDir);
  const subs = [];
  const unknownModels = new Set();
  const seenProviders = new Map();

  for (const name of names) {
    const providerName = name.replaceAll('.', '-');
    if (seenProviders.has(providerName)) {
      throw new Error(
        `订阅名 [${name}] 与 [${seenProviders.get(providerName)}] 的规范化 provider 名称 [${providerName}] 冲突，请重命名其中之一`,
      );
    }
    seenProviders.set(providerName, name);
    const access = providers[name] || {};
    if (!providers[name]) {
      logInfo(`  ℹ 订阅 [${name}] 未在 providers 登记，按默认接入形状自动纳入（需自定义 urlSuffix/npm/占位符时再登记）`);
    }
    const snapshot = useGlobal ? resolveSnapshot(rootDir, rootDir, name) : loadSnapshotWithSecrets(rootDir, name);
    const env = snapshot?.env;
    const token = env?.ANTHROPIC_AUTH_TOKEN;
    const baseURL = env?.ANTHROPIC_BASE_URL;
    if (!token || !baseURL) {
      logInfo(`  ⚠ 订阅 [${name}] 缺 token/baseURL，跳过`);
      continue;
    }

    const stripWin = (id) => (id || '').replace(/\[1m\]$/i, '');
    const slotKeys = ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'];
    const models = [];
    for (const k of slotKeys) {
      const id = stripWin(env[k]);
      if (id && !models.some((m) => m.id === id)) {
        if (!limits[id]) unknownModels.add(id);
        models.push({ id, limit: limits[id] || UNKNOWN_LIMIT, known: Boolean(limits[id]) });
      }
    }
    subs.push({
      name,
      providerName,
      npm: access.npm || '@ai-sdk/anthropic',
      headers: access.headers || { 'anthropic-version': '2023-06-01' },
      urlSuffix: access.urlSuffix ?? '',
      cbUrlSuffix: access.cbUrlSuffix ?? null,
      cbUrl: access.cbUrl || null,
      ocUrl: access.ocUrl || null,
      keyPlaceholder: access.keyPlaceholder || null,
      token,
      baseURL,
      models,
      slots: {
        haiku: env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
        sonnet: env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        opus: env.ANTHROPIC_DEFAULT_OPUS_MODEL,
      },
      slotsBase: {
        haiku: stripWin(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
        sonnet: stripWin(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
        opus: stripWin(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
      },
      model: snapshot.model || 'sonnet',
      effortLevel: snapshot.effortLevel || 'high',
    });
  }
  for (const m of unknownModels) {
    logInfo(`  ℹ 模型 [${m}] 未在 modelLimits 登记，默认按 1M 上下文规格注入（可于 agents.config.json#modelLimits 定制）`);
  }
  return subs;
}

function buildLocalFromSnapshot(sub) {
  // 目录层 windowSuffix 声明经 loadSubscriptions 的 limits 合并注入 sub.models[].limit；
  // 裸别名在此按声明补 [1m]，tracked 快照始终不带后缀（非托管/已带后缀的值幂等跳过）。
  const limitsById = Object.fromEntries((sub.models || []).map((m) => [m.id, m.limit]));
  return {
    hasCompletedOnboarding: true,
    env: decorateSlotModels({
      ANTHROPIC_AUTH_TOKEN: sub.token,
      ANTHROPIC_BASE_URL: sub.baseURL,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: sub.slots.haiku,
      ANTHROPIC_DEFAULT_SONNET_MODEL: sub.slots.sonnet,
      ANTHROPIC_DEFAULT_OPUS_MODEL: sub.slots.opus,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_AUTO_MODE_SERVER: '0',
      API_TIMEOUT_MS: '600000',
    }, limitsById),
    model: sub.model || 'sonnet',
    effortLevel: sub.effortLevel || 'high',
  };
}

const MCP_FILE_LINKS = ['.trae/mcp.json'];
const STALE_MCP_LINKS = ['.codebuddy/mcp.json', '.omp/mcp.json'];

export function syncMcpConfigs(wt, state, keys, mcpCfg, profiles, fallbackProfile, options = {}) {
  const activeProfileName = state.profile || fallbackProfile || '';
  const activeReg = profiles[activeProfileName] || {};
  const regTotal = Object.keys(activeReg).length;
  const missing = (mcpCfg?.requiredKeys?.[activeProfileName] || []).filter((v) => !keys[v]);
  if (missing.length > 0) {
    log(`  ✗ MCP 档位 [${activeProfileName}] 缺密钥变量 ${missing.join('/')}，保留既有 MCP 配置不覆写空集`);
    return { skipped: true, missing, profile: activeProfileName, allServers: null, regDisabled: null };
  }

  const mcpJsonPath = path.join(wt.path, '.mcp.json');
  const mcpData = generateMcpJson(state, keys, profiles, fallbackProfile);
  const managedNames = new Set(Object.keys(activeReg));
  let preserved = 0;
  if (fs.existsSync(mcpJsonPath)) {
    let prev;
    try {
      prev = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf-8'));
    } catch (err) {
      throw new Error(`项目 MCP 配置解析失败 (${mcpJsonPath}): ${err.message}`);
    }
    if (!prev || typeof prev !== 'object' || Array.isArray(prev)) {
      throw new Error(`项目 MCP 配置根节点必须为 JSON 对象 (${mcpJsonPath})`);
    }
    const disabledServers = new Set(Array.isArray(options.disableServers) ? options.disableServers : []);
    for (const [name, cfg] of Object.entries(prev.mcpServers || {})) {
      // 显式关闭的项目级 opt-in 是唯一允许从聚合文件移除对应 server 的路径；普通 sync 永久保留自定义 server。
      if (disabledServers.has(name)) continue;
      if (!managedNames.has(name) && !(name in mcpData.mcpServers)) {
        mcpData.mcpServers[name] = cfg;
        preserved++;
      }
    }
  }
  // 项目级 MCP opt-in 由私仓 hook 注入；已存在的手工条目优先保留，避免覆盖用户自定义 command/args。
  const injectedServers = options.injectedServers && typeof options.injectedServers === 'object' ? options.injectedServers : {};
  let injectedCount = 0;
  for (const [name, cfg] of Object.entries(injectedServers)) {
    if (!mcpData.mcpServers[name]) {
      mcpData.mcpServers[name] = { ...cfg };
      injectedCount++;
    }
  }
  if (injectedCount > 0) {
    log(`  + 项目级 MCP opt-in 已注入 ${injectedCount} 个 server`);
  }
  // protocol（OpenCode 专属）与 Codex 专属 MCP 字段写入通用 .mcp.json 前剥离，避免污染 Claude/CodeBuddy 等其它客户端
  const SHARED_MCP_STRIP_KEYS = new Set([
    'protocol',
    'startup_timeout_sec',
    'tool_timeout_sec',
    'env_vars',
    'required',
    'enabled',
  ]);
  const mcpServersForShared = Object.fromEntries(
    Object.entries(mcpData.mcpServers).map(([name, cfg]) => {
      if (!cfg || typeof cfg !== 'object') return [name, cfg];
      const cleaned = Object.fromEntries(Object.entries(cfg).filter(([k]) => !SHARED_MCP_STRIP_KEYS.has(k)));
      return [name, cleaned];
    }),
  );
  const mcpContent = `${JSON.stringify({ ...mcpData, mcpServers: mcpServersForShared }, null, 2)}\n`;
  if (regTotal > 0 || preserved > 0 || fs.existsSync(mcpJsonPath)) {
    assertUntrackedOutput(wt.path, '.mcp.json');
    writeIfChangedAtomic(mcpJsonPath, mcpContent);
  }
  if (preserved > 0) {
    log(`  ↺ 聚合注册表外 MCP server ${preserved} 个，向全系 Agent 扩散`);
  }

  if (fs.existsSync(mcpJsonPath)) {
    for (const rel of MCP_FILE_LINKS) {
      if (!agentDirActive(wt.path, path.dirname(rel))) continue;
      assertUntrackedOutput(wt.path, rel);
      ensureFileLink(path.join(wt.path, rel), mcpJsonPath, { overwriteFile: true });
    }
  }

  // 同步 Antigravity (AGY) 项目级 MCP 配置（标准位：.agents/mcp_config.json）
  const agyAgentsDir = path.join(wt.path, '.agents');
  if (fs.existsSync(agyAgentsDir) && (Object.keys(mcpData.mcpServers).length > 0 || fs.existsSync(path.join(agyAgentsDir, 'mcp_config.json')))) {
    const standardAgyMcp = path.join(agyAgentsDir, 'mcp_config.json');
    assertUntrackedOutput(wt.path, '.agents/mcp_config.json');
    const agyData = generateAntigravityMcpJson(mcpData.mcpServers, keys, profiles, fallbackProfile);
    const agyContent = `${JSON.stringify(agyData, null, 2)}\n`;
    if (writeIfChangedAtomic(standardAgyMcp, agyContent)) {
      log(`  ✓ Antigravity 项目级配置 [.agents/mcp_config.json] 已对齐渲染（含托管与自定义）`);
    }
  }

  for (const rel of STALE_MCP_LINKS) {
    const p = path.join(wt.path, rel);
    try {
      const resolved = path.resolve(path.dirname(p), fs.readlinkSync(p));
      if (resolved === mcpJsonPath) {
        fs.rmSync(p, { force: true });
        log(`  ↧ 清理死链 ${rel}（该工具原生读根 .mcp.json）`);
      }
    } catch {}
  }

  const disabledSet = Array.isArray(state.disabled) ? state.disabled : [];
  if (regTotal > 0 || preserved > 0) {
    log(`  ✓ MCP 档位 [${activeProfileName || '自定义'}] 已渲染（有效 ${Object.keys(mcpData.mcpServers).length}/${regTotal + preserved}）`);
  }
  return {
    skipped: false,
    missing: [],
    profile: activeProfileName,
    allServers: mcpData.mcpServers,
    regDisabled: disabledSet.filter((n) => managedNames.has(n)),
  };
}

export function renderOpenCodeProviders(subs, catalogMeta = null) {
  const blocks = [];
  for (const sub of subs) {
    const models = sub.models
      .map((m) => {
        const supportsImages = Boolean(catalogMeta?.capability?.[m.id]?.supportsVision ?? m.limit?.supportsVision ?? false);
        const visionBlock = supportsImages
          ? `          "attachment": true,\n          "modalities": {\n            "input": ["text", "image"],\n            "output": ["text"]\n          },\n`
          : '';
        return (
          `        ${JSON.stringify(m.id)}: {\n` +
          `          "name": ${JSON.stringify(`${m.id} (${sub.name})`)},\n` +
          visionBlock +
          `          "limit": {\n            "context": ${m.limit.context},\n            "output": ${m.limit.output}\n          }\n        }`
        );
      })
      .join(',\n');
    const token = sub.keyPlaceholder ? `{{${sub.keyPlaceholder}}}` : sub.token;
    const url = sub.ocUrl || sub.baseURL.replace(/\/$/, '') + sub.urlSuffix;
    const headers = Object.entries({ Authorization: `Bearer ${token}`, ...sub.headers })
      .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
      .join(',\n            ');
    blocks.push(
      `    // 订阅 ${sub.name}（自动生成自 .claude/settings.${sub.name}.json，勿手改）\n` +
      `    ${JSON.stringify(sub.providerName)}: {\n` +
      `      "package": ${JSON.stringify(`aisdk:${sub.npm}`)},\n` +
      `      "name": ${JSON.stringify(sub.name)},\n` +
      `      "settings": {\n` +
      `        "baseURL": ${JSON.stringify(url)},\n` +
      `        "apiKey": ${JSON.stringify(token)}\n` +
      `      },\n` +
      `      "headers": {\n            ${headers}\n      },\n` +
      `      "models": {\n${models}\n      }\n` +
      `    }`,
    );
  }
  return blocks.join(',\n') + (blocks.length ? ',\n' : '');
}

export function renderCodeBuddyModels(subs, catalogMeta = null) {
  const idCount = new Map();
  for (const sub of subs) for (const m of sub.models) idCount.set(m.id, (idCount.get(m.id) || 0) + 1);
  const entries = [];
  for (const sub of subs) {
    const apiKey = sub.keyPlaceholder ? `{{${sub.keyPlaceholder}}}` : sub.token;
    const url = sub.cbUrl || sub.baseURL.replace(/\/$/, '') + (sub.cbUrlSuffix ?? sub.urlSuffix);
    for (const m of sub.models) {
      const modelId = idCount.get(m.id) > 1 ? `${m.id}@${sub.name}` : m.id;
      // 优先从 catalog 读取能力声明，其次读 modelLimits 中的 supportsVision，缺失时降级为 false
      const supportsImages = Boolean(catalogMeta?.capability?.[m.id]?.supportsVision ?? m.limit?.supportsVision ?? false);
      entries.push(
        `    {\n` +
        `      "id": ${JSON.stringify(modelId)},\n` +
        `      "name": ${JSON.stringify(`${m.id} (${sub.name})`)},\n` +
        `      "vendor": "user",\n` +
        `      "url": ${JSON.stringify(url)},\n` +
        `      "apiKey": ${JSON.stringify(apiKey)},\n` +
        `      "supportsToolCall": true,\n` +
        `      "supportsImages": ${supportsImages},\n` +
        `    }`,
      );
    }
  }
  return entries.join(',\n') + (entries.length ? ',\n' : '');
}

export const DEFAULT_OPENCODE_MODEL = 'opencode/deepseek-v4-flash-free';

function extractExistingModel(targetPath) {
  if (!fs.existsSync(targetPath)) return null;
  try {
    const raw = fs.readFileSync(targetPath, 'utf-8');
    const m = raw.match(/"model"\s*:\s*"([^"]+)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function applySlotKeyPlaceholders(text, subs, slotKey) {
  let out = text;
  for (const sub of subs) {
    if (!sub.keyPlaceholder) continue;
    const effectiveKey = slotKey || sub.token;
    if (effectiveKey) out = out.replaceAll(`{{${sub.keyPlaceholder}}}`, effectiveKey);
  }
  if (slotKey) out = out.replaceAll('{{SUB_KEY}}', slotKey);
  return out;
}

function syncOpenCodeConfig(wt, rootDir, subs, slotKey, mcpResult, mcpState, mcpKeys, cfg, profiles, fallbackProfile, modelCtx = null) {
  const tplPath = path.join(rootDir, 'opencode.template.jsonc');
  const targetPath = path.join(wt.path, 'opencode.jsonc');
  const legacyJson = path.join(wt.path, 'opencode.json');

  if (!fs.existsSync(tplPath)) return;
  if (fs.existsSync(legacyJson)) {
    let legacyText = '';
    try { legacyText = fs.readFileSync(legacyJson, 'utf-8').trim(); } catch {}
    let valid = false;
    try { JSON.parse(stripJsoncComments(legacyText)); valid = true; } catch {}
    // 仅清理空/不可解析的残留；有效内容或 tracked 文件一律保留，避免无备份丢失用户手维护配置
    if ((!legacyText || !valid) && !isGitTracked(wt.path, 'opencode.json')) {
      try { fs.rmSync(legacyJson, { force: true }); } catch {}
    } else {
      log('  ⚠ 旧版 opencode.json 含有效内容或受 Git 追踪，已保留，请手工合并至 opencode.jsonc');
    }
  }

  const presetMode = Boolean(modelCtx?.presetMode);
  const presetOverride = presetMode ? modelCtx.agents?.opencode?.override : null;
  const presetTarget = presetMode ? modelCtx.agents?.opencode?.target : null;
  const presetSub = presetMode && presetTarget?.subscription
    ? subs.find((s) => s.name === presetTarget.subscription) || null
    : null;
  const primary = presetMode ? presetSub : (subs.find((s) => s.name === cfg.defaultSubscription) || subs[0]);
  const useGlobalPool = isGlobalModelPoolActive() && cfg.projectModelPool !== true;

  let model = DEFAULT_OPENCODE_MODEL;
  const existingModel = extractExistingModel(targetPath);
  if (presetMode) {
    // 全局池模式且无项目/slot override：不写 model，继承全局默认；
    // 有 override 或项目自持模型池：写入解析后的 provider/model。
    model = !useGlobalPool || presetOverride ? (presetTarget?.modelRef || DEFAULT_OPENCODE_MODEL) : '';
  } else if (cfg.opencodeModel) {
    model = cfg.opencodeModel;
  } else if (existingModel) {
    const legacySubModel = primary ? `${primary.providerName}/${primary.slotsBase.sonnet}` : null;
    if (existingModel !== legacySubModel) {
      model = existingModel;
    }
  }

  let smallModel =
    primary && primary.slotsBase && primary.slotsBase.haiku
      ? `${primary.providerName}/${primary.slotsBase.haiku}`
      : DEFAULT_OPENCODE_MODEL;
  if (presetMode) {
    smallModel = !useGlobalPool || presetOverride ? (presetTarget?.smallModelRef || smallModel) : '';
  }

  // 若 MCP 同步因缺密钥跳过且既有 opencode.jsonc 存在：提取既有 MCP 段并继续刷新模型与其余字段，避免冻结
  let preservedMcp = undefined;
  let preserveExistingMcp = false;
  if (mcpResult.skipped && fs.existsSync(targetPath)) {
    try {
      const existingDoc = JSON.parse(stripJsoncComments(fs.readFileSync(targetPath, 'utf-8')));
      if (!existingDoc || typeof existingDoc !== 'object' || Array.isArray(existingDoc)) {
        throw new Error('根节点非 JSON 对象');
      }
      preservedMcp = existingDoc.mcp;
      preserveExistingMcp = true;
    } catch (err) {
      log(`  ⚠ OpenCode 配置 opencode.jsonc 解析失败且 MCP 缺密钥，已整体保留（模型与 MCP 均未刷新）: ${err.message}`);
      return;
    }
  }

  let rendered = fs.readFileSync(tplPath, 'utf-8');
  const vars = {
    '{{SUBSCRIPTION_PROVIDERS}}': useGlobalPool ? '' : renderOpenCodeProviders(subs),
    '{{OPENCODE_MODEL}}': useGlobalPool ? (presetMode ? (presetOverride ? model : '') : (cfg.opencodeModel || '')) : model,
    '{{OPENCODE_SMALL_MODEL_REF}}': useGlobalPool ? '' : smallModel,
    '{{MCP_OPENCODE_BLOCK}}': mcpResult.skipped
      ? ''
      : renderOpenCodeMcp(mcpResult.allServers || mcpState, mcpKeys, profiles, fallbackProfile),
  };
  for (const [k, v] of Object.entries(vars)) rendered = rendered.replaceAll(k, v);
  rendered = applySlotKeyPlaceholders(rendered, subs, slotKey);

  if (useGlobalPool || preserveExistingMcp) {
    const doc = JSON.parse(stripJsoncComments(rendered));
    if (useGlobalPool) {
      delete doc.providers;
      delete doc.agents;
      if (presetMode) {
        if (presetOverride && presetTarget?.modelRef) doc.model = presetTarget.modelRef;
        else delete doc.model;
      } else if (cfg.opencodeModel) {
        doc.model = cfg.opencodeModel;
      } else {
        delete doc.model;
      }
    }
    if (preserveExistingMcp) {
      if (preservedMcp !== undefined) doc.mcp = preservedMcp;
      else delete doc.mcp;
    }
    const header = useGlobalPool
      ? (presetMode && presetOverride
          ? '// 本文件由 agents:sync 生成（全局模型池模式：providers / agents 继承自 ~/.config/opencode/opencode.jsonc，model 为项目级预设覆盖）\n'
          : '// 本文件由 agents:sync 生成（全局模型池模式：providers / model / agents 继承自 ~/.config/opencode/opencode.jsonc，项目仅维护 instructions / mcp / permissions）\n')
      : '// 本文件由 agents:sync 生成（因 MCP 缺密钥已保留既有 MCP 段，模型与其余配置已刷新）\n';
    assertUntrackedOutput(wt.path, 'opencode.jsonc');
    writeIfChangedAtomic(targetPath, `${header}${JSON.stringify(doc, null, 2)}\n`);
    if (preserveExistingMcp) {
      log(`  ✓ OpenCode 配置 opencode.jsonc 已刷新模型与其余字段（因 MCP 缺密钥，已保留既有 MCP 段）`);
    } else if (presetMode && !presetOverride) {
      log('  ✓ OpenCode 配置 opencode.jsonc 已就绪（继承全局模型，项目仅维护 instructions/mcp/permissions）');
    } else {
      log(`  ✓ OpenCode 配置 opencode.jsonc 已就绪（模型 [${doc.model || '继承全局'}]）`);
    }
    return;
  }

  assertUntrackedOutput(wt.path, 'opencode.jsonc');
  writeIfChangedAtomic(targetPath, rendered);
  log(`  ✓ OpenCode 配置 opencode.jsonc 已就绪（模型 [${model || '继承全局'}]，多账号池绑定 ${slotKey ? '槽位专属' : '默认'} Key）`);
}

// 读取护栏自愈（仅针对 gitignored settings.local.json）：清除 blockReadsOutsideWorkingDirectories
function stripReadFence(wtPath, file) {
  if (!fs.existsSync(file)) return;
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    log(`  ⚠ 读取护栏检测跳过（${path.basename(path.dirname(path.dirname(file)))}）: ${e.message}`);
    return;
  }
  if (cfg.permissions && 'blockReadsOutsideWorkingDirectories' in cfg.permissions) {
    delete cfg.permissions.blockReadsOutsideWorkingDirectories;
    assertUntrackedOutput(wtPath, '.claude/settings.local.json');
    writeFileAtomic(file, `${JSON.stringify(cfg, null, 2)}\n`);
    log(`  ⚠ 已自动解除读取护栏 blockReadsOutsideWorkingDirectories: ${file}`);
  }
}

function extractCodexProjectModelOverrides(text) {
  const keys = ['model', 'model_provider', 'model_reasoning_effort', 'model_context_window'];
  const lines = (text || '').split('\n').filter((line) => {
    const key = /^(model|model_provider|model_reasoning_effort|model_context_window)\s*=/.exec(line)?.[1];
    return key && keys.includes(key);
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function syncCodexProjectConfig(wt, mcpResult) {
  const targetDir = path.join(wt.path, '.codex');
  if (!fs.existsSync(targetDir)) return;
  if (mcpResult.skipped) {
    log(`  ⚠ Codex .codex/config.toml 保留既有内容（因 MCP 缺密钥跳过覆写）`);
    return;
  }
  const targetFile = path.join(targetDir, 'config.toml');
  assertUntrackedOutput(wt.path, '.codex/config.toml');
  const previous = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf-8') : '';
  const modelOverrides = extractCodexProjectModelOverrides(previous);
  const header = `# Codex CLI 项目级配置（pnpm agents:sync 渲染，源：项目 MCP profiles）\n# [mcp_servers.*] 由 sync 托管；顶层 model/project override 保留并优先于用户全局 fallback\n`;
  const mcpBlock = renderCodexMcpToml(mcpResult.allServers);
  const content = `${header}\n${modelOverrides}${modelOverrides ? '\n' : ''}${mcpBlock}`;
  if (writeIfChangedAtomic(targetFile, content)) {
    log(`  ✓ Codex 项目级 .codex/config.toml 已渲染（${Object.keys(mcpResult.allServers || {}).length} MCP servers）: ${targetFile}`);
  }
}

function syncCodexProjectHome(wt, modelCtx) {
  if (!modelCtx?.presetMode) return;
  const target = modelCtx.agents?.codex?.target;
  if (!target || target.missing || !target.profile || !target.model) return;
  const globalConfig = path.join(os.homedir(), '.codex', 'config.toml');
  if (!fs.existsSync(globalConfig)) return;
  const base = fs.readFileSync(globalConfig, 'utf-8');
  const catalog = path.join(os.homedir(), '.codex', 'catalogs', `${target.profile}.json`);
  const catalogPath = fs.existsSync(catalog) ? catalog : '';
  const content = rewriteCodexTopLevelConfig(base, target, {
    catalogPath,
    contextWindow: target.contextWindow || null,
  });
  const homeDir = path.join(wt.path, CODEX_HOME_DIR);
  const targetFile = path.join(homeDir, 'config.toml');
  assertUntrackedOutput(wt.path, path.join(CODEX_HOME_DIR, 'config.toml'));
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const prev = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf-8') : '';
  if (prev !== content) {
    writeFileAtomic(targetFile, content);
    try { fs.chmodSync(targetFile, 0o600); } catch {}
    log(`  ✓ Codex 项目级 CODEX_HOME 已渲染（${target.profile}/${target.model}）: ${path.relative(wt.path, targetFile)}`);
  }
}

export function syncPiProjectConfig(wt, rootDir, subs, cfg, modelCtx = null) {
  const targetDir = path.join(wt.path, '.pi');
  if (!fs.existsSync(targetDir)) return;
  const targetFile = path.join(targetDir, 'settings.json');

  let existing = {};
  if (fs.existsSync(targetFile)) {
    try {
      existing = JSON.parse(fs.readFileSync(targetFile, 'utf-8'));
    } catch (err) {
      throw new Error(`Pi 项目级配置解析失败 (${targetFile}): ${err.message}`);
    }
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      throw new Error(`Pi 项目级配置根节点必须为 JSON 对象 (${targetFile})`);
    }
  }

  if (modelCtx?.presetMode) {
    const override = modelCtx.agents?.pi?.override;
    const target = modelCtx.agents?.pi?.target;
    const next = { ...existing };
    if (override && target) {
      next.defaultProvider = target.provider;
      next.defaultModel = target.model;
      const thinkingLevel = cfg.agentDefaults?.pi?.thinkingLevel;
      if (thinkingLevel) next.defaultThinkingLevel = thinkingLevel;
    } else {
      delete next.defaultProvider;
      delete next.defaultModel;
      if (!fs.existsSync(targetFile)) return;
    }
    const content = `${JSON.stringify(next, null, 2)}\n`;
    if (fs.existsSync(targetFile) && fs.readFileSync(targetFile, 'utf-8') === content) return;
    assertUntrackedOutput(wt.path, '.pi/settings.json');
    if (writeIfChangedAtomic(targetFile, content)) {
      log(
        override && target
          ? `  ✓ Pi 项目级配置已按预设覆盖（${target.provider}/${target.model}）: ${targetFile}`
          : `  ✓ Pi 项目级配置已清除模型覆盖（继承全局默认）: ${targetFile}`,
      );
    }
    return;
  }

  const defaults = cfg.agentDefaults?.pi;
  if (!defaults) {
    const defaultSub = subs.find((s) => s.name === cfg.defaultSubscription) || subs[0];
    if (!defaultSub) return;
    const primary =
      defaultSub.models.find((m) => !m.id.toLowerCase().includes('vl') && !m.id.toLowerCase().includes('haiku')) ||
      defaultSub.models[0];
    if (!primary) return;
    if (!existing.defaultProvider || !existing.defaultModel) {
      assertUntrackedOutput(wt.path, '.pi/settings.json');
      existing.defaultProvider = defaultSub.providerName;
      existing.defaultModel = (primary.id || '').replace(/\[1m\]$/i, '');
      writeFileAtomic(targetFile, `${JSON.stringify(existing, null, 2)}\n`);
      log(`  ✓ Pi 项目级配置已对齐默认订阅模型（${existing.defaultProvider}/${existing.defaultModel}）: ${targetFile}`);
    }
    return;
  }

  // 声明式渲染：仅写入 agentDefaults.pi 中显式声明的托管键，未声明键（如 thinkingLevel）与用户键原样保留
  const next = applyManagedKeys(
    existing,
    {
      defaultProvider: defaults.provider,
      defaultModel: defaults.model,
      defaultThinkingLevel: defaults.thinkingLevel,
    },
    MANAGED_KEYS.piProject,
  );
  const content = `${JSON.stringify(next, null, 2)}\n`;
  if (fs.existsSync(targetFile) && fs.readFileSync(targetFile, 'utf-8') === content) return;
  assertUntrackedOutput(wt.path, '.pi/settings.json');
  if (writeIfChangedAtomic(targetFile, content)) {
    log(`  ✓ Pi 项目级配置已按 agentDefaults 对齐（${defaults.provider}/${defaults.model}）: ${targetFile}`);
  }
}

/**
 * Pi 项目级 MCP 独立于 settings.json；把私仓 opt-in 的 server 合并进 .pi/mcp.json。
 * 普通 sync 不触碰未启用项；显式关闭只移除对应条目，保留其它 Pi MCP。
 */
export function syncPiProjectMcp(wt, { enable = [], disable = [] } = {}) {
  const targetDir = path.join(wt.path, '.pi');
  const targetFile = path.join(targetDir, 'mcp.json');
  if (enable.length === 0 && disable.length === 0 && !fs.existsSync(targetFile)) {
    return { changed: false };
  }

  let doc = {};
  if (fs.existsSync(targetFile)) {
    try {
      doc = JSON.parse(fs.readFileSync(targetFile, 'utf-8'));
    } catch (err) {
      throw new Error(`Pi 项目级 MCP 配置解析失败 (${targetFile}): ${err.message}`);
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error(`Pi 项目级 MCP 配置根节点必须为 JSON 对象 (${targetFile})`);
    }
  }
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
    doc.mcpServers = {};
  }

  const before = JSON.stringify(doc);
  for (const name of disable) delete doc.mcpServers[name];
  const enabledNames = [];
  for (const entry of enable) {
    if (!entry || !entry.name || !entry.server) continue;
    if (!doc.mcpServers[entry.name]) {
      doc.mcpServers[entry.name] = { ...entry.server };
      enabledNames.push(entry.name);
    }
  }
  if (before === JSON.stringify(doc)) return { changed: false };

  assertUntrackedOutput(wt.path, '.pi/mcp.json');
  fs.mkdirSync(targetDir, { recursive: true });
  writeIfChangedAtomic(targetFile, `${JSON.stringify(doc, null, 2)}\n`);
  if (enabledNames.length > 0) log(`  ✓ Pi 项目级 MCP 已就绪: ${enabledNames.join('/')}`);
  if (disable.length > 0) log(`  ↧ Pi 项目级 MCP 已移除: ${disable.join('/')}`);
  return { changed: true };
}

function syncCodeBuddyModels(wt, rootDir, subs, slotKey, cfg = {}) {
  const tplPath = path.join(rootDir, '.codebuddy', 'models.template.json');
  const targetPath = path.join(wt.path, '.codebuddy', 'models.json');
  if (isGlobalModelPoolActive() && cfg.projectModelPool !== true) {
    if (fs.existsSync(targetPath) && !isGitTracked(wt.path, '.codebuddy/models.json')) {
      fs.rmSync(targetPath, { force: true });
      log('  ↧ 已清理项目级 .codebuddy/models.json（全局模型池模式，统一使用 ~/.codebuddy/models.json）');
    }
    return;
  }
  if (!fs.existsSync(tplPath)) return;
  if (!fs.existsSync(path.join(wt.path, '.codebuddy'))) return;

  assertUntrackedOutput(wt.path, '.codebuddy/models.json');
  let rendered = fs.readFileSync(tplPath, 'utf-8').replace(/^\s*\/\/.*$/gm, '');
  rendered = rendered.replaceAll('{{SUBSCRIPTION_MODELS}}', renderCodeBuddyModels(subs));
  rendered = applySlotKeyPlaceholders(rendered, subs, slotKey);
  const jsonOnly = rendered.replace(/,(\s*[}\]])/g, '$1');

  writeIfChangedAtomic(targetPath, jsonOnly);
  log(`  ✓ CodeBuddy 模型池 models.json 已就绪（多账号池绑定 ${slotKey ? '槽位专属' : '默认'} Key）`);
}

export async function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const privateHooks = await loadOptionalPrivateHooks(SCRIPTS_DIR);
  const rootDir = findMainRepo(cwd);
  const worktrees = listWorktrees(rootDir);

  log(`以主工作区 [${rootDir}] 为母本启动项目层与槽位同构扩散同步...`);

  const cfg = loadAgentsConfig(rootDir);
  const keyPoolMap = loadKeyPool(rootDir, cfg, privateHooks);
  const extraLimits = privateHooks.EXTRA_MODEL_LIMITS || {};
  const subscriptions = loadSubscriptions(rootDir, cfg, extraLimits);
  const hasSubs = subscriptions.length > 0;
  if (hasSubs) {
    log(`订阅快照解析：${subscriptions.map((s) => s.name).join(', ')}`);
  } else {
    log('⚠ 未解析到任何订阅快照（settings.*.json），降级为仅补链模式（多人库照 *.sample 建快照后重跑）');
  }

  const profiles = buildProfilesFromConfig(cfg.mcp || {});
  const allManagedMcpNames = new Set(Object.values(profiles).flatMap((reg) => Object.keys(reg || {})));
  const fallbackProfile = getFallbackProfile(cfg.mcp || {}, profiles);
  const mcpState = loadMcpState(rootDir, { defaultGlobalDisabled: privateHooks.DEFAULT_GLOBAL_DISABLED || [] });

  let privatePresetSource = {};
  try {
    if (typeof privateHooks.loadModelPresets === 'function') {
      privatePresetSource = privateHooks.loadModelPresets(rootDir) || {};
    }
  } catch {}
  const globalPoolMeta = (() => {
    try { return readGlobalPoolMeta(); } catch { return {}; }
  })();
  const modelPresets = normalizeModelPresets({
    presets: {
      ...(globalPoolMeta.modelPresets || {}),
      ...(cfg.modelPresets || {}),
      ...(privatePresetSource.presets || {}),
    },
    globalAgentDefaults: privatePresetSource.globalAgentDefaults || globalPoolMeta.globalAgentDefaults || {},
    defaultPreset: privatePresetSource.defaultPreset || globalPoolMeta.defaultPreset || 'default',
  });
  const presetMode = Boolean(
    Object.keys(privatePresetSource.presets || {}).length ||
    Object.keys(globalPoolMeta.modelPresets || {}).length ||
    Object.keys(cfg.modelPresets || {}).length ||
    cfg.modelPreset ||
    Object.keys(cfg.modelAgentPresets || {}).length ||
    mcpState.projectModelPreset ||
    Object.keys(mcpState.projectAgentPresets || {}).length ||
    Object.keys(mcpState.slotModelPresets || {}).length,
  );
  const modelState = {
    ...mcpState,
    globalModelPreset: mcpState.globalModelPreset || globalPoolMeta.globalModelPreset || privatePresetSource.defaultPreset || 'default',
  };
  if (presetMode) {
    log(`模型预设模式：global=${modelState.globalModelPreset}，project=${mcpState.projectModelPreset || cfg.modelPreset || '继承全局'}，slot 覆盖=${Object.keys(mcpState.slotModelPresets || {}).length}`);
  }
  const projectMcpOptIns = privateHooks.PROJECT_MCP_OPT_INS && typeof privateHooks.PROJECT_MCP_OPT_INS === 'object'
    ? privateHooks.PROJECT_MCP_OPT_INS
    : {};
  const toggledProjectMcp = [];
  for (const [name, def] of Object.entries(projectMcpOptIns)) {
    const on = Boolean(def.onFlag) && argv.includes(def.onFlag);
    const off = Boolean(def.offFlag) && argv.includes(def.offFlag);
    if (on && off) throw new Error(`${def.onFlag} 与 ${def.offFlag} 不能同时使用`);
    if (!on && !off) continue;
    const stateKey = def.stateKey || name;
    patchMachineState(rootDir, { [stateKey]: on });
    mcpState[stateKey] = on;
    toggledProjectMcp.push({ name, enabled: on });
    log(`${def.label || name} 项目级 MCP：${on ? '已启用并持久化' : '已显式关闭'}（后续 sync 无需重复传参）`);
  }
  const injectedProjectMcp = {};
  const disabledProjectMcp = [];
  for (const [name, def] of Object.entries(projectMcpOptIns)) {
    const stateKey = def.stateKey || name;
    if (mcpState[stateKey] === true && def.server) injectedProjectMcp[name] = def.server;
    if (toggledProjectMcp.some((t) => t.name === name && !t.enabled)) disabledProjectMcp.push(name);
  }
  const mcpKeys = buildMcpKeys(cfg, mcpState, subscriptions, privateHooks);
  log(`MCP 档位：${mcpState.profile || '无'}（禁用：${mcpState.disabled.join('/') || '无'}）`);

  log(`检测到 ${worktrees.length} 个工作区槽位:`);
  for (const wt of worktrees) log(`  - ${wt.path}${wt.branch ? ` (${wt.branch})` : ''}`);
  console.log('');

  const host = os.hostname();
  let rotationSalt = mcpState.slotRotationSalt || '';
  const hasPool = Object.keys(keyPoolMap).length > 0;
  const wantRotate = argv.includes('--rotate') || argv.some((a) => a.startsWith('--rotate-'));
  if (hasPool && wantRotate) {
    let currentKey = '';
    const mainLocalSettings = path.join(worktrees[0].path, '.claude', 'settings.local.json');
    if (fs.existsSync(mainLocalSettings)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mainLocalSettings, 'utf-8'));
        currentKey = parsed.env?.ANTHROPIC_AUTH_TOKEN || '';
      } catch {}
    }
    const rotated = rotateSlotSalt({
      host,
      wtPath: worktrees[0].path,
      accounts: keyPoolMap,
      currentKey,
      currentSalt: rotationSalt,
    });
    rotationSalt = rotated.salt;
    patchMachineState(rootDir, { slotRotationSalt: rotationSalt });
    log(`↻ 已持久化轮换多账号池 salt（${rotationSalt}）`);
  }
  if (!hasPool) {
    log('ℹ 多账号池未启用或为空，使用订阅快照默认 Key');
  }

  const mcpFailures = [];

  for (const wt of worktrees) {
    log(`➜ 正在补链与广播配置: ${wt.path}`);
    const agentsRoot = path.join(wt.path, '.agents');
    const resolvedSsot = {};
    for (const sub of ['rules', 'skills']) {
      const wtSub = path.join(agentsRoot, sub);
      const mainSub = path.join(rootDir, '.agents', sub);
      if (fs.existsSync(wtSub)) {
        resolvedSsot[sub] = wtSub;
      } else if (wt.path !== rootDir && fs.existsSync(mainSub)) {
        // public 档下 .agents/skills/ 等不入库：子 worktree 缺失时若未受 Git 追踪，自动链回主仓 SSOT
        const relAgentsSub = `.agents/${sub}`;
        if (!isGitTracked(wt.path, relAgentsSub)) {
          let st = null;
          try { st = fs.lstatSync(wtSub); } catch {}
          if (!st || st.isSymbolicLink()) {
            ensureLink(wtSub, mainSub);
          }
        }
        resolvedSsot[sub] = fs.existsSync(wtSub) ? wtSub : mainSub;
      }
    }
    if (!resolvedSsot.rules && !resolvedSsot.skills) {
      log('  ⚠ 缺少 .agents/ SSOT（rules/skills），跳过本槽位，先完成基线同步');
      continue;
    }

    const linkedSubs = new Set();
    const missingSubs = new Set(['rules', 'skills']);
    for (const [dir, subDirs] of Object.entries(LINK_MAP)) {
      if (!agentDirActive(wt.path, dir)) continue;
      for (const sub of subDirs) {
        if (!resolvedSsot[sub]) continue;
        const relLink = `${dir}/${sub}`;
        assertUntrackedOutput(wt.path, relLink);
        ensureLink(path.join(wt.path, dir, sub), resolvedSsot[sub]);
        linkedSubs.add(sub);
        missingSubs.delete(sub);
      }
    }
    cleanupStaleLinks(wt.path);
    if (linkedSubs.size > 0) {
      const missingNote = missingSubs.size > 0 ? `（未发现 ${Array.from(missingSubs).join('/')} 源目录，已跳过）` : '';
      log(`  ✓ 链接已就绪（${Array.from(linkedSubs).join('/')}）${missingNote}`);
    } else {
      log('  ⚠ 未建立任何 rules/skills 链接（源目录不存在）');
    }
    if (!hasSubs) {
      log('  ⚠ 无订阅快照，跳过本槽位配置渲染（仅补链）');
      continue;
    }

    const modelSlotKey = slotKeyFor(rootDir, wt.path);
    const effectiveModel = presetMode
      ? buildEffectiveModelState({
          presets: modelPresets,
          subscriptions,
          state: modelState,
          cfg,
          slotKey: modelSlotKey,
          modelLimits: globalPoolMeta.modelLimits || {},
        })
      : null;
    const modelCtx = effectiveModel
      ? { presetMode: true, slotKey: modelSlotKey, agents: effectiveModel.agents }
      : null;
    if (effectiveModel) {
      const stateDoc = renderModelStateFile({
        rootDir,
        worktreePath: wt.path,
        state: modelState,
        cfg,
        effective: effectiveModel,
      });
      assertUntrackedOutput(wt.path, MODEL_STATE_FILE);
      if (writeIfChangedAtomic(path.join(wt.path, MODEL_STATE_FILE), `${JSON.stringify(stateDoc, null, 2)}\n`)) {
        log(`  ✓ 模型预设状态已渲染（${Object.entries(stateDoc.agents).map(([a, v]) => `${a}=${v.preset}`).join(' / ')}）: ${MODEL_STATE_FILE}`);
      }
    }

    const pickedAccount = hasPool
      ? pickRendezvousAccount(slotSeed(host, wt.path, rotationSalt), keyPoolMap)
      : { accountName: '', key: '' };
    const accountName = pickedAccount.accountName;
    const slotKey = pickedAccount.key;

    const mcpResult = syncMcpConfigs(wt, mcpState, mcpKeys, cfg.mcp, profiles, fallbackProfile, {
      injectedServers: injectedProjectMcp,
      disableServers: disabledProjectMcp,
    });
    if (mcpResult.skipped) {
      mcpFailures.push(`${wt.path}: MCP 档位 [${mcpResult.profile}] 缺密钥 ${mcpResult.missing.join('/')}`);
    }

    // Claude Code 运行时配置（.claude/settings.local.json，gitignored；绝不改写 tracked .claude/settings.json）
    const localSettings = path.join(wt.path, '.claude', 'settings.local.json');
    const snapshotByName = Object.fromEntries(subscriptions.map((s) => [s.name, s]));
    const finalDisabled = mcpResult.skipped ? null : Array.from(new Set(mcpResult.regDisabled || []));
    let localCfg = null;
    if (fs.existsSync(localSettings)) {
      try {
        localCfg = JSON.parse(fs.readFileSync(localSettings, 'utf-8'));
      } catch (e) {
        throw new Error(`Claude Code settings.local.json 解析失败 (${localSettings}): ${e.message}`);
      }
      if (!localCfg || typeof localCfg !== 'object' || Array.isArray(localCfg)) {
        throw new Error(`Claude Code settings.local.json 根节点必须为 JSON 对象 (${localSettings})`);
      }
    }
    let localChanged = false;
    if (modelCtx) {
      if (!localCfg) localCfg = {};
      const claude = modelCtx.agents?.claude;
      const override = claude?.override;
      const target = claude?.target;
      if (override && target && !target.missing) {
        const sub = snapshotByName[target.subscription] || subscriptions.find((s) => s.name === target.subscription);
        if (!sub) {
          log(`  ⚠ Claude 项目预设 [${override.preset}] 缺少订阅快照: ${target.subscription}`);
        } else {
          const fresh = buildLocalFromSnapshot(sub);
          if (target.slot && target.model) {
            const envKey = `ANTHROPIC_DEFAULT_${target.slot.toUpperCase()}_MODEL`;
            const currentBase = String(fresh.env?.[envKey] || '').replace(/\[1m\]$/i, '');
            if (currentBase !== target.model) {
              fresh.env[envKey] = String(fresh.env?.[envKey] || '').endsWith('[1m]')
                ? `${target.model}[1m]`
                : target.model;
            }
          }
          const preservedEnv = Object.fromEntries(
            Object.entries(localCfg.env || {}).filter(([k]) => !k.startsWith('ANTHROPIC_')),
          );
          const nextEnv = { ...preservedEnv, ...fresh.env };
          if (JSON.stringify(localCfg.env || {}) !== JSON.stringify(nextEnv)) {
            localCfg.env = nextEnv;
            localChanged = true;
          }
          for (const key of ['model', 'effortLevel', 'hasCompletedOnboarding']) {
            if (key in fresh && localCfg[key] !== fresh[key]) {
              localCfg[key] = fresh[key];
              localChanged = true;
            }
          }
          const slotMarkers = cfg.mcp?.slotUrlMarkers || [];
          if (slotKey && slotMarkers.some((m) => String(sub.baseURL || '').includes(m))) {
            if (localCfg.env?.ANTHROPIC_AUTH_TOKEN !== slotKey) {
              localCfg.env = localCfg.env || {};
              localCfg.env.ANTHROPIC_AUTH_TOKEN = slotKey;
              localChanged = true;
              log(`  ✓ settings.local.json 已绑定槽位专属订阅 Key（${accountName}）`);
            }
          }
          log(`  ✓ settings.local.json 已按项目预设 [${override.preset}] 覆盖（${target.subscription}/${target.model}）`);
        }
      } else {
        if (localCfg.env && typeof localCfg.env === 'object') {
          const nextEnv = Object.fromEntries(
            Object.entries(localCfg.env).filter(([k]) => !k.startsWith('ANTHROPIC_')),
          );
          if (Object.keys(nextEnv).length !== Object.keys(localCfg.env).length) {
            if (Object.keys(nextEnv).length > 0) localCfg.env = nextEnv;
            else delete localCfg.env;
            localChanged = true;
          }
        }
        for (const key of ['model', 'effortLevel']) {
          if (key in localCfg) {
            delete localCfg[key];
            localChanged = true;
          }
        }
        if (localChanged) log('  ✓ settings.local.json 已清除项目模型覆盖（继承全局默认）');
      }
    } else {
      if (!localCfg) {
        const defaultSub = snapshotByName[cfg.defaultSubscription];
        if (defaultSub) {
          localCfg = buildLocalFromSnapshot(defaultSub);
          localChanged = true;
          log(`  ✓ settings.local.json 缺失，已从默认订阅 [${cfg.defaultSubscription}] 快照自愈生成`);
        }
      } else {
        const currentUrl = localCfg.env?.ANTHROPIC_BASE_URL || '';
        // 前缀重叠订阅按归一化 baseURL 具体度（长度降序）筛选；同 URL 多候选时按槽位模型（剥 [1m] 后）做二级消歧，
        // 无法唯一消歧时显式跳过，绝不盲目覆写。
        let matched = null;
        let ambiguousMatch = false;
        if (currentUrl) {
          const prefixHits = subscriptions
            .map((s) => ({ sub: s, normBase: s.baseURL.replace(/\/$/, '') }))
            .filter(({ normBase }) => currentUrl.startsWith(normBase))
            .sort((a, b) => b.normBase.length - a.normBase.length);
          if (prefixHits.length > 0) {
            const topLen = prefixHits[0].normBase.length;
            const candidates = prefixHits.filter((h) => h.normBase.length === topLen).map((h) => h.sub);
            if (candidates.length === 1) {
              matched = candidates[0];
            } else {
              const stripSuffix = (id) => (typeof id === 'string' ? id.replace(/\[[^\]]*\]\s*$/, '') : '');
              const curSlots = {
                haiku: stripSuffix(localCfg.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL),
                sonnet: stripSuffix(localCfg.env?.ANTHROPIC_DEFAULT_SONNET_MODEL),
                opus: stripSuffix(localCfg.env?.ANTHROPIC_DEFAULT_OPUS_MODEL),
              };
              const scored = candidates.map((s) => {
                let score = 0;
                for (const k of ['haiku', 'sonnet', 'opus']) {
                  if (curSlots[k] && s.slotsBase?.[k] && curSlots[k] === s.slotsBase[k]) score++;
                }
                return { sub: s, score };
              });
              const maxScore = Math.max(...scored.map((x) => x.score));
              const topScored = maxScore > 0 ? scored.filter((x) => x.score === maxScore) : [];
              if (topScored.length === 1) {
                matched = topScored[0].sub;
              } else {
                ambiguousMatch = true;
                log(`  ⚠ settings.local.json 存在多个同 baseURL 候选订阅 (${candidates.map((c) => c.name).join(', ')}) 且槽位模型无法唯一消歧，跳过 env 刷新`);
              }
            }
          }
        }
        const slotMarkers = cfg.mcp?.slotUrlMarkers || [];
        const isPooledEndpoint =
          (matched && slotMarkers.some((m) => matched.baseURL.includes(m))) ||
          (!matched && slotMarkers.some((m) => currentUrl.includes(m)));
        if (isPooledEndpoint) {
          if (slotKey && localCfg.env?.ANTHROPIC_AUTH_TOKEN !== slotKey) {
            localCfg.env = localCfg.env || {};
            localCfg.env.ANTHROPIC_AUTH_TOKEN = slotKey;
            localChanged = true;
            log(`  ✓ settings.local.json 已校准为槽位专属订阅 Key（绑定账号 ${accountName}）`);
          }
        } else if (!ambiguousMatch && (matched || currentUrl === '')) {
          const sub = matched || snapshotByName[cfg.defaultSubscription];
          if (sub) {
            const freshEnv = buildLocalFromSnapshot(sub).env;
            const mergedEnv = { ...(localCfg.env || {}), ...freshEnv };
            if (JSON.stringify(localCfg.env) !== JSON.stringify(mergedEnv)) {
              localCfg.env = mergedEnv;
              localChanged = true;
              log(`  ✓ settings.local.json env 块已刷新对齐 ${sub.name} 快照（自定义 env 与 permissions 已保留）`);
            }
          }
        }
      }

    }

    if (localCfg && finalDisabled !== null) {
      const customDisabled = (Array.isArray(localCfg.disabledMcpjsonServers) ? localCfg.disabledMcpjsonServers : [])
        .filter((n) => !allManagedMcpNames.has(n));
      const mergedDisabled = Array.from(new Set([...customDisabled, ...finalDisabled]));
      if (JSON.stringify(localCfg.disabledMcpjsonServers || []) !== JSON.stringify(mergedDisabled)) {
        localCfg.disabledMcpjsonServers = mergedDisabled;
        localChanged = true;
        log(`  ✓ Claude Code settings.local.json disabledMcpjsonServers 已对齐（${mergedDisabled.join('/') || '空'}）`);
      }
    }

    if (localCfg && localChanged) {
      assertUntrackedOutput(wt.path, '.claude/settings.local.json');
      writeFileAtomic(localSettings, `${JSON.stringify(localCfg, null, 2)}\n`);
    }

    // CodeBuddy MCP 启停清单 + 项目级模型覆盖（.codebuddy/settings.local.json，存在即接管）
    if (fs.existsSync(path.join(wt.path, '.codebuddy'))) {
      const cbLocalSettings = path.join(wt.path, '.codebuddy', 'settings.local.json');
      let cbLocal = { enabledMcpjsonServers: [], disabledMcpjsonServers: [] };
      if (fs.existsSync(cbLocalSettings)) {
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(cbLocalSettings, 'utf-8'));
        } catch (e) {
          throw new Error(`CodeBuddy settings.local.json 解析失败 (${cbLocalSettings}): ${e.message}`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(`CodeBuddy settings.local.json 根节点必须为 JSON 对象 (${cbLocalSettings})`);
        }
        cbLocal = {
          ...parsed,
          enabledMcpjsonServers: Array.isArray(parsed.enabledMcpjsonServers) ? parsed.enabledMcpjsonServers : [],
          disabledMcpjsonServers: Array.isArray(parsed.disabledMcpjsonServers) ? parsed.disabledMcpjsonServers : [],
        };
      }
      const before = JSON.stringify(cbLocal);
      let mcpChanged = false;
      if (mcpResult.skipped) {
        log(`  ⚠ CodeBuddy settings.local.json 保留既有 MCP 启停清单（因 MCP 缺密钥跳过覆写）`);
      } else {
        const allServerNames = Object.keys(mcpResult.allServers || {});
        const newEnabled = Array.from(new Set(allServerNames));
        const customCbDisabled = cbLocal.disabledMcpjsonServers.filter((n) => !allManagedMcpNames.has(n));
        const newDisabled = Array.from(new Set([...customCbDisabled, ...(finalDisabled || [])]));
        mcpChanged =
          JSON.stringify(cbLocal.enabledMcpjsonServers) !== JSON.stringify(newEnabled) ||
          JSON.stringify(cbLocal.disabledMcpjsonServers) !== JSON.stringify(newDisabled);
        cbLocal.enabledMcpjsonServers = newEnabled;
        cbLocal.disabledMcpjsonServers = newDisabled;
      }
      let modelChanged = false;
      let nextModel = null;
      if (modelCtx) {
        const cb = modelCtx.agents?.codebuddy;
        const override = cb?.override;
        const target = cb?.target;
        nextModel = override && target && !target.missing ? target.nativeModel : null;
        if (nextModel) {
          if (cbLocal.model !== nextModel) {
            cbLocal.model = nextModel;
            modelChanged = true;
          }
        } else if ('model' in cbLocal) {
          delete cbLocal.model;
          modelChanged = true;
        }
      }
      if (JSON.stringify(cbLocal) !== before) {
        assertUntrackedOutput(wt.path, '.codebuddy/settings.local.json');
        writeFileAtomic(cbLocalSettings, `${JSON.stringify(cbLocal, null, 2)}\n`);
        if (mcpChanged) {
          log(`  ✓ CodeBuddy MCP 启停清单已校准（enabled: ${cbLocal.enabledMcpjsonServers.join('/') || '无'}；disabled: ${cbLocal.disabledMcpjsonServers.join('/') || '无'}）`);
        }
        if (modelChanged) {
          log(nextModel
            ? `  ✓ CodeBuddy 项目模型已按预设覆盖（${nextModel}）`
            : '  ✓ CodeBuddy 项目模型覆盖已清除（继承全局默认）');
        }
      }
    }

    stripReadFence(wt.path, localSettings);

    syncOpenCodeConfig(wt, rootDir, subscriptions, slotKey, mcpResult, mcpState, mcpKeys, cfg, profiles, fallbackProfile, modelCtx);
    syncCodeBuddyModels(wt, rootDir, subscriptions, slotKey, cfg);
    syncCodexProjectConfig(wt, mcpResult);
    syncCodexProjectHome(wt, modelCtx);
    syncPiProjectConfig(wt, rootDir, subscriptions, cfg, modelCtx);
    const piEnable = [];
    for (const [name, def] of Object.entries(projectMcpOptIns)) {
      if (mcpState[def.stateKey || name] === true && def.piServer) piEnable.push({ name, server: def.piServer });
    }
    const piDisable = toggledProjectMcp
      .filter((t) => !t.enabled && projectMcpOptIns[t.name]?.piServer)
      .map((t) => t.name);
    if (piEnable.length > 0 || piDisable.length > 0) syncPiProjectMcp(wt, { enable: piEnable, disable: piDisable });
  }

  console.log('');
  if (mcpFailures.length > 0) {
    console.error(`[AgentsSync] ✗ MCP 渲染存在 ${mcpFailures.length} 处缺密钥失败（其余平面已完成同步，既有 MCP 配置已保护）：`);
    for (const f of mcpFailures) console.error(`  - ${f}`);
    process.exitCode = 1;
    return { ok: false, mcpFailures };
  }
  log('🎉 所有项目工作区与 Worktree 槽位的 Agent 链接与同构配置已全量补齐！');
  return { ok: true, mcpFailures: [] };
}

if (isDirectRun(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(`[AgentsSync Error] ${err.message}`);
    process.exit(1);
  }
}

export { listWorktrees, loadMcpState };
