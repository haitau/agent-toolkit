#!/usr/bin/env node
//
// agents-model.js — 模型预设与作用域解析（中性内核，随 agent-toolkit 分发）
//
// 设计目标：
//   1. 将“订阅快照（endpoint/key/model slots）”与“模型预设（agent -> subscription/model）”解耦；
//   2. 统一 global / project / slot / session 四层作用域，优先级 session > slot > project > global；
//   3. 项目层只写 override；无 override 时由全局配置生效，避免全局切换被旧项目文件钉死；
//   4. 各 Agent 只负责把解析结果翻译成自己的原生配置（adapter 在项目同步器 / 全局同步器中）。
//
// 本文件必须保持 100% 通用：不包含任何私有订阅名、路径或凭据。
//
import path from 'node:path';

export const MODEL_AGENTS = ['claude', 'codex', 'opencode', 'pi', 'codebuddy'];
export const MODEL_STATE_FILE = '.model-preset.json';
export const CODEX_HOME_DIR = '.codex-home';

export function normalizeProviderName(name) {
  return String(name || '').replaceAll('.', '-');
}

export function stripCustomLocal(model) {
  return String(model || '').replace(/^custom-local:/, '');
}

/** 从 globalAgentDefaults 归一化出 default preset（无显式 default 时作为兜底）。 */
export function deriveDefaultPreset(globalAgentDefaults = {}) {
  const g = globalAgentDefaults && typeof globalAgentDefaults === 'object' ? globalAgentDefaults : {};
  const out = {};
  if (g.claude?.subscription) out.claude = { subscription: g.claude.subscription };
  if (g.codex?.provider || g.codex?.profile) {
    out.codex = {
      subscription: g.codex.provider || g.codex.profile,
      ...(g.codex.model ? { model: g.codex.model } : {}),
    };
  }
  if (g.opencode?.provider) {
    out.opencode = {
      subscription: g.opencode.provider,
      ...(g.opencode.model ? { model: g.opencode.model } : {}),
    };
  }
  if (g.pi?.provider) {
    out.pi = {
      subscription: g.pi.provider,
      ...(g.pi.model ? { model: g.pi.model } : {}),
    };
  }
  if (g.codebuddy?.provider) {
    out.codebuddy = {
      subscription: g.codebuddy.provider,
      ...(g.codebuddy.model ? { model: stripCustomLocal(g.codebuddy.model) } : {}),
    };
  }
  return out;
}

function normalizeEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return { subscription: entry };
  if (typeof entry !== 'object' || Array.isArray(entry)) return null;
  return { ...entry };
}

/**
 * 归一化 modelPresets：保证 default 始终存在；未显式声明的 default agent 从
 * globalAgentDefaults 派生，避免“默认”和“预设”两份真相漂移。
 */
export function normalizeModelPresets({ presets = {}, globalAgentDefaults = {}, defaultPreset = 'default' } = {}) {
  const out = {};
  for (const [name, preset] of Object.entries(presets || {})) {
    if (!name || !preset || typeof preset !== 'object' || Array.isArray(preset)) continue;
    const normalized = {};
    for (const agent of MODEL_AGENTS) {
      const entry = normalizeEntry(preset[agent]);
      if (entry) normalized[agent] = entry;
    }
    out[name] = normalized;
  }
  const derived = deriveDefaultPreset(globalAgentDefaults);
  out.default = { ...derived, ...(out.default || {}) };
  if (defaultPreset && defaultPreset !== 'default' && !out[defaultPreset]) {
    out[defaultPreset] = { ...out.default };
  }
  return out;
}

export function getPresetForAgent(presets, presetName, agent) {
  const name = presetName || 'default';
  const preset = presets?.[name] || presets?.default;
  return normalizeEntry(preset?.[agent]);
}

