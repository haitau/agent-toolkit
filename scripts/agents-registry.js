#!/usr/bin/env node
//
// agents-registry.js — 项目级 Agent 适配器与 MCP 格式转换注册表（SSOT，零私词）
//
// 职责：
//   1. AGENTS_REGISTRY: 各 Agent 项目级目录与软链策略
//   2. MCP_PROFILES: 基于 agents.config.json#mcp.profiles 的数据驱动工厂
//   3. MCP 状态读写（基于 agents-core 增量 Store，绝不丢失其它域字段）
//   4. 全系项目级 MCP 协议转换（Claude/.mcp.json / OpenCode / Antigravity / Codex TOML）
//
import { loadAgentsConfig } from './agents-config.js';
import {
  STATE_FILE,
  LEGACY_STATE_FILE,
  findMainRepo,
  readMachineState,
  patchMachineState,
} from './agents-core.js';

export { STATE_FILE, LEGACY_STATE_FILE };

// ============ 1. 项目级 Agent 适配器矩阵 ============
export const AGENTS_REGISTRY = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    projectDir: '.claude',
    projectLinks: ['rules', 'skills'],
    linkStrategy: 'symlink',
  },
  agy: {
    id: 'agy',
    name: 'Antigravity (AGY)',
    projectDir: null,
    projectLinks: [],
    linkStrategy: 'native',
  },
  codebuddy: {
    id: 'codebuddy',
    name: 'CodeBuddy',
    projectDir: '.codebuddy',
    projectLinks: ['rules', 'skills'],
    linkStrategy: 'symlink',
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    projectDir: '.opencode',
    projectLinks: [],
    linkStrategy: 'native-skills-only',
  },
  pi: {
    id: 'pi',
    name: 'Pi',
    projectDir: '.pi',
    projectLinks: [],
    linkStrategy: 'native-skills-only',
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    projectDir: '.codex',
    projectLinks: ['skills'],
    linkStrategy: 'symlink',
  },
};

// ============ 2. 项目级 MCP 档位注册表 ============
const VALID_MCP_TYPES = new Set(['stdio', 'http', 'sse']);

