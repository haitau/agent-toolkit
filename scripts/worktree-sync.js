#!/usr/bin/env node
//
// worktree-sync.js（pnpm worktree:sync）
//
// 六步机制（100% 通用零私词，随 agent-toolkit 分发）：
//   0. 主分支强校验 → 0.4 stash 残留可见性 → 0.5 主区脏区受控收纳 → 1. 动态发现全部子 Worktree
//   → 2. 逐支合并（冲突走 A+B 无损叠加 SOP）→ 3. 可选合并门禁（WORKTREE_SYNC_SMOKE）
//   → 4/5. Push Gate（默认不推，WORKTREE_SYNC_PUSH=true 显式授权）→ 6. 基线反推各子槽位（失败汇总非零退出）
//
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { loadAgentsConfig } from './agents-config.js';
import { findMainRepo, listWorktrees, isDirectRun } from './agents-core.js';

function runGit(argv, options = {}) {
  const { ignoreError, ...execOpts } = options;
  try {
    return execFileSync('git', argv, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...execOpts,
    }).trim();
  } catch (err) {
    if (ignoreError) return null;
    throw new Error(`Command failed: git ${argv.join(' ')}\nError: ${err.stderr || err.message}`);
  }
}

function assertSafeRef(ref, label = 'branch') {
  if (typeof ref !== 'string' || ref.length === 0 || ref.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(ref)) {
    throw new Error(`非法的 ${label} 引用名: ${JSON.stringify(ref)}`);
  }
}

function log(msg) {
  console.log(`[WorktreeSync] ${msg}`);
}

