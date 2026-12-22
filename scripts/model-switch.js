#!/usr/bin/env node
//
// model-switch.js（pnpm model:switch <name>）
//
// 用途：切换本机 Claude Code 端点快照配置。将 .claude/settings.<name>.json 的
//   env / model / effortLevel / hasCompletedOnboarding 写入 .claude/settings.local.json，
//   并保留本机运行时累积的 permissions 与 MCP 启停段（切换不丢权限与开关）。
//
// 作用域：
//   - 默认：当前工作区 .claude/settings.local.json
//   - --all：主仓 + 全部 Worktree 槽位
//   - --rotate：持久化轮换多账号池 salt（写入主仓 .machine-state.json，agents:sync 同源读取）
//   - --global：由可选本地全局扩展提供（公开 toolkit 不含全局同步管线）
//
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadAgentsConfig } from './agents-config.js';
import {
  findMainRepo,
  listWorktrees,
  slotSeed,
  pickRendezvousAccount,
  rotateSlotSalt,
  writeFileAtomic,
  patchMachineState,
  listAvailableSnapshots,
  resolveSnapshot,
  isGlobalModelPoolActive,
  readGlobalPoolMeta,
  loadOptionalPrivateHooks,
  decorateSlotModels,
  isDirectRun,
} from './agents-core.js';
import { loadMcpState } from './agents-registry.js';
import { loadKeyPool, assertUntrackedOutput, MODEL_LIMITS } from './agents-sync.js';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_KEYS = ['env', 'model', 'effortLevel', 'hasCompletedOnboarding'];

// 三方网关兼容基线：规避 Auto Mode 审查警告、禁用无谓遥测、防止长思考模型请求超时
const GATEWAY_BASELINE_ENV = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_AUTO_MODE_SERVER: '0',
  API_TIMEOUT_MS: '600000',
};