function interpolate(tpl, vars) {
  return String(tpl).replace(/\$\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
}

function collectUnresolvedVars(val, out = new Set()) {
  if (typeof val === 'string') {
    for (const m of val.matchAll(/\$\{(\w+)\}/g)) out.add(m[1]);
  } else if (Array.isArray(val)) {
    for (const item of val) collectUnresolvedVars(item, out);
  } else if (val && typeof val === 'object') {
    for (const v of Object.values(val)) collectUnresolvedVars(v, out);
  }
  return out;
}

function assertNoUnresolvedVars(cfg, profileName, serverName) {
  const unresolved = Array.from(collectUnresolvedVars(cfg));
  if (unresolved.length > 0) {
    throw new Error(
      `MCP 档位 [${profileName}] 服务 [${serverName}] 存在未解析变量: ${unresolved.map((v) => `\${${v}}`).join(', ')}`,
    );
  }
}

export function validateMcpProfilesConfig(mcpCfg = {}) {
  const issues = [];
  for (const [profileName, servers] of Object.entries(mcpCfg.profiles || {})) {
    const declared = new Set(mcpCfg.requiredKeys?.[profileName] || []);
    for (const [serverName, def] of Object.entries(servers || {})) {
      if (!def || typeof def !== 'object') continue;
      for (const v of collectUnresolvedVars(def)) {
        if (mcpCfg[v] === undefined && !declared.has(v)) {
          issues.push({ profile: profileName, server: serverName, variable: v });
        }
      }
    }
  }
  return issues;
}

export function buildProfilesFromConfig(mcpCfg = {}) {
  const profiles = {};
  for (const [profileName, servers] of Object.entries(mcpCfg.profiles || {})) {
    const factories = {};
    for (const [serverName, def] of Object.entries(servers || {})) {
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        throw new Error(`MCP 档位 [${profileName}] 服务 [${serverName}] 定义必须为对象`);
      }
      if (!VALID_MCP_TYPES.has(def.type)) {
        throw new Error(
          `MCP 档位 [${profileName}] 服务 [${serverName}] 的 type 无效: ${JSON.stringify(def.type)}（仅支持 stdio / http / sse）`,
        );
      }
      if (def.protocol !== undefined && !['legacy', 'auto', '2026-07-28'].includes(def.protocol)) {
        throw new Error(
          `MCP 档位 [${profileName}] 服务 [${serverName}] 的 protocol 无效: ${JSON.stringify(def.protocol)}（仅支持 legacy / auto / 2026-07-28）`,
        );
      }
      if (def.type === 'stdio') {
        const validCmd =
          (typeof def.command === 'string' && def.command.trim().length > 0) ||
          (Array.isArray(def.command) && def.command.length > 0 && def.command.every((x) => typeof x === 'string' && x.length > 0));
        if (!validCmd) {
          throw new Error(`MCP 档位 [${profileName}] 服务 [${serverName}] 缺少必填字段 command`);
        }
      } else {
        if (typeof def.url !== 'string' || def.url.trim().length === 0) {
          throw new Error(`MCP 档位 [${profileName}] 服务 [${serverName}] 缺少必填字段 url`);
        }
      }
      factories[serverName] = (keys = {}) => {
        const vars = { ...mcpCfg, ...keys };
        const attachCodexExtras = (cfg) => {
          for (const extraKey of ['startup_timeout_sec', 'tool_timeout_sec', 'env_vars', 'required', 'enabled']) {
            if (def[extraKey] !== undefined) cfg[extraKey] = def[extraKey];
          }
          return cfg;
        };
        if (def.type === 'stdio') {
          const cfg = {
            type: 'stdio',
            command: Array.isArray(def.command)
              ? def.command.map((a) => interpolate(a, vars))
              : interpolate(def.command, vars),
            args: (def.args || []).map((a) => interpolate(a, vars)),
          };
          if (def.env) {
            cfg.env = Object.fromEntries(
              Object.entries(def.env).map(([k, v]) => [k, interpolate(v, vars)]),
            );
          }
          if (def.protocol) cfg.protocol = def.protocol;
          attachCodexExtras(cfg);
          assertNoUnresolvedVars(cfg, profileName, serverName);
          return cfg;
        }
        const cfg = { type: 'http', url: interpolate(def.url, vars) };
        if (def.token) cfg.headers = { Authorization: `Bearer ${interpolate(def.token, vars)}` };
        if (def.protocol) cfg.protocol = def.protocol;
        attachCodexExtras(cfg);
        assertNoUnresolvedVars(cfg, profileName, serverName);
        return cfg;
      };
    }
    profiles[profileName] = factories;
  }
  return profiles;
}

export function getMcpProfiles(rootDir = findMainRepo(process.cwd())) {
  const mcpCfg = loadAgentsConfig(rootDir).mcp || {};
  return buildProfilesFromConfig(mcpCfg);
}

export function getFallbackProfile(mcpCfg = {}, profiles = null) {
  const map = profiles || buildProfilesFromConfig(mcpCfg);
  if (mcpCfg.defaultProfile && map[mcpCfg.defaultProfile]) return mcpCfg.defaultProfile;
  return Object.keys(map)[0] || '';
}

// 兼容导出：按当前主仓加载的默认档位映射（显式传 rootDir 场景优先使用 getMcpProfiles(rootDir)）
export const MCP_PROFILES = getMcpProfiles();