export function subscriptionFromSnapshot(name, snapshot) {
  const env = snapshot?.env || {};
  const stripWin = (id) => String(id || '').replace(/\[1m\]$/i, '');
  const slotsBase = {
    haiku: stripWin(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
    sonnet: stripWin(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
    opus: stripWin(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
  };
  const models = [];
  for (const key of ['haiku', 'sonnet', 'opus']) {
    const id = slotsBase[key];
    if (id && !models.some((m) => m.id === id)) models.push({ id });
  }
  return {
    name,
    providerName: normalizeProviderName(name),
    baseURL: env.ANTHROPIC_BASE_URL || '',
    token: env.ANTHROPIC_AUTH_TOKEN || '',
    slots: {
      haiku: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
      sonnet: env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
      opus: env.ANTHROPIC_DEFAULT_OPUS_MODEL || '',
    },
    slotsBase,
    models,
    defaultModel: slotsBase.sonnet || models[0]?.id || '',
    model: snapshot?.model || 'sonnet',
    effortLevel: snapshot?.effortLevel || 'high',
  };
}

export function subscriptionsFromSnapshots(snapshots) {
  return Object.entries(snapshots || {}).map(([name, snap]) => subscriptionFromSnapshot(name, snap));
}

export function findSubscription(subscriptions, target) {
  const wanted = target?.subscription || target?.provider || target?.profile;
  if (!wanted) return null;
  const norm = normalizeProviderName(wanted);
  return (
    (subscriptions || []).find(
      (s) => s.name === wanted || s.providerName === wanted || s.providerName === norm,
    ) || null
  );
}

/**
 * 把 preset 的 { subscription, model } 解析成某 Agent 的原生目标。
 * 只返回非敏感字段，绝不包含 token；token 仍由各自 adapter 从快照读取。
 */
export function resolveAgentTarget({ agent, target, subscriptions = [], modelLimits = null }) {
  if (!target) return null;
  const wanted = target.subscription || target.provider || target.profile || '';
  const sub = findSubscription(subscriptions, target);
  if (!sub) {
    return {
      agent,
      subscription: wanted,
      provider: normalizeProviderName(wanted),
      model: target.model || '',
      missing: true,
    };
  }
  const slots = sub.slotsBase || {};
  const requested = typeof target.model === 'string' ? target.model.trim() : '';
  let slot = null;
  let modelId = '';
  if (requested && ['haiku', 'sonnet', 'opus'].includes(requested)) {
    slot = requested;
    modelId = slots[requested] || requested;
  } else if (requested) {
    modelId = requested;
    slot = ['sonnet', 'opus', 'haiku'].find((k) => slots[k] === requested) || null;
  } else {
    slot = 'sonnet';
    modelId = slots.sonnet || slots.opus || slots.haiku || sub.models?.[0]?.id || '';
  }

  const provider = sub.providerName;
  const contextWindow = modelLimits?.[modelId]?.context ?? null;
  if (agent === 'claude') {
    const nativeSlot = slot || 'sonnet';
    return {
      agent,
      subscription: sub.name,
      provider,
      model: modelId,
      slot: nativeSlot,
      modelRef: modelId,
    };
  }
  if (agent === 'codex') {
    return {
      agent,
      subscription: sub.name,
      provider,
      profile: provider,
      model: modelId,
      modelRef: modelId,
      contextWindow,
    };
  }
  if (agent === 'opencode') {
    const smallModel = slots.haiku || modelId;
    return {
      agent,
      subscription: sub.name,
      provider,
      model: modelId,
      modelRef: `${provider}/${modelId}`,
      smallModelRef: `${provider}/${smallModel}`,
    };
  }
  if (agent === 'pi') {
    return {
      agent,
      subscription: sub.name,
      provider,
      model: modelId,
      modelRef: `${provider}/${modelId}`,
    };
  }
  if (agent === 'codebuddy') {
    const nativeModel = `custom-local:${stripCustomLocal(modelId)}`;
    return {
      agent,
      subscription: sub.name,
      provider,
      model: modelId,
      nativeModel,
      modelRef: nativeModel,
    };
  }
  return null;
}

/** 槽位状态 key：主仓为 "."，兄弟 worktree 为相对主仓父目录的路径。 */
export function slotKeyFor(rootDir, worktreePath) {
  const rel = path.relative(path.dirname(path.resolve(rootDir)), path.resolve(worktreePath));
  return (rel || '.').split(path.sep).join('/');
}

function pickFromMap(map, agent) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  if (typeof map[agent] === 'string') return map[agent];
  if (typeof map['*'] === 'string') return map['*'];
  return null;
}

/** 返回项目/slot/session 覆盖；无覆盖返回 null（表示继承全局）。 */
export function pickScopedPreset({ agent, state = {}, cfg = {}, slotKey = '.', sessionPreset = null } = {}) {
  if (sessionPreset) return { preset: sessionPreset, source: 'session' };

  const slot = state.slotModelPresets?.[slotKey];
  if (typeof slot === 'string') return { preset: slot, source: 'slot' };
  const slotPreset = pickFromMap(slot, agent);
  if (slotPreset) return { preset: slotPreset, source: 'slot' };

  const localAgent = state.projectAgentPresets?.[agent];
  if (localAgent) return { preset: localAgent, source: 'project' };
  if (state.projectModelPreset) return { preset: state.projectModelPreset, source: 'project' };

  const trackedAgent = cfg.modelAgentPresets?.[agent];
  if (trackedAgent) return { preset: trackedAgent, source: 'project' };
  if (cfg.modelPreset) return { preset: cfg.modelPreset, source: 'project' };

  return null;
}

export function resolveEffectivePreset({ agent, state = {}, cfg = {}, slotKey = '.', sessionPreset = null } = {}) {
  const scoped = pickScopedPreset({ agent, state, cfg, slotKey, sessionPreset });
  if (scoped) return scoped;
  const globalAgent = state.globalAgentPresets?.[agent];
  if (globalAgent) return { preset: globalAgent, source: 'global' };
  return { preset: state.globalModelPreset || 'default', source: 'global' };
}

/** 构建某工作区的有效模型状态（不含任何 token）。 */
export function buildEffectiveModelState({
  presets = {},
  subscriptions = [],
  state = {},
  cfg = {},
  slotKey = '.',
  sessionPreset = null,
  modelLimits = null,
} = {}) {
  const agents = {};
  for (const agent of MODEL_AGENTS) {
    const override = pickScopedPreset({ agent, state, cfg, slotKey, sessionPreset });
    const effective = override || resolveEffectivePreset({ agent, state, cfg, slotKey });
    const entry = getPresetForAgent(presets, effective.preset, agent);
    const target = resolveAgentTarget({ agent, target: entry, subscriptions, modelLimits });
    agents[agent] = {
      override: override ? { preset: override.preset, source: override.source } : null,
      effective: { preset: effective.preset, source: effective.source },
      target,
    };
  }
  return { version: 1, slotKey, agents };
}

/**
 * 把全局 Codex config.toml 改写成项目级 CODEX_HOME/config.toml：
 * 只替换首个 [table] 之前的顶层 model/model_provider/model_context_window/model_catalog_json，
 * 保留 provider 定义、MCP、projects trust 与用户 TUI 设置。
 */
export function rewriteCodexTopLevelConfig(text, target, { catalogPath = '', contextWindow = null } = {}) {
  const lines = String(text || '').split('\n');
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  const head = firstTable === -1 ? lines : lines.slice(0, firstTable);
  const tail = firstTable === -1 ? [] : lines.slice(firstTable);
  const kept = head.filter((line) => !/^\s*(model|model_provider|model_context_window|model_catalog_json)\s*=/.test(line));
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const out = [...kept];
  if (target?.model) out.push(`model = ${JSON.stringify(target.model)}`);
  if (target?.profile) out.push(`model_provider = ${JSON.stringify(target.profile)}`);
  if (contextWindow) out.push(`model_context_window = ${contextWindow}`);
  if (catalogPath) out.push(`model_catalog_json = ${JSON.stringify(catalogPath)}`);
  if (tail.length) out.push('');
  return `${out.join('\n')}\n${tail.join('\n')}`.replace(/\n{3,}/g, '\n\n');
}

/** 生成可落盘的 .model-preset.json 内容（脱敏，只保留 provider/model/preset/source）。 */
export function renderModelStateFile({ rootDir, worktreePath, state = {}, cfg = {}, effective }) {
  const agents = {};
  for (const agent of MODEL_AGENTS) {
    const item = effective.agents?.[agent] || {};
    const target = item.target || {};
    agents[agent] = {
      preset: item.effective?.preset || '',
      source: item.effective?.source || '',
      override: item.override || null,
      subscription: target.subscription || '',
      provider: target.provider || '',
      model: target.model || '',
      modelRef: target.modelRef || '',
      ...(target.slot ? { slot: target.slot } : {}),
      ...(target.profile ? { profile: target.profile } : {}),
      ...(target.nativeModel ? { nativeModel: target.nativeModel } : {}),
    };
  }
  return {
    version: 1,
    root: path.resolve(rootDir),
    worktree: path.resolve(worktreePath),
    codexHome: path.join(path.resolve(worktreePath), CODEX_HOME_DIR),
    slot: effective.slotKey || '.',
    globalPreset: state.globalModelPreset || 'default',
    projectPreset: state.projectModelPreset || cfg.modelPreset || null,
    slotPreset:
      typeof state.slotModelPresets?.[effective.slotKey] === 'string'
        ? state.slotModelPresets[effective.slotKey]
        : null,
    agents,
  };
}
