#!/usr/bin/env node
//
// mcp-manage.js — 项目级 MCP 档位与启停统一管理入口（100% 通用零私词，随 agent-toolkit 分发）
//
// 用法：
//   pnpm mcp:status                  查看项目档位矩阵（及可选全局层启停，只读）
//   pnpm mcp:switch <profile>        切换项目级 MCP 档位并触发 agents:sync 重渲染
//   pnpm mcp:enable <name>           启用指定 MCP（项目层自动触发 agents:sync；若装有全局扩展则自动路由）
//   pnpm mcp:disable <name>          禁用指定 MCP（同上）
//
// 状态文件：主仓 .machine-state.json（经 patchMachineState 增量更新，绝不破坏其它域状态）
//
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadAgentsConfig } from './agents-config.js';
import {
  STATE_FILE,
  findMainRepo,
  patchMachineState,
  loadOptionalPrivateHooks,
  isDirectRun,
} from './agents-core.js';
import { buildProfilesFromConfig, loadMcpState } from './agents-registry.js';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

function rerenderProject(rootDir, why) {
  console.log(`\n➜ ${why}，重渲染主仓与全部槽位…\n`);
  const r = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, 'agents-sync.js')], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    console.error(`[McpManage Error] 渲染失败（exit ${r.status}），状态文件已更新，可手工跑 pnpm agents:sync 重试`);
    process.exit(1);
  }
  console.log('\n提示：Claude Code 需新会话或 /mcp 重载生效；OpenCode/CodeBuddy 重启会话生效。');
}

// 激活工具面计数：对本机可见的启用 HTTP server 做 tools/list 探测（stdio 不拉起）
async function probeToolCount(def) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const url = def.url;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(def.headers || {}),
    };
    const init = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mcp-manage', version: '1.0' } },
      }),
      signal: ctrl.signal,
    });
    const session = init.headers.get('mcp-session-id');
    if (session) headers['mcp-session-id'] = session;
    await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: ctrl.signal,
    });
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      const line = raw.split('\n').reverse().find((l) => l.startsWith('data:'));
      payload = line ? JSON.parse(line.slice(5).trim()) : null;
    }
    return Array.isArray(payload?.result?.tools) ? payload.result.tools.length : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function cmdStatus(rootDir, cfg, profiles, globalExt) {
  const state = loadMcpState(rootDir, { defaultGlobalDisabled: globalExt?.defaultGlobalDisabled || [] });
  const profileNotes = { ...(globalExt?.profileNotes || {}), ...(cfg.mcp?.profileNotes || {}) };

  console.log(`MCP 档位：${state.profile || '(无托管档位)'}${profileNotes[state.profile] ? ` —— ${profileNotes[state.profile]}` : ''}`);
  console.log(
    `状态文件：${path.join(rootDir, STATE_FILE)}${fs.existsSync(path.join(rootDir, STATE_FILE)) ? '' : '（不存在，当前为默认态）'}\n`,
  );

  const profileEntries = Object.entries(profiles);
  if (profileEntries.length === 0) {
    console.log('（当前 agents.config.json 未配置 mcp.profiles，仅透传根 .mcp.json 自定义 server）');
  } else {
    for (const [profile, reg] of profileEntries) {
      const isActive = profile === state.profile;
      const mark = isActive ? '→' : ' ';
      console.log(`${mark} 档位 ${profile}${isActive ? '（当前激活）' : '（待命，切档即生效）'}`);
      for (const name of Object.keys(reg)) {
        const willBeOn = !state.disabled.includes(name);
        const tag = isActive
          ? willBeOn
            ? '启用'
            : '禁用'
          : willBeOn
            ? '待命（切档后启用）'
            : '待命（切档后禁用）';
        console.log(`    ${name.padEnd(16)} ${tag}`);
      }
    }
  }
  console.log('\n注册表 SSOT：agents.config.json#mcp.profiles');

  if (globalExt?.printGlobalStatus) {
    globalExt.printGlobalStatus(state);
  }

  // 激活工具面探测（项目 .mcp.json + 可选全局 ~/.claude.json）
  const TOOL_LIMIT = 20;
  const mcpJsonPath = path.join(rootDir, '.mcp.json');
  let projectServers = {};
  if (fs.existsSync(mcpJsonPath)) {
    try {
      projectServers = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'))?.mcpServers || {};
    } catch {}
  }
  const globalServers = globalExt?.readGlobalClaudeServers ? globalExt.readGlobalClaudeServers() : {};
  const active = [
    ...Object.entries(projectServers).filter(([name]) => !state.disabled.includes(name)),
    ...Object.entries(globalServers).filter(([name]) => !state.globalDisabled.includes(name)),
  ];
  if (active.length === 0) return;

  const counts = await Promise.all(
    active.map(async ([name, def]) => {
      const isHttp = typeof def.url === 'string' && def.url.length > 0;
      return {
        name,
        layer: name in projectServers ? '项目' : '全局',
        count: isHttp ? await probeToolCount(def) : 'stdio',
      };
    }),
  );
  const total = counts.reduce((sum, c) => sum + (typeof c.count === 'number' ? c.count : 0), 0);
  console.log(`\n激活工具面（Claude Code 可见，阈值 ${TOOL_LIMIT}）：`);
  for (const c of counts) {
    console.log(
      `    ${c.name.padEnd(16)} ${c.layer}层 ${typeof c.count === 'number' ? `${c.count} tools` : c.count === 'stdio' ? 'stdio（不计数）' : '?（不可达）'}`,
    );
  }
  console.log(
    `    合计 ${total}${total > TOOL_LIMIT ? ` ⚠️ 超 ${TOOL_LIMIT}：工具过载拉低选择准确率，优先 mcp:disable 沉睡面` : ''}`,
  );
}

