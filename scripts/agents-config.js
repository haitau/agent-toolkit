#!/usr/bin/env node
//
// agents-config.js — 项目级参数装载器（SSOT：仓库根 agents.config.json，零依赖）
//
// 契约：
//   - DEFAULT_AGENTS_CONFIG 为完全中性的项目级默认值（与 toolkit-src/defaults.neutral.json 同源）
//   - 可选特性语义：配置无键或显式置 null 即禁用（如 keyPool）
//   - 深合并：项目配置可只覆盖个别键，数组整体替换
//
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_AGENTS_CONFIG = {
  mcp: {
    defaultProfile: '',
    defaultDisabled: [],
    keys: {},
    requiredKeys: {},
    slotUrlMarkers: [],
    profiles: {},
  },
  defaultSubscription: '',
  modelPreset: null,
  modelPresets: {},
  modelAgentPresets: {},
  agentDefaults: {},
  providers: {},
  modelLimits: {},
  opencodeModel: null,
  keyPool: null,
  worktree: {
    dirPrefix: {},
    residentSlots: [],
    collectPaths: ['.claude'],
    collectSuffix: '.json',
    mergeHints: [],
    mainBranch: 'master',
  },
  updates: {
    autoUpdate: false,
    sourceUrl: 'https://raw.githubusercontent.com/haitau/agent-toolkit/main',
  },
  skills: {
    registryPath: 'scripts/skills-sources.json',
    docsLedgerPath: '',
  },
};

function deepMerge(base, override) {
  const baseObj = base !== null && typeof base === 'object' && !Array.isArray(base);
  const overObj = override !== null && typeof override === 'object' && !Array.isArray(override);
  if (!baseObj || !overObj) return override === undefined ? base : override;
  const out = { ...base };
  for (const k of Object.keys(override)) {
    out[k] = k in base ? deepMerge(base[k], override[k]) : override[k];
  }
  return out;
}

export function loadAgentsConfig(rootDir) {
  const cfgPath = path.join(rootDir, 'agents.config.json');
  if (!fs.existsSync(cfgPath)) return deepMerge(DEFAULT_AGENTS_CONFIG, {});
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
  } catch (err) {
    throw new Error(`配置文件解析失败 (${cfgPath}): ${err.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`配置文件根节点必须为 JSON 对象 (${cfgPath})`);
  }
  return deepMerge(DEFAULT_AGENTS_CONFIG, raw);
}
