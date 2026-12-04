#!/usr/bin/env bash
# SessionStart hook: 幂等建立 .claude/skills -> ../.agents/skills 符号链接
# 让 Claude Code 原生发现 .agents/skills/ 下的共享技能。
# 链接本身保持 gitignore（本地对象），不随 git 分发；此 hook 负责在每个
# worktree / 会话启动时自动补建，根治"新建 worktree 漏建链接"问题。
# 跨平台：仅在 Linux/macOS 执行，Windows 跳过（避免 mklink / 权限差异）。

case "$(uname -s 2>/dev/null)" in
  Linux|Darwin) ;;
  *) exit 0 ;;
esac

# 清理断链并幂等补建 .claude/skills 与 .claude/rules；失败静默，绝不阻断会话启动
for sub in skills rules; do
  if [ -L ".claude/$sub" ] && [ ! -e ".claude/$sub" ]; then
    rm -f ".claude/$sub" 2>/dev/null
  fi
  if [ ! -e ".claude/$sub" ] && [ -d ".agents/$sub" ]; then
    mkdir -p .claude 2>/dev/null
    ln -s "../.agents/$sub" ".claude/$sub" 2>/dev/null
  fi
done
exit 0