function cmdSwitch(rootDir, profiles, profile, globalExt) {
  const valid = Object.keys(profiles);
  if (valid.length === 0) {
    console.error('[McpManage Error] 当前 agents.config.json 未配置任何 mcp.profiles');
    process.exit(1);
  }
  if (!profile || !profiles[profile]) {
    console.error(`用法: pnpm mcp:switch <${valid.join('|')}>\n未知档位: ${profile || '(空)'}`);
    process.exit(1);
  }
  const state = loadMcpState(rootDir, { defaultGlobalDisabled: globalExt?.defaultGlobalDisabled || [] });
  if (state.profile === profile) {
    console.log(`当前已是 ${profile} 档，无需切换`);
    return;
  }
  const prevProfile = state.profile;
  const curReg = profiles[prevProfile] || {};
  const newReg = profiles[profile] || {};
  const gone = Object.keys(curReg).filter((n) => !(n in newReg));
  patchMachineState(rootDir, { profile });
  if (globalExt?.onProfileSwitched) {
    globalExt.onProfileSwitched(profile);
  }
  if (gone.length > 0) console.log(`⚠ 以下 server 在 ${profile} 档无注册（自动消失）：${gone.join(', ')}`);
  rerenderProject(rootDir, `档位 ${prevProfile || '(空)'} → ${profile}`);
}

function cmdToggle(rootDir, profiles, action, name, globalExt) {
  const projectNames = [...new Set(Object.values(profiles).flatMap((r) => Object.keys(r)))];
  const globalNames = globalExt?.globalNames || [];
  if (!name) {
    const lines = [`用法: pnpm mcp:${action} <name>`, `  项目档位：${projectNames.join(' | ') || '(无)'}`];
    if (globalNames.length > 0) lines.push(`  用户全局：${globalNames.join(' | ')}`);
    console.error(lines.join('\n'));
    process.exit(1);
  }

  if (globalNames.includes(name) && globalExt?.toggleGlobal) {
    return globalExt.toggleGlobal(rootDir, action, name);
  }

  if (!projectNames.includes(name)) {
    const lines = [
      `未知 MCP server: ${name}`,
      `  项目档位注册表：agents.config.json#mcp.profiles（${projectNames.join(' | ') || '空'}）`,
    ];
    if (globalNames.length > 0) lines.push(`  用户全局注册表：（${globalNames.join(' | ')}）`);
    console.error(lines.join('\n'));
    process.exit(1);
  }

  const state = loadMcpState(rootDir, { defaultGlobalDisabled: globalExt?.defaultGlobalDisabled || [] });
  const inCurrentProfile = Boolean(profiles[state.profile]?.[name]);
  const has = state.disabled.includes(name);
  let nextDisabled = state.disabled;
  if (action === 'disable' && !has) {
    nextDisabled = [...state.disabled, name];
  } else if (action === 'enable' && has) {
    nextDisabled = state.disabled.filter((n) => n !== name);
  } else {
    console.log(`已是${action === 'enable' ? '启用' : '禁用'}态，无需变更`);
    return;
  }
  patchMachineState(rootDir, { disabled: nextDisabled });
  if (action === 'enable' && !inCurrentProfile) {
    console.log(`⚠ ${name} 不在当前 ${state.profile} 档注册表中，启用后切档才会生效`);
  }
  rerenderProject(rootDir, `${action} ${name}`);
}

export async function runMcpManage(argv = process.argv.slice(2), cwd = process.cwd()) {
  const [cmd, ...args] = argv;
  const rootDir = findMainRepo(cwd);
  const cfg = loadAgentsConfig(rootDir);
  const profiles = buildProfilesFromConfig(cfg.mcp || {});
  const privateHooks = await loadOptionalPrivateHooks(SCRIPTS_DIR);
  const globalExt = typeof privateHooks.getGlobalMcpExtension === 'function' ? privateHooks.getGlobalMcpExtension() : null;

  switch (cmd) {
    case 'status':
      await cmdStatus(rootDir, cfg, profiles, globalExt);
      break;
    case 'switch':
      cmdSwitch(rootDir, profiles, args[0], globalExt);
      break;
    case 'enable':
    case 'disable':
      cmdToggle(rootDir, profiles, cmd, args[0], globalExt);
      break;
    default:
      console.error(
        '用法: pnpm mcp:<status|switch|enable|disable> [args]\n' +
          '  mcp:status             查看项目档位矩阵\n' +
          '  mcp:switch <profile>   切换项目级 MCP 档位\n' +
          '  mcp:enable <name>      启用 MCP\n' +
          '  mcp:disable <name>     禁用 MCP',
      );
      process.exit(1);
  }
}

if (isDirectRun(import.meta.url)) {
  await runMcpManage();
}
