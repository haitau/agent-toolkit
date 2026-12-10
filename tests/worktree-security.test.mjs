import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLKIT_ROOT = path.resolve(TESTS_DIR, '..');
const SCRIPTS_DIR = fs.existsSync(path.join(TOOLKIT_ROOT, 'scripts', 'agents-core.js'))
  ? path.join(TOOLKIT_ROOT, 'scripts')
  : path.resolve(TOOLKIT_ROOT, '..');

for (const k of Object.keys(process.env)) {
  if (k.startsWith('GIT_')) delete process.env[k];
}
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

const WORKTREE_INIT = path.join(SCRIPTS_DIR, 'worktree-init.js');
const WORKTREE_SYNC = path.join(SCRIPTS_DIR, 'worktree-sync.js');
const { isValidGitRef } = await import(WORKTREE_INIT);

function makeTempDir(prefix = 'wt-sec-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    env: CLEAN_ENV,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(dir, branch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf-8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
}

function runNode(scriptPath, args = [], cwd = TOOLKIT_ROOT, extraEnv = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env: { ...CLEAN_ENV, ...extraEnv },
    encoding: 'utf-8',
  });
}

test('isValidGitRef 拒绝 shell 元字符、前导连字符与非法 ref', () => {
  const base = makeTempDir('wt-ref-');
  const repo = path.join(base, 'app');
  try {
    initGitRepo(repo, 'main');
    assert.equal(isValidGitRef('main', repo), true);
    assert.equal(isValidGitRef('feat/demo-123', repo), true);
    assert.equal(isValidGitRef('--orphan', repo), false);
    assert.equal(isValidGitRef('main;touch /tmp/pwned', repo), false);
    assert.equal(isValidGitRef('$(touch /tmp/pwned)', repo), false);
    assert.equal(isValidGitRef('`id`', repo), false);
    assert.equal(isValidGitRef('feat/with space', repo), false);
    assert.equal(isValidGitRef('', repo), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-1: worktree-init.js 拒绝 --base 含 shell 注入载荷且不执行副作用', () => {
  const base = makeTempDir('wt-init-inj-');
  const repo = path.join(base, 'app');
  const marker = path.join(base, 'pwned-base');
  try {
    initGitRepo(repo, 'main');
    const payload = `main;touch ${marker}`;
    const res = runNode(WORKTREE_INIT, ['demo', '--base', payload], repo);
    assert.notEqual(res.status, 0, '注入 --base 必须退出非零');
    assert.equal(fs.existsSync(marker), false, '绝对不能执行注入命令');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-1: worktree-init.js 拒绝非法名称且 --base 缺参时正确报错', () => {
  const base = makeTempDir('wt-init-arg-');
  const repo = path.join(base, 'app');
  const marker = path.join(base, 'pwned-name');
  try {
    initGitRepo(repo, 'main');
    const r1 = runNode(WORKTREE_INIT, [`demo-$(touch ${marker})`], repo);
    assert.notEqual(r1.status, 0);
    assert.equal(fs.existsSync(marker), false);

    const r2 = runNode(WORKTREE_INIT, ['demo', '--base'], repo);
    assert.notEqual(r2.status, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P3-2: worktree-init.js 创建 worktree 失败时透出 git stderr 原因', () => {
  const base = makeTempDir('wt-init-stderr-');
  const repo = path.join(base, 'app');
  try {
    initGitRepo(repo, 'main');
    git(repo, ['branch', 'feature/existing']);
    const res = runNode(WORKTREE_INIT, ['existing', '--base', 'main'], repo);
    assert.notEqual(res.status, 0, '已存在分支应失败');
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, /already exists|已经?存在/, 'stderr 应透出 git 原始失败原因');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P0-1: worktree-sync.js 拒绝注入的 mainBranch 且安全处理含 shell 元字符的脏文件名', () => {
  const base = makeTempDir('wt-sync-inj-');
  const repo = path.join(base, 'app');
  const wt = path.join(base, 'app-feat');
  const marker1 = path.join(base, 'pwned-main');
  try {
    initGitRepo(repo, 'main');
    git(repo, ['worktree', 'add', '-b', 'feat/demo', wt, 'main']);

    // 1. 恶意 mainBranch 配置（通过 agents.config.json 注入）
    fs.writeFileSync(
      path.join(repo, 'agents.config.json'),
      JSON.stringify({ worktree: { mainBranch: `main;touch ${marker1}` } }, null, 2),
      'utf-8',
    );
    const r1 = runNode(WORKTREE_SYNC, [], wt);
    assert.notEqual(r1.status, 0, '恶意 mainBranch 必须被拒绝');
    assert.equal(fs.existsSync(marker1), false, '恶意 mainBranch 不得执行 shell 命令');

    // 2. 合法 mainBranch + 工作区含 shell 元字符的文件名（测试 git add/commit 安全传参）
    fs.writeFileSync(
      path.join(repo, 'agents.config.json'),
      JSON.stringify({ worktree: { mainBranch: 'main' } }, null, 2),
      'utf-8',
    );
    const trickyFile = 'note-$(touch pwned-file).txt';
    fs.writeFileSync(path.join(wt, trickyFile), 'hello\n', 'utf-8');
    // 在非干净工作区运行 --dry-run 不应触发任何 shell 展开
    const r2 = runNode(WORKTREE_SYNC, ['--dry-run'], wt);
    assert.equal(fs.existsSync(path.join(wt, 'pwned-file')), false, '含 $() 的文件名绝不能被 shell 执行');
    assert.ok(typeof r2.status === 'number');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
