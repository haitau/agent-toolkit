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

const { exportRef, bumpDocsVersion, escapeRegExp } = await import(path.join(SCRIPTS_DIR, 'skills-update.js'));

function makeTempDir(prefix = 'skills-upd-test-') {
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

function stageProjectWithSkillsUpdate(repo) {
  const scriptsDir = path.join(repo, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  for (const f of ['agents-core.js', 'agents-config.js', 'skills-update.js']) {
    fs.copyFileSync(path.join(SCRIPTS_DIR, f), path.join(scriptsDir, f));
  }
  fs.writeFileSync(path.join(scriptsDir, 'package.json'), '{\n  "type": "module"\n}\n', 'utf-8');
  return path.join(scriptsDir, 'skills-update.js');
}

function runNode(scriptPath, args = [], cwd = TOOLKIT_ROOT, extraEnv = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env: { ...CLEAN_ENV, ...extraEnv },
    encoding: 'utf-8',
  });
}

test('P0-1: exportRef 拒绝注入 ref/subdir 且正常 ref 可正确导出快照', () => {
  const base = makeTempDir('export-ref-');
  const clone = path.join(base, 'clone');
  const marker = path.join(base, 'pwned-export');
  try {
    initGitRepo(clone, 'main');
    fs.mkdirSync(path.join(clone, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'sub', 'SKILL.md'), '# skill v1\n', 'utf-8');
    git(clone, ['add', 'sub/SKILL.md']);
    git(clone, ['commit', '-m', 'add skill']);
    const head = git(clone, ['rev-parse', '--short', 'HEAD']);

    // 注入 ref 必须返回 null 且不产生副作用
    assert.equal(exportRef(clone, `HEAD;touch ${marker}`, 'sub'), null);
    assert.equal(exportRef(clone, '--output=/tmp/x', 'sub'), null);
    assert.equal(exportRef(clone, head, `sub;touch ${marker}`), null);
    assert.equal(fs.existsSync(marker), false, '注入命令绝不能被执行');

    // 正常导出应还原精确目录内容
    const snap = exportRef(clone, head, 'sub');
    assert.ok(snap, '合法 ref 应成功导出');
    try {
      assert.equal(fs.readFileSync(path.join(snap.dir, 'SKILL.md'), 'utf-8'), '# skill v1\n');
    } finally {
      fs.rmSync(snap.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P1-2: repo-copy 的 git fetch 失败时返回 WARN 而非误报 OK', () => {
  const base = makeTempDir('fetch-warn-');
  const repo = path.join(base, 'proj');
  const clone = path.join(base, 'upstream-clone');
  try {
    initGitRepo(repo, 'main');
    initGitRepo(clone, 'main');
    // 指向不存在的本地路径作为 origin，确保 git fetch 必然失败
    git(clone, ['remote', 'add', 'origin', path.join(base, 'nonexistent-remote.git')]);
    fs.mkdirSync(path.join(clone, 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'skills', 'demo', 'SKILL.md'), '# demo\n', 'utf-8');
    git(clone, ['add', 'skills/demo/SKILL.md']);
    git(clone, ['commit', '-m', 'demo']);

    const script = stageProjectWithSkillsUpdate(repo);
    fs.writeFileSync(
      path.join(repo, 'scripts', 'skills-sources.json'),
      JSON.stringify({
        version: 1,
        skills: [
          {
            name: 'demo',
            channel: 'repo-copy',
            clone_path: clone,
            source_subdir: 'skills/demo',
            update_policy: 'follow-upstream',
          },
        ],
      }, null, 2),
      'utf-8',
    );

    const res = runNode(script, ['--check'], repo);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /无法确认上游（git fetch 失败/);
    assert.match(res.stdout, /异常 1/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P1-3 & P2-2: updateRepoCopy 复制 HEAD 快照而非脏工作树，且拒绝空 include 数组', () => {
  const base = makeTempDir('dirty-clone-');
  const repo = path.join(base, 'proj');
  const bare = path.join(base, 'origin.git');
  const clone = path.join(base, 'upstream-clone');
  try {
    initGitRepo(repo, 'main');
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ['init', '--bare', '-b', 'main']);

    initGitRepo(clone, 'main');
    git(clone, ['remote', 'add', 'origin', bare]);
    fs.mkdirSync(path.join(clone, 'skill-src'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'skill-src', 'SKILL.md'), '# committed v1\n', 'utf-8');
    git(clone, ['add', 'skill-src/SKILL.md']);
    git(clone, ['commit', '-m', 'v1']);
    git(clone, ['push', '-u', 'origin', 'main']);
    const v1Head = git(clone, ['rev-parse', '--short', 'HEAD']);

    // 在 clone 工作树制造未提交脏改动与未跟踪临时文件
    fs.writeFileSync(path.join(clone, 'skill-src', 'SKILL.md'), '# DIRTY UNCOMMITTED\n', 'utf-8');
    fs.writeFileSync(path.join(clone, 'skill-src', 'untracked.tmp'), 'junk\n', 'utf-8');

    const script = stageProjectWithSkillsUpdate(repo);

    // 1. P2-2: include: [] 必须被拒绝且不推进 installed_ref
    const regPath = path.join(repo, 'scripts', 'skills-sources.json');
    fs.writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        skills: [
          {
            name: 'demo',
            channel: 'repo-copy',
            clone_path: clone,
            source_subdir: 'skill-src',
            include: [],
            installed_ref: '0000000',
            update_policy: 'follow-upstream',
          },
        ],
      }, null, 2),
      'utf-8',
    );
    const rEmpty = runNode(script, ['--update', 'demo', '--yes'], repo);
    assert.equal(rEmpty.status, 0, rEmpty.stderr);
    assert.match(rEmpty.stdout, /include 必须为非空数组/);
    const regAfterEmpty = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
    assert.equal(regAfterEmpty.skills[0].installed_ref, '0000000', '空 include 不得推进基线');

    // 2. P1-3: 正常 update 必须从 HEAD 快照复制，不得带入脏工作树内容或未跟踪文件
    fs.writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        skills: [
          {
            name: 'demo',
            channel: 'repo-copy',
            clone_path: clone,
            source_subdir: 'skill-src',
            installed_ref: null,
            update_policy: 'follow-upstream',
          },
        ],
      }, null, 2),
      'utf-8',
    );
    const rUpd = runNode(script, ['--update', 'demo', '--yes'], repo);
    assert.equal(rUpd.status, 0, `${rUpd.stdout}\n${rUpd.stderr}`);
    assert.equal(
      fs.readFileSync(path.join(repo, '.agents', 'skills', 'demo', 'SKILL.md'), 'utf-8'),
      '# committed v1\n',
      '必须复制 HEAD 快照而非脏工作树',
    );
    assert.equal(
      fs.existsSync(path.join(repo, '.agents', 'skills', 'demo', 'untracked.tmp')),
      false,
      '不得复制 clone 工作树中未提交的杂文件',
    );
    const regAfterUpd = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
    assert.equal(regAfterUpd.skills[0].installed_ref, v1Head);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P2-3: bumpDocsVersion 正确转义含正则元字符的技能名', () => {
  const base = makeTempDir('bump-regex-');
  const docsFile = path.join(base, 'skills.md');
  try {
    assert.equal(escapeRegExp('foo.bar(1)[x]+'), 'foo\\.bar\\(1\\)\\[x\\]\\+');
    fs.writeFileSync(
      docsFile,
      [
        '### 1. demo.skill(v2)[beta]',
        '| **来源** | upstream v1.0.0 |',
        '',
        '### 2. other',
        '| **来源** | upstream v1.0.0 |',
        '',
      ].join('\n'),
      'utf-8',
    );
    const res = bumpDocsVersion({ name: 'demo.skill(v2)[beta]', docs_version: 'v1.0.0' }, '2.0.0', docsFile);
    assert.equal(res.ok, true, res.msg);
    const updated = fs.readFileSync(docsFile, 'utf-8');
    assert.match(updated, /### 1\. demo\.skill\(v2\)\[beta\]\n\| \*\*来源\*\* \| upstream v2\.0\.0 \|/);
    assert.match(updated, /### 2\. other\n\| \*\*来源\*\* \| upstream v1\.0\.0 \|/, '其他章节不得被误改');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P2-4: 缺少外部命令依赖（如 diff/rsync）时快速失败并退出非零', () => {
  const base = makeTempDir('missing-tools-');
  const repo = path.join(base, 'proj');
  const emptyBin = path.join(base, 'empty-bin');
  try {
    initGitRepo(repo, 'main');
    fs.mkdirSync(emptyBin, { recursive: true });
    const script = stageProjectWithSkillsUpdate(repo);
    fs.writeFileSync(path.join(repo, 'scripts', 'skills-sources.json'), JSON.stringify({ version: 1, skills: [] }), 'utf-8');

    const rCheck = runNode(script, ['--check'], repo, { PATH: emptyBin });
    assert.notEqual(rCheck.status, 0, '缺少 git/diff/tar 时必须非零退出');
    assert.match(rCheck.stderr, /缺少必需外部工具/);

    const rUpd = runNode(script, ['--update', '--all'], repo, { PATH: emptyBin });
    assert.notEqual(rUpd.status, 0, '缺少 rsync 时必须非零退出');
    assert.match(rUpd.stderr, /rsync/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P3-1: 注册表 JSON 损坏时错误信息明确包含文件路径', () => {
  const base = makeTempDir('bad-registry-');
  const repo = path.join(base, 'proj');
  try {
    initGitRepo(repo, 'main');
    const script = stageProjectWithSkillsUpdate(repo);
    const regPath = path.join(repo, 'scripts', 'skills-sources.json');
    fs.writeFileSync(regPath, '{ invalid json', 'utf-8');

    const res = runNode(script, ['--list'], repo);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /技能注册表解析失败/);
    assert.ok(res.stderr.includes('skills-sources.json'), '错误消息必须包含注册表路径');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