// ============ 3. 机器状态读取与增量写入（保留全部未知字段） ============
export function loadMcpState(rootDir, { defaultGlobalDisabled = [] } = {}) {
  const mcpCfg = loadAgentsConfig(rootDir).mcp || {};
  const profiles = buildProfilesFromConfig(mcpCfg);
  const fallbackProfile = getFallbackProfile(mcpCfg, profiles);
  const raw = readMachineState(rootDir, {});

  return {
    ...raw,
    profile: profiles[raw.profile] ? raw.profile : fallbackProfile,
    disabled: Array.isArray(raw.disabled) ? raw.disabled : [...(mcpCfg.defaultDisabled || [])],
    slotKey: typeof raw.slotKey === 'string' ? raw.slotKey : '',
    slotRotationSalt: typeof raw.slotRotationSalt === 'string' ? raw.slotRotationSalt : '',
    globalDisabled: Array.isArray(raw.globalDisabled) ? raw.globalDisabled : [...defaultGlobalDisabled],
  };
}

export function writeMachineState(rootDir, patch) {
  return patchMachineState(rootDir, patch);
}

// ============ 4. 全系项目级 MCP 协议转换 ============
export function resolveMcpServers(state, keys, profiles = MCP_PROFILES, fallbackProfile = '') {
  const profileName = state.profile || fallbackProfile || Object.keys(profiles)[0] || '';
  const profile = profiles[profileName] || profiles[fallbackProfile] || {};
  const disabled = Array.isArray(state.disabled) ? state.disabled : [];
  const servers = {};
  for (const [name, make] of Object.entries(profile)) {
    if (disabled.includes(name)) continue;
    servers[name] = make(keys);
  }
  return servers;
}

export function generateMcpJson(state, keys, profiles = MCP_PROFILES, fallbackProfile = '') {
  return { mcpServers: resolveMcpServers(state, keys, profiles, fallbackProfile) };
}

export function renderOpenCodeMcp(stateOrServers, keys, profiles = MCP_PROFILES, fallbackProfile = '') {
  const servers =
    stateOrServers && typeof stateOrServers === 'object' && !('profile' in stateOrServers)
      ? stateOrServers
      : resolveMcpServers(stateOrServers, keys, profiles, fallbackProfile);
  const blocks = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg.type === 'stdio' || cfg.type === 'local' || (!cfg.type && cfg.command)) {
      const cmd = Array.isArray(cfg.command) ? cfg.command[0] : cfg.command;
      const args = Array.isArray(cfg.command) ? cfg.command.slice(1) : (cfg.args || []);
      const envObj = cfg.env || cfg.environment || {};
      const envLines = Object.entries(envObj)
        .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
        .join(',\n            ');
      const protocolLine = cfg.protocol ? `,\n            "protocol": ${JSON.stringify(cfg.protocol)}` : '';
      blocks.push(
        `${JSON.stringify(name)}: {\n` +
        `            "type": "local",\n` +
        `            "command": [${[cmd, ...args].map((x) => JSON.stringify(x)).join(', ')}],\n` +
        `            "environment": {\n` +
        `              ${envLines}\n` +
        `            }${protocolLine}\n` +
        `          }`,
      );
    } else if (cfg.type === 'http' || cfg.type === 'remote' || cfg.type === 'sse' || (!cfg.type && (cfg.url || cfg.serverUrl))) {
      const targetUrl = cfg.url || cfg.serverUrl;
      const headerLines = Object.entries(cfg.headers || {})
        .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
        .join(',\n            ');
      const oauthLine = cfg.headers && Object.keys(cfg.headers).length > 0 ? `,\n            "oauth": false` : '';
      const protocolLine = cfg.protocol ? `,\n            "protocol": ${JSON.stringify(cfg.protocol)}` : '';
      blocks.push(
        `${JSON.stringify(name)}: {\n` +
        `            "type": "remote",\n` +
        `            "url": ${JSON.stringify(targetUrl)},\n` +
        `            "headers": {\n` +
        `              ${headerLines}\n` +
        `            }${oauthLine}${protocolLine}\n` +
        `          }`,
      );
    }
  }
  return blocks.length ? blocks.join(',\n          ') + ',' : '';
}

