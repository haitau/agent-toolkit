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
    projectLinks: [],
    linkStrategy: 'native',
  },
};

// ============ 2. 项目级 MCP 档位注册表 ============
function interpolate(tpl, vars) {
  return String(tpl).replace(/\$\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
}

export function buildProfilesFromConfig(mcpCfg = {}) {
  const profiles = {};
  for (const [profileName, servers] of Object.entries(mcpCfg.profiles || {})) {
    const factories = {};
    for (const [serverName, def] of Object.entries(servers || {})) {
      factories[serverName] = (keys = {}) => {
        const vars = { ...mcpCfg, ...keys };
        if (def.type === 'stdio') {
          const cfg = {
            type: 'stdio',
            command: def.command,
            args: (def.args || []).map((a) => interpolate(a, vars)),
          };
          if (def.env) {
            cfg.env = Object.fromEntries(
              Object.entries(def.env).map(([k, v]) => [k, interpolate(v, vars)]),
            );
          }
          return cfg;
        }
        const cfg = { type: 'http', url: interpolate(def.url, vars) };
        if (def.token) cfg.headers = { Authorization: `Bearer ${interpolate(def.token, vars)}` };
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
      blocks.push(
        `${JSON.stringify(name)}: {\n` +
        `            "type": "local",\n` +
        `            "command": [${[cmd, ...args].map((x) => JSON.stringify(x)).join(', ')}],\n` +
        `            "environment": {\n` +
        `              ${envLines}\n` +
        `            }\n` +
        `          }`,
      );
    } else if (cfg.type === 'http' || cfg.type === 'remote' || cfg.type === 'sse' || (!cfg.type && (cfg.url || cfg.serverUrl))) {
      const targetUrl = cfg.url || cfg.serverUrl;
      const headerLines = Object.entries(cfg.headers || {})
        .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
        .join(',\n            ');
      const oauthLine = cfg.headers && Object.keys(cfg.headers).length > 0 ? `,\n            "oauth": false` : '';
      blocks.push(
        `${JSON.stringify(name)}: {\n` +
        `            "type": "remote",\n` +
        `            "url": ${JSON.stringify(targetUrl)},\n` +
        `            "headers": {\n` +
        `              ${headerLines}\n` +
        `            }${oauthLine}\n` +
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

export function renderCodexMcpToml(allServers) {
  if (!allServers || Object.keys(allServers).length === 0) return '';
  const lines = [];
  for (const [name, cfg] of Object.entries(allServers)) {
    lines.push(`[mcp_servers.${formatTomlKey(name)}]`);
    for (const [k, v] of Object.entries(cfg)) {
      if (k === 'type') continue;
      // Claude .mcp.json 的 headers 键对应 Codex 原生 http_headers
      const tomlKey = formatTomlKey(k === 'headers' ? 'http_headers' : k);
      if (Array.isArray(v)) {
        lines.push(`${tomlKey} = [${v.map((x) => JSON.stringify(x)).join(', ')}]`);
      } else if (typeof v === 'object' && v !== null) {
        const inner = Object.entries(v)
          .map(([ik, iv]) => `${formatTomlKey(ik)} = ${JSON.stringify(iv)}`)
          .join(', ');
        lines.push(`${tomlKey} = { ${inner} }`);
      } else {
        lines.push(`${tomlKey} = ${JSON.stringify(v)}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}
