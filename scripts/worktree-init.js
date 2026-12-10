#!/usr/bin/env node
//
// worktree-init.js（pnpm worktree:init）
//
// 用途：为当前项目创建一个 git worktree 功能开发区，用于多 Agent 并行开发
//       （裸 Git 用户脚手架；若使用 herdr 等工具托管 worktree，可直接由其创建，
//       agents:sync / worktree:sync 动态发现全部 worktree，天然兼容）。
//
// 用法：
//   node scripts/agent/worktree-init.js <worktree-name> [--base <branch>]
//
// 约定：
//   - worktree 创建在主仓同级目录：../<dirPrefix>-<worktree-name>（前缀映射见 agents.config.json#worktree.dirPrefix）
//   - 分支名：feature/<worktree-name>（kebab-case）
//   - 默认基于 agents.config.json#worktree.mainBranch 或 origin/HEAD 切出
//
// 退出码：0 成功 / 1 失败 / 2 参数错误
//
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadAgentsConfig } from './agents-config.js';
import { findMainRepo, isDirectRun } from './agents-core.js';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';

function runGit(argv, cwd = process.cwd()) {
  return execFileSync('git', argv, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

export function isValidGitRef(ref, cwd = process.cwd()) {
  if (typeof ref !== 'string' || ref.length === 0) return false;
  if (ref.startsWith('-') || /[\s\x00-\x1f\x7f"'`$;|&<>\\]/.test(ref)) return false;
  const r = spawnSync('git', ['check-ref-format', '--allow-onelevel', ref], { cwd, stdio: 'ignore' });
  return r.status === 0;
}

function hasBin(bin) {
  const r = spawnSync(bin, ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' });
  return r.status === 0;
}

function printUsage() {
  console.log(`用法: pnpm worktree:init <worktree-name> [--base <branch>]

参数:
  <worktree-name>   worktree 名称（kebab-case），分支自动派生为 feature/<name>
  --base <branch>   基线分支，默认取 worktree.mainBranch / origin/HEAD

示例:
  pnpm worktree:init feat-auth
  pnpm worktree:init feat-auth --base main`);
}

function fail(msg, code = 1) {
  console.error(`${RED}✗ ${msg}${RESET}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { name: '', base: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base') {
      opts.base = argv[++i];
      if (opts.base === undefined) fail('缺少 --base 的值', 2);
    } else if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith('-')) {
      fail(`未知参数: ${arg}`, 2);
    } else if (opts.name === '') {
      opts.name = arg;
    } else {
      fail(`多余参数: ${arg}`, 2);
    }
  }
  return opts;
}

/** 按 lockfile 与 packageManager 字段自动识别 Node 包管理器（不强绑单一工具）。 */
export function detectNodePackageManager(projectDir) {
  if (fs.existsSync(path.join(projectDir, 'pnpm-lock.yaml'))) return { bin: 'pnpm', args: ['install', '--silent'] };
  if (fs.existsSync(path.join(projectDir, 'yarn.lock'))) return { bin: 'yarn', args: ['install', '--silent'] };
  if (fs.existsSync(path.join(projectDir, 'bun.lock')) || fs.existsSync(path.join(projectDir, 'bun.lockb'))) {
    return { bin: 'bun', args: ['install'] };
  }
  if (fs.existsSync(path.join(projectDir, 'package-lock.json'))) return { bin: 'npm', args: ['install', '--silent'] };
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf-8'));
    const pm = String(pkg.packageManager || '');
    if (pm.startsWith('pnpm@')) return { bin: 'pnpm', args: ['install', '--silent'] };
    if (pm.startsWith('yarn@')) return { bin: 'yarn', args: ['install', '--silent'] };
    if (pm.startsWith('bun@')) return { bin: 'bun', args: ['install'] };
  } catch {}
  return { bin: 'npm', args: ['install', '--silent'] };
}

function resolveBaseBranch(mainRepo, explicitBase, configuredMain) {
  if (explicitBase) {
    if (!isValidGitRef(explicitBase, mainRepo)) {
      fail(`非法的 --base 分支/引用名: ${explicitBase}`, 2);
    }
    return explicitBase;
  }
  if (configuredMain) {
    if (!isValidGitRef(configuredMain, mainRepo)) {
      fail(`agents.config.json#worktree.mainBranch 非法: ${configuredMain}`, 2);
    }
    try {
      runGit(['rev-parse', '--verify', '--end-of-options', configuredMain], mainRepo);
      return configuredMain;
    } catch {}
  }
  try {
    return runGit(['symbolic-ref', 'refs/remotes/origin/HEAD'], mainRepo).replace(/^refs\/remotes\/origin\//, '');
  } catch {}
  try {
    const cur = runGit(['branch', '--show-current'], mainRepo);
    if (cur) return cur;
  } catch {}
  return 'master';
}

async function main() {
  let mainRepo;
  try {
    runGit(['rev-parse', '--git-dir']);
    mainRepo = findMainRepo(process.cwd());
  } catch {
    fail('不在 git 仓库内');
  }
  const worktreeParent = path.dirname(mainRepo);
  const projectName = path.basename(mainRepo);

  const { name, base } = parseArgs(process.argv.slice(2));
  if (name === '') {
    printUsage();
    fail('缺少 worktree-name', 2);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    fail(`名称须为 kebab-case（小写字母/数字/短横线）: ${name}`, 2);
  }

  const branch = `feature/${name}`;
  const wtCfg = loadAgentsConfig(mainRepo).worktree;
  const dirPrefix = wtCfg.dirPrefix?.[projectName] || projectName;
  const worktreePath = path.join(worktreeParent, `${dirPrefix}-${name}`);

  if (fs.existsSync(worktreePath)) {
    fail(`worktree 路径已存在: ${worktreePath}`);
  }

  const baseBranch = resolveBaseBranch(mainRepo, base, wtCfg.mainBranch);

  console.log(`${CYAN}➜ 创建 worktree${RESET}`);
  console.log(`  主仓: ${mainRepo}`);
  console.log(`  路径: ${worktreePath}`);
  console.log(`  分支: ${branch} (基于 ${baseBranch})`);
  console.log('');

  const addRes = spawnSync('git', ['worktree', 'add', '-b', branch, '--', worktreePath, baseBranch], {
    cwd: mainRepo,
    encoding: 'utf-8',
  });
  if (addRes.stdout) process.stdout.write(addRes.stdout);
  if (addRes.status !== 0) {
    const errText = (addRes.stderr || addRes.error?.message || '').trim();
    const errPreview = errText ? `\n  ${errText.split('\n').slice(0, 3).join('\n  ')}` : '';
    fail(`git worktree add 失败${errPreview}`);
  }

  // Node 依赖装配：有 package.json 且存在 lockfile/dependencies 时按项目实际包管理器安装
  const pkgPath = path.join(worktreePath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    let hasDeps = true;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      hasDeps = Boolean(
        (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
          (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0),
      );
    } catch {}
    if (!hasDeps) {
      console.log(`${CYAN}➜ package.json 无声明依赖，跳过依赖安装${RESET}`);
    } else {
      const pm = detectNodePackageManager(worktreePath);
      console.log(`${CYAN}➜ ${pm.bin} ${pm.args.join(' ')}${RESET}`);
      if (!hasBin(pm.bin)) {
        fail(`检测到项目使用 ${pm.bin}，但本机未安装，请先安装后重试`);
      }
      const r = spawnSync(pm.bin, pm.args, { cwd: worktreePath, stdio: 'inherit', shell: process.platform === 'win32' });
      if (r.status !== 0) fail(`${pm.bin} install 失败`);
    }
  } else {
    console.log(`${CYAN}➜ 非 Node 项目（无 package.json），跳过依赖安装${RESET}`);
  }

  // Python 工具链（uv sync，仅项目自带 pyproject.toml 时尽力而为）
  if (fs.existsSync(path.join(worktreePath, 'pyproject.toml'))) {
    console.log(`${CYAN}➜ uv sync${RESET}`);
    const uv = spawnSync('uv', ['sync'], { cwd: worktreePath, encoding: 'utf-8', shell: process.platform === 'win32' });
    if (uv.status === 0) {
      console.log('  ✓ Python 依赖已安装');
    } else {
      console.log(`${YELLOW}  ⚠ uv sync 失败或未安装，可稍后手动 uv sync${RESET}`);
    }
  }

  // 同步 Agent 配置与链接（直接调用同目录 agents-sync.js）
  console.log(`${CYAN}➜ 同步 Agent 链接与配置（agents:sync）${RESET}`);
  const syncScript = path.join(SCRIPTS_DIR, 'agents-sync.js');
  if (fs.existsSync(syncScript)) {
    const result = spawnSync(process.execPath, [syncScript], { cwd: mainRepo, encoding: 'utf-8' });
    if (result.status === 0) {
      console.log('  ✓ Agent 链接与配置已同步');
    } else {
      console.log(`${YELLOW}  ⚠ agents-sync.js 执行警告: ${(result.stderr || result.stdout || '').trim()}${RESET}`);
    }
  }

  // 项目级可选后置初始化（主仓 package.json "worktreeInit": ["<cmd>", ...]）
  console.log(`${CYAN}➜ 项目级可选初始化（worktreeInit）${RESET}`);
  let postInit = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(mainRepo, 'package.json'), 'utf-8'));
    postInit = Array.isArray(pkg.worktreeInit) ? pkg.worktreeInit : [];
  } catch {}
  if (postInit.length === 0) {
    console.log('  ℹ 未声明 worktreeInit，跳过');
  } else {
    for (const cmd of postInit) {
      const r = spawnSync(cmd, { cwd: worktreePath, encoding: 'utf-8', shell: true });
      if (r.status === 0) console.log(`  ✓ ${cmd}`);
      else console.log(`${YELLOW}  ⚠ ${cmd} 失败（本机未安装或环境不满足），不阻断${RESET}`);
    }
  }

  console.log('');
  console.log(`${GREEN}✓ worktree 初始化就绪！${RESET}`);
  console.log('');
  console.log(`${YELLOW}══════════════════ 槽位红线 ══════════════════${RESET}`);
  console.log(`  ${RED}✗ 子槽位禁止直接 push${RESET}：提交保留在本地分支，统一由主仓 pnpm worktree:sync 合并（Push Gate 需显式授权；建议配合 pre-push 钩子兜底）`);
  console.log(`  ${RED}✗ 外科手术式提交${RESET}：只 git add 本任务文件，严禁 git add . / commit -a`);
  console.log(`  ${GREEN}✓ 临时槽位用完立即回收${RESET}：git worktree remove + git branch -D`);
  const residentSlots = wtCfg.residentSlots || [];
  if (residentSlots.length > 0) {
    console.log(`  ${GREEN}✓ 常驻槽位${RESET}（${residentSlots.join(' / ')}）物理禁删除 Worktree 或分支`);
  }
  console.log('');
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(`${RED}✗ ${err.message}${RESET}`);
    process.exit(1);
  });
}