export function generateAntigravityMcpJson(stateOrServers, keys, profiles = MCP_PROFILES, fallbackProfile = '') {
  const servers =
    stateOrServers && typeof stateOrServers === 'object' && !('profile' in stateOrServers)
      ? stateOrServers
      : resolveMcpServers(stateOrServers, keys, profiles, fallbackProfile);
  const agyServers = {};
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg.type === 'stdio' || cfg.type === 'local' || (!cfg.type && cfg.command)) {
      const cmd = Array.isArray(cfg.command) ? cfg.command[0] : cfg.command;
      const args = Array.isArray(cfg.command) ? cfg.command.slice(1) : (cfg.args || []);
      const envObj = cfg.env || cfg.environment || {};
      agyServers[name] = {
        command: cmd,
        args,
        ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
      };
    } else if (cfg.type === 'http' || cfg.type === 'remote' || cfg.type === 'sse' || (!cfg.type && (cfg.url || cfg.serverUrl))) {
      const targetUrl = cfg.url || cfg.serverUrl;
      agyServers[name] = {
        serverUrl: targetUrl,
        ...(cfg.headers ? { headers: cfg.headers } : {}),
      };
    }
  }
  return { mcpServers: agyServers };
}

export function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(String(key));
}

function isTomlPrimitive(v) {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
}

function normalizeCodexServerConfig(name, cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error(`Codex MCP [${name}] 配置必须为对象`);
  }
  const out = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (k === 'type' || v === undefined) continue;
    if (k === 'command' && Array.isArray(v)) {
      if (v.length === 0 || typeof v[0] !== 'string' || !v[0]) {
        throw new Error(`Codex MCP [${name}] command 数组不能为空且首项须为字符串`);
      }
      out.command = v[0];
      const rest = v.slice(1);
      out.args = [...rest, ...(Array.isArray(cfg.args) ? cfg.args : [])];
      continue;
    }
    if (k === 'args' && Array.isArray(cfg.command)) continue;
    if (k === 'environment') {
      if (cfg.env === undefined) out.env = v;
      continue;
    }
    if (k === 'serverUrl') {
      if (cfg.url === undefined) out.url = v;
      continue;
    }
    // protocol 为 OpenCode 专属字段，Codex 配置格式不识别
    if (k === 'protocol') continue;
    // Claude .mcp.json 的 headers 键对应 Codex 原生 http_headers
    const mappedKey = k === 'headers' ? 'http_headers' : k;
    out[mappedKey] = v;
  }
  return out;
}

export function renderCodexMcpToml(allServers) {
  if (!allServers || Object.keys(allServers).length === 0) return '';
  const lines = [];
  for (const [name, rawCfg] of Object.entries(allServers)) {
    const cfg = normalizeCodexServerConfig(name, rawCfg);
    lines.push(`[mcp_servers.${formatTomlKey(name)}]`);
    for (const [k, v] of Object.entries(cfg)) {
      const tomlKey = formatTomlKey(k);
      if (Array.isArray(v)) {
        if (!v.every((x) => isTomlPrimitive(x))) {
          throw new Error(`Codex MCP [${name}] 字段 [${k}] 包含不支持的嵌套对象数组，无法序列化为合法 TOML`);
        }
        lines.push(`${tomlKey} = [${v.map((x) => JSON.stringify(x)).join(', ')}]`);
      } else if (typeof v === 'object' && v !== null) {
        const entries = Object.entries(v);
        for (const [ik, iv] of entries) {
          if (!isTomlPrimitive(iv)) {
            throw new Error(`Codex MCP [${name}] 字段 [${k}.${ik}] 包含不支持的嵌套结构，无法序列化为合法 TOML`);
          }
        }
        const inner = entries
          .map(([ik, iv]) => `${formatTomlKey(ik)} = ${JSON.stringify(iv)}`)
          .join(', ');
        lines.push(`${tomlKey} = { ${inner} }`);
      } else if (isTomlPrimitive(v)) {
        lines.push(`${tomlKey} = ${JSON.stringify(v)}`);
      } else {
        throw new Error(`Codex MCP [${name}] 字段 [${k}] 的值类型不支持序列化为 TOML`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}