export async function runModelSwitch(argv = process.argv.slice(2), cwd = process.cwd()) {
  const privateHooks = await loadOptionalPrivateHooks(SCRIPTS_DIR);
  const name = argv.find((a) => !a.startsWith('--'));
  const isGlobal = argv.includes('--global');
  const isAll = argv.includes('--all');
  const isRotate = argv.includes('--rotate');
  const rootDir = findMainRepo(cwd);

  if (!name) {
    const snapshots = listAvailableSnapshots(cwd, rootDir);
    const lines = [
      '用法: pnpm model:switch <name>             切换当前工作区 Claude Code 端点（写 .claude/settings.local.json）',
      '      pnpm model:switch --all <name>       广播切换主仓 + 全部 Worktree 槽位 Claude Code 端点',
      '      pnpm model:switch <name> --rotate    轮换多账号池绑定（持久化 salt 到主仓状态文件）',
    ];
    if (typeof privateHooks.switchGlobalEndpoint === 'function') {
      lines.push('      pnpm model:switch --global <name>    切换用户全局 Claude Code 端点（触发 agents:global 渲染）');
    }
    lines.push(`可用端点: ${snapshots.join(' | ') || '(无可用快照)'}`);
    console.error(lines.join('\n'));
    process.exitCode = 1;
    return { ok: false };
  }

  if (isGlobal) {
    if (typeof privateHooks.switchGlobalEndpoint !== 'function') {
      console.error('[ModelSwitch Error] --global 依赖控制面仓的用户全局同步扩展；当前仓库未安装该能力。');
      console.error('  五家统一切全局：agent-model use <preset> --global');
      console.error('  仅切 CC 全局快照：agent-model switch-global <snapshot>');
      process.exitCode = 1;
      return { ok: false };
    }
    const ok = await privateHooks.switchGlobalEndpoint(rootDir, name);
    if (!ok) process.exitCode = 1;
    return { ok };
  }

  const cfg = loadAgentsConfig(rootDir);
  const slotMarkers = cfg.mcp?.slotUrlMarkers || [];
  const useGlobalPool = cfg.projectModelPool !== true && isGlobalModelPoolActive();
  const poolMeta = useGlobalPool ? readGlobalPoolMeta() : {};
  const limitsById = {
    ...MODEL_LIMITS,
    ...(poolMeta.modelLimits || {}),
    ...(privateHooks.EXTRA_MODEL_LIMITS || {}),
    ...(cfg.modelLimits || {}),
  };
  const keyPoolMap = loadKeyPool(rootDir, cfg, privateHooks);
  const host = os.hostname();
  const state = loadMcpState(rootDir, { defaultGlobalDisabled: privateHooks.DEFAULT_GLOBAL_DISABLED || [] });
  let rotationSalt = state.slotRotationSalt || '';
  let saltRotated = false;

  function ensureSaltForSlot(wtPath, currentToken) {
    if (saltRotated) return rotationSalt;
    if (isRotate) {
      const rotated = rotateSlotSalt({
        host,
        wtPath,
        accounts: keyPoolMap,
        currentKey: currentToken,
        currentSalt: rotationSalt,
      });
      rotationSalt = rotated.salt;
      patchMachineState(rootDir, { slotRotationSalt: rotationSalt });
    }
    saltRotated = true;
    return rotationSalt;
  }

  function switchOneSlot(wtPath, subName) {
    const localPath = path.join(wtPath, '.claude', 'settings.local.json');
    const snapshot = resolveSnapshot(wtPath, rootDir, subName);
    if (!snapshot) {
      throw new Error(`快照不存在: .claude/settings.${subName}.json`);
    }

    let local = {};
    if (fs.existsSync(localPath)) {
      try {
        local = JSON.parse(fs.readFileSync(localPath, 'utf-8'));
      } catch (err) {
        throw new Error(`Claude 本地配置解析失败 (${localPath}): ${err.message}`);
      }
      if (!local || typeof local !== 'object' || Array.isArray(local)) {
        throw new Error(`Claude 本地配置根节点必须为 JSON 对象 (${localPath})`);
      }
    }
    const merged = { ...local };
    for (const key of SNAPSHOT_KEYS) {
      if (key in snapshot) {
        merged[key] =
          typeof snapshot[key] === 'object' && snapshot[key] !== null ? { ...snapshot[key] } : snapshot[key];
      }
    }
    if (merged.env) {
      // 保留用户手工写入的非托管 env 键，清理旧快照残留的 ANTHROPIC_* 后合入新快照与基线
      const preservedEnv = Object.fromEntries(
        Object.entries(local.env || {}).filter(([k]) => !k.startsWith('ANTHROPIC_')),
      );
      merged.env = { ...preservedEnv, ...GATEWAY_BASELINE_ENV, ...merged.env };
      // 目录层 windowSuffix 经全局池 / 可选私有扩展 / 项目配置合并注入；裸别名在此补 [1m]，
      // 已带后缀的值幂等跳过。公开仓无扩展时降级为空表，行为不变。
      merged.env = decorateSlotModels(merged.env, limitsById);
    }

    let boundAccountMsg = '';
    if (slotMarkers.some((m) => snapshot.env?.ANTHROPIC_BASE_URL?.includes(m))) {
      const accounts = Object.keys(keyPoolMap);
      if (accounts.length > 0) {
        const salt = ensureSaltForSlot(wtPath, local.env?.ANTHROPIC_AUTH_TOKEN || '');
        const picked = pickRendezvousAccount(slotSeed(host, wtPath, salt), keyPoolMap);
        if (picked.key) {
          if (!merged.env) merged.env = {};
          merged.env.ANTHROPIC_AUTH_TOKEN = picked.key;
          boundAccountMsg = `（已绑定工位专属账号 ${picked.accountName}）`;
        }
      }
    }

    assertUntrackedOutput(wtPath, '.claude/settings.local.json');
    writeFileAtomic(localPath, `${JSON.stringify(merged, null, 2)}\n`);
    return { merged, boundAccountMsg, hasPermissions: Boolean(local.permissions) };
  }

  if (isAll) {
    const worktrees = listWorktrees(rootDir);
    const failures = [];
    console.log(`[ModelSwitch] ➜ 正在广播切换所有槽位 Claude Code 端点至 [${name}]（共 ${worktrees.length} 个工作区）...`);
    for (const wt of worktrees) {
      try {
        const { merged, boundAccountMsg, hasPermissions } = switchOneSlot(wt.path, name);
        const slotLabel = path.relative(path.dirname(rootDir), wt.path) || path.basename(wt.path);
        console.log(
          `  ✓ [${slotLabel}] 已切换到 ${name}${boundAccountMsg}（baseURL: ${merged.env?.ANTHROPIC_BASE_URL ?? 'N/A'}）` +
            `${hasPermissions ? '，permissions 已保留' : ''}`,
        );
      } catch (e) {
        failures.push(`${wt.path}: ${e.message}`);
        console.error(`  ✗ [${wt.path}] 切换失败: ${e.message}`);
      }
    }
    if (failures.length > 0) {
      console.error(`[ModelSwitch] ✗ ${failures.length}/${worktrees.length} 个槽位切换失败，非零退出`);
      process.exitCode = 1;
      return { ok: false, failures };
    }
    console.log(`[ModelSwitch] 🎉 所有槽位 Claude Code 端点已全量切换至 ${name}！`);
    return { ok: true, failures: [] };
  }

  try {
    const { merged, boundAccountMsg, hasPermissions } = switchOneSlot(cwd, name);
    console.log(
      `[ModelSwitch] ✓ 当前槽位 Claude Code 端点已切换到 ${name}${boundAccountMsg}（baseURL: ${merged.env?.ANTHROPIC_BASE_URL ?? 'N/A'}）` +
        `${hasPermissions ? '，permissions 已保留' : ''}`,
    );
    return { ok: true };
  } catch (e) {
    console.error(`[ModelSwitch Error] ${e.message}`);
    process.exitCode = 1;
    return { ok: false, error: e.message };
  }
}

if (isDirectRun(import.meta.url)) {
  await runModelSwitch();
}