export async function main(cwd = process.cwd()) {
  const mainRepo = findMainRepo(cwd);
  const wtCfg = loadAgentsConfig(mainRepo).worktree;
  log('开始检查 Worktree 并发工作区合并与同步...');

  // 0. 确认在主分支工作区运行
  const currentBranch = runGit(['branch', '--show-current'], { cwd });
  const mainBranch = process.env.MAIN_BRANCH || wtCfg.mainBranch || 'master';
  assertSafeRef(mainBranch, 'mainBranch');
  if (currentBranch !== mainBranch) {
    throw new Error(`必须在主分支 [${mainBranch}] 工作区运行，当前分支: ${currentBranch || '(detached)'}`);
  }

  // 0.4 stash 残留提醒
  const stashList = runGit(['stash', 'list'], { cwd, ignoreError: true }) || '';
  const stashLines = stashList.split('\n').filter(Boolean);
  if (stashLines.length > 0) {
    log(`⚠ 检测到 ${stashLines.length} 条 stash 残留（内容未丢失，但可能已过期）：`);
    for (const line of stashLines) log(`   ${line}`);
    log('   查看: git stash show -p stash@{0}；恢复: git stash pop；确认作废: git stash drop');
  }

  // 0.5 确认主工作区干净（仅按配置自动收纳受控配置文件）
  const dirty = runGit(['status', '--porcelain'], { cwd });
  if (dirty && dirty.trim().length > 0) {
    log('⚠️ 主工作区有未提交改动，尝试自动收纳...');
    const collectPaths = (wtCfg.collectPaths || []).filter((p) => typeof p === 'string' && p.length > 0);
    const agentJsons = collectPaths.length > 0
      ? runGit(['ls-files', '--', ...collectPaths], { cwd })
          .split('\n')
          .filter(Boolean)
          .filter((f) => f.endsWith(wtCfg.collectSuffix || '.json'))
      : [];
    for (const f of agentJsons) {
      const fDirty = runGit(['status', '--porcelain', '--', f], { cwd, ignoreError: true });
      if (fDirty && fDirty.trim().length > 0) {
        try {
          runGit(['add', '--', f], { cwd });
          runGit(['commit', '-m', `chore: 同步 ${f} (sync 自动收纳)`, '--only', '--', f], { cwd });
          log(`✓ 已自动收纳 ${f}`);
        } catch (e) {
          log(`⚠ 自动收纳 ${f} 失败：${e.message}`);
        }
      }
    }
    const stillDirty = runGit(['status', '--porcelain'], { cwd });
    if (stillDirty && stillDirty.trim().length > 0) {
      throw new Error(`主工作区仍有未提交改动（非受控配置文件），请先 commit 或 stash：\n${stillDirty}`);
    }
  }

  // 1. 获取全部有效 worktree 列表
  const worktrees = listWorktrees(cwd).filter((w) => Boolean(w.branch));
  if (worktrees.length === 0) {
    throw new Error('未检测到有效的 Git Worktree 环境');
  }

  const masterEntry = worktrees.find((w) => w.branch === mainBranch);
  if (!masterEntry) {
    throw new Error(`未找到主分支 [${mainBranch}] 工作区`);
  }

  const childWorktrees = worktrees.filter((w) => w.branch !== mainBranch);
  if (childWorktrees.length === 0) {
    log(`主分支为 [${mainBranch}]，未检测到子 Worktree 槽位。`);
    return { ok: true, mergedCount: 0, rebaseFailures: [] };
  }
  log(
    `主分支为 [${mainBranch}]，检测到 ${childWorktrees.length} 个子 Worktree 工作区: ${childWorktrees
      .map((w) => `${w.branch} (${path.basename(w.path)})`)
      .join(', ')}`,
  );

  let mergedCount = 0;

  // 2. 遍历各子 Worktree 并合并新 commit 到主分支
  for (const wt of childWorktrees) {
    assertSafeRef(wt.branch, 'worktree branch');
    const aheadLog = runGit(['log', `${mainBranch}..${wt.branch}`, '--oneline'], { cwd, ignoreError: true });
    if (aheadLog && aheadLog.length > 0) {
      log(`分支 [${wt.branch}] 有新提交，正在合并到 [${mainBranch}]...`);
      try {
        runGit(['merge', '--no-edit', wt.branch], { cwd });
        log(`✓ 成功合并分支 [${wt.branch}]`);
        mergedCount++;
      } catch (err) {
        let realConflict = false;
        try {
          const unmerged = runGit(['ls-files', '-u'], { cwd, ignoreError: true }) || '';
          realConflict = unmerged.length > 0;
        } catch {}
        if (realConflict) {
          log(`❌ 分支 [${wt.branch}] 合并存在冲突！`);
          log('   请遵循无损叠加（A + B）原则手动解决冲突：');
          log('   1. 在主工作区打开冲突文件');
          log('   2. 同时保留双方的修改');
          let hintStep = 3;
          for (const hint of wtCfg.mergeHints || []) log(`   ${hintStep++}. ${hint}`);
          log(`   ${hintStep}. git commit 后重新运行 pnpm worktree:sync`);
        } else {
          log(`❌ 分支 [${wt.branch}] 合并被拒绝（无文件冲突）：`);
          log('   通常是 commit-msg / pre-commit hook 拦截了默认 merge 标题');
          log('   修复后重跑：git merge --abort && pnpm worktree:sync');
          log(`   错误原文：${(err.stderr || err.message || '').toString().trim().split('\n').slice(0, 3).join('\n           ')}`);
        }
        process.exit(1);
      }
    } else {
      log(`分支 [${wt.branch}] 无新提交，跳过合并`);
    }
  }

  // 3. 合并后门禁（可选 WORKTREE_SYNC_SMOKE="<cmd>"，由用户显式传入可信命令）
  if (mergedCount > 0) {
    const smokeCmd = process.env.WORKTREE_SYNC_SMOKE;
    if (smokeCmd) {
      log(`正在执行合并门禁: ${smokeCmd}...`);
      const smokeRes = spawnSync(smokeCmd, { cwd, encoding: 'utf-8', shell: true });
      if (smokeRes.status === 0) {
        log('✓ 门禁通过');
      } else {
        log(`❌ 门禁失败！错误: ${(smokeRes.stderr || smokeRes.stdout || smokeRes.error?.message || '').trim()}`);
        process.exit(1);
      }
    } else {
      log('ℹ 未配置 WORKTREE_SYNC_SMOKE，跳过合并门禁（如需注入: WORKTREE_SYNC_SMOKE="<cmd>"）');
    }
  }

  // 4. 同步远端
  const hasOrigin = Boolean(runGit(['remote', 'get-url', 'origin'], { cwd, ignoreError: true }));
  if (!hasOrigin) {
    log('ℹ 未配置 origin 远端，跳过远端同步');
  } else {
    log(`正在同步远端 origin/${mainBranch}...`);
    const fetchRes = runGit(['fetch', 'origin'], { cwd, ignoreError: true });
    const fetchFailed = fetchRes === null;
    if (fetchFailed) {
      log(`⚠ git fetch origin 失败，以下领先/落后计数基于本地缓存，可能已过期`);
    }

    const unpushed = runGit(['log', `origin/${mainBranch}..HEAD`, '--oneline'], { cwd, ignoreError: true });
    const unpushedCount = unpushed ? unpushed.split('\n').filter(Boolean).length : 0;
    const behind = runGit(['log', `HEAD..origin/${mainBranch}`, '--oneline'], { cwd, ignoreError: true });
    const behindCount = behind ? behind.split('\n').filter(Boolean).length : 0;

    // 5. Push Gate（默认不自动 push）
    const shouldPush = process.env.WORKTREE_SYNC_PUSH === 'true';
    if (unpushedCount > 0 || behindCount > 0) {
      if (shouldPush) {
        if (behindCount > 0) {
          log(`远端领先 ${behindCount} 个提交，以保留合并结构方式同步: git rebase --rebase-merges origin/${mainBranch}...`);
          try {
            runGit(['rebase', '--rebase-merges', `origin/${mainBranch}`], { cwd });
          } catch (err) {
            const midRebase = runGit(['rev-parse', '-q', '--verify', 'REBASE_HEAD'], { cwd, ignoreError: true });
            if (midRebase !== null) {
              log(`❌ 主分支 [${mainBranch}] rebase origin/${mainBranch} 冲突并停在中间态：`);
              log(`   1. 在主工作区解决冲突后执行 git rebase --continue && git push origin ${mainBranch}`);
              log('   2. 或放弃变基回退到合并前状态：git rebase --abort');
            } else {
              log(`❌ 主分支 [${mainBranch}] rebase 失败（非冲突态）：`);
              log(`   错误原文：${(err.stderr || err.message || '').toString().trim().split('\n').slice(0, 3).join('\n           ')}`);
            }
            process.exit(1);
          }
        }
        log(`正在推送最新 [${mainBranch}] 到远端...`);
        runGit(['push', 'origin', mainBranch], { cwd });
        log(`✓ 成功推送到远端 ${mainBranch}！`);
      } else {
        log(`📋 主分支有 ${unpushedCount} 个提交待推送（本轮合并 ${mergedCount} 个，远端领先 ${behindCount} 个）。推送需显式授权：`);
        log('   WORKTREE_SYNC_PUSH=true pnpm worktree:sync');
        log(`   或手动: git push origin ${mainBranch}`);
      }
    } else if (fetchFailed) {
      log('⚠ 无法确认远端是否最新（git fetch origin 失败）');
    } else {
      log('远端已是最新，无需推送');
    }
  }

  // 6. 反向更新各子 Worktree 分支基线到最新主分支（失败必须显式暴露并设非零退出码）
  const rebaseFailures = [];
  for (const wt of childWorktrees) {
    const name = path.basename(wt.path);
    const ok = runGit(['-C', wt.path, 'rebase', mainBranch], { ignoreError: true });
    if (ok !== null) {
      log(`✓ 已更新工作区 [${name}] 的基线到最新 ${mainBranch}`);
      continue;
    }
    const midRebase = runGit(['-C', wt.path, 'rev-parse', '-q', '--verify', 'REBASE_HEAD'], { ignoreError: true });
    if (midRebase !== null) {
      const msg = `工作区 [${name}] rebase 冲突并停在中间态：进入 ${wt.path} 解决后 git rebase --continue，或 git rebase --abort`;
      log(`✗ ${msg}`);
      rebaseFailures.push(msg);
    } else {
      const msg = `工作区 [${name}] 基线反推失败（多为未提交脏区）：commit / stash 后重跑 pnpm worktree:sync`;
      log(`✗ ${msg}`);
      rebaseFailures.push(msg);
    }
  }

  if (rebaseFailures.length > 0) {
    console.error(`[WorktreeSync] ✗ ${rebaseFailures.length}/${childWorktrees.length} 个子工作区基线反推失败，非零退出`);
    process.exitCode = 1;
    return { ok: false, mergedCount, rebaseFailures };
  }

  log('🎉 Worktree 合并与基线同步完成！');
  return { ok: true, mergedCount, rebaseFailures: [] };
}

if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error(`[WorktreeSync Error] ${err.message}`);
    process.exit(1);
  });
}
