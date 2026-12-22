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
const INSTALL_SCRIPT = path.join(TOOLKIT_ROOT, 'install.mjs');
const TEMPLATES_DIR = path.join(TOOLKIT_ROOT, 'templates');
const HOOKS_DIR = path.join(TOOLKIT_ROOT, 'hooks');
const UPDATER_SCRIPT = fs.existsSync(path.join(SCRIPTS_DIR, 'toolkit-update.js'))
  ? path.join(SCRIPTS_DIR, 'toolkit-update.js')
  : path.join(TOOLKIT_ROOT, 'toolkit-update.js');

for (const k of Object.keys(process.env)) {
  if (k.startsWith('GIT_')) delete process.env[k];
}
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

function makeTempDir(prefix = 'install-test-') {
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

function stageToolkitBundle(bundleDir) {
  fs.mkdirSync(path.join(bundleDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(bundleDir, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(bundleDir, 'hooks'), { recursive: true });
  fs.copyFileSync(INSTALL_SCRIPT, path.join(bundleDir, 'install.mjs'));
  fs.copyFileSync(path.join(TOOLKIT_ROOT, 'SKILL.md'), path.join(bundleDir, 'SKILL.md'));
  for (const f of [
    'agents-core.js', 'agents-config.js', 'agents-registry.js', 'agents-model.js', 'agents-sync.js',
    'worktree-init.js', 'worktree-sync.js', 'model-switch.js', 'mcp-manage.js',
    'skills-update.js', 'agents-gitignore.js',
  ]) {
    fs.copyFileSync(path.join(SCRIPTS_DIR, f), path.join(bundleDir, 'scripts', f));
  }
  fs.copyFileSync(UPDATER_SCRIPT, path.join(bundleDir, 'scripts', 'toolkit-update.js'));
  fs.writeFileSync(path.join(bundleDir, 'scripts', 'package.json'), '{\n  "type": "module"\n}\n', 'utf-8');
  for (const f of fs.readdirSync(TEMPLATES_DIR)) {
    fs.copyFileSync(path.join(TEMPLATES_DIR, f), path.join(bundleDir, 'templates', f));
  }
  for (const f of fs.readdirSync(HOOKS_DIR)) {
    fs.copyFileSync(path.join(HOOKS_DIR, f), path.join(bundleDir, 'hooks', f));
  }
  return path.join(bundleDir, 'install.mjs');
}

function runNode(scriptPath, args = [], cwd = TOOLKIT_ROOT) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env: CLEAN_ENV,
    encoding: 'utf-8',
  });
}

test('P3-4: install.mjs 首次安装与幂等重装不产生备份；存在本地改动时先备份再覆盖', () => {
  const base = makeTempDir('install-bak-');
  const bundleDir = path.join(base, 'bundle');
  const repo = path.join(base, 'app');
  try {
    const installScript = stageToolkitBundle(bundleDir);
    initGitRepo(repo, 'main');

    const skillsRoot = path.join(repo, '.agents', 'skills');
    const skillMd = path.join(skillsRoot, 'agent-env-init', 'SKILL.md');
    const listBackups = () =>
      fs.existsSync(skillsRoot)
        ? fs.readdirSync(skillsRoot).filter((d) => d.startsWith('.agent-env-init.bak.'))
        : [];

    // 1. 首次安装：无备份目录
    const r1 = runNode(installScript, ['--dir', repo], repo);
    assert.equal(r1.status, 0, `${r1.stdout}\n${r1.stderr}`);
    assert.equal(fs.existsSync(skillMd), true);
    assert.deepEqual(listBackups(), [], '首次安装不应创建备份目录');

    // 2. 幂等重装（无本地改动）：无备份目录
    const r2 = runNode(installScript, ['--dir', repo], repo);
    assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);
    assert.deepEqual(listBackups(), [], '无改动重装不应创建备份目录');

    // 3. 本地改动 SKILL.md 后重装：备份原文件到 .agent-env-init.bak.* 且目标更新为新版
    const customContent = '# custom local edit\n';
    fs.writeFileSync(skillMd, customContent, 'utf-8');
    const r3 = runNode(installScript, ['--dir', repo], repo);
    assert.equal(r3.status, 0, `${r3.stdout}\n${r3.stderr}`);
    assert.match(r3.stdout, /覆盖前已备份至/);

    const backups = listBackups();
    assert.equal(backups.length, 1, '本地改动重装应生成 1 个备份目录');
    assert.equal(
      fs.readFileSync(path.join(skillsRoot, backups[0], 'SKILL.md'), 'utf-8'),
      customContent,
      '备份目录应完整保存用户本地改动',
    );
    assert.equal(
      fs.readFileSync(skillMd, 'utf-8'),
      fs.readFileSync(path.join(bundleDir, 'SKILL.md'), 'utf-8'),
      '目标文件应更新为最新安装版本',
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
