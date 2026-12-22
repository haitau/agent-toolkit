import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLKIT_ROOT = path.resolve(TESTS_DIR, '..');
// 支持在产物仓（root/scripts/*.js）与上游仓（documents/scripts/toolkit-src/tests -> documents/scripts/*.js）双环境运行
const SCRIPTS_DIR = fs.existsSync(path.join(TOOLKIT_ROOT, 'scripts', 'agents-core.js'))
  ? path.join(TOOLKIT_ROOT, 'scripts')
  : path.resolve(TOOLKIT_ROOT, '..');
// git commit 会向 pre-commit 钩子导出 GIT_DIR/GIT_INDEX_FILE 等变量，若不剥离，
// 进程内 git 调用（runGit 继承 process.env）会被劫持到宿主仓而非用例的临时仓。
for (const k of Object.keys(process.env)) {
  if (k.startsWith('GIT_')) delete process.env[k];
}
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

const { STATE_FILE, patchMachineState, readMachineStateRaw, withFileLock } = await import(
  path.join(SCRIPTS_DIR, 'agents-core.js')
);
const {
  generateMcpJson,
  generateAntigravityMcpJson,
  renderOpenCodeMcp,
  renderCodexMcpToml,
} = await import(path.join(SCRIPTS_DIR, 'agents-registry.js'));
const { renderOpenCodeProviders, renderCodeBuddyModels } = await import(
  path.join(SCRIPTS_DIR, 'agents-sync.js')
);

const GITIGNORE_SCRIPT = path.join(SCRIPTS_DIR, 'agents-gitignore.js');
const SYNC_SCRIPT = path.join(SCRIPTS_DIR, 'agents-sync.js');
const INSTALL_SCRIPT = path.join(TOOLKIT_ROOT, 'install.mjs');
const UPDATER_SCRIPT = fs.existsSync(path.join(SCRIPTS_DIR, 'toolkit-update.js'))
  ? path.join(SCRIPTS_DIR, 'toolkit-update.js')
  : path.join(TOOLKIT_ROOT, 'toolkit-update.js');
const ENSURE_HOOK_SCRIPT = path.join(TOOLKIT_ROOT, 'hooks', 'ensure-skills-link.sh');
const TEMPLATES_DIR = path.join(TOOLKIT_ROOT, 'templates');

function makeTempDir(prefix = 'agent-toolkit-test-') {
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

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf-8');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function copyEngineToProject(repo) {
  const engineDir = path.join(repo, 'scripts', 'agent');
  fs.mkdirSync(engineDir, { recursive: true });
  const files = [
    'agents-core.js',
    'agents-config.js',
    'agents-registry.js',
    'agents-model.js',
    'agents-sync.js',
    'worktree-init.js',
    'worktree-sync.js',
    'model-switch.js',
    'mcp-manage.js',
    'skills-update.js',
    'agents-gitignore.js',
  ];
  for (const f of files) {
    fs.copyFileSync(path.join(SCRIPTS_DIR, f), path.join(engineDir, f));
  }
  fs.copyFileSync(UPDATER_SCRIPT, path.join(engineDir, 'toolkit-update.js'));
  fs.writeFileSync(path.join(engineDir, 'package.json'), '{\n  "type": "module"\n}\n', 'utf-8');
  return engineDir;
}

test('三档 git check-ignore 矩阵、渲染块快照与 install.mjs 默认块一致', () => {
  const base = makeTempDir('gi-matrix-');
  const isIgnored = (repo, rel) =>
    spawnSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: repo, env: CLEAN_ENV }).status === 0;

  try {
    const matrix = [
      [
        'public',
        [
          '.mcp.json',
          'scripts/agent/.build-hash',
          '.agents/mcp_config.json',
          '.claude/settings.local.json',
          '.machine-state.json',
          '.machine-state.json.lock',
          '.model-preset.json',
          '.agent-toolkit.defaults-snapshot.json',
          'opencode.jsonc',
          '.codebuddy/models.json',
          '.codebuddy/settings.local.json',
          '.codex/config.toml',
          '.codex-home/config.toml',
          '.pi/settings.json',
          '.claude/settings.sub1.json',
          '.claude/settings.sub1.secrets.json',
          '.agents/skills/demo/SKILL.md',
          '.claude/hooks/ensure-skills-link.sh',
          '.claude/settings.json',
          'agents.config.json',
        ],
        ['.claude/settings.sample.json', 'README.md'],
      ],
      [
        'team',
        [
          '.mcp.json',
          'scripts/agent/.build-hash',
          '.agents/mcp_config.json',
          '.claude/settings.local.json',
          '.machine-state.json.lock',
          '.model-preset.json',
          '.codex-home/config.toml',
          '.claude/settings.sub1.json',
          '.claude/settings.sub1.secrets.json',
          '.agents/skills/agent-env-init/SKILL.md',
        ],
        ['.claude/settings.sample.json', '.agents/skills/demo/SKILL.md', '.claude/settings.json', 'agents.config.json'],
      ],
      [
        'private',
        [
          '.mcp.json',
          'scripts/agent/.build-hash',
          '.agents/mcp_config.json',
          '.claude/settings.local.json',
          '.machine-state.json.lock',
          '.model-preset.json',
          'opencode.jsonc',
          '.codebuddy/models.json',
          '.codex/config.toml',
          '.codex-home/config.toml',
          '.pi/settings.json',
        ],
        ['.claude/settings.sub1.json', '.agents/skills/demo/SKILL.md', '.claude/settings.json', 'agents.config.json'],
      ],
    ];

    for (const [profile, mustIgnore, mustTrack] of matrix) {
      const repo = path.join(base, profile);
      fs.mkdirSync(repo, { recursive: true });
      initGitRepo(repo, 'main');
      fs.writeFileSync(path.join(repo, '.gitignore'), 'user-custom.log\n', 'utf-8');
      const r = runNode(GITIGNORE_SCRIPT, [profile, '--root', repo], repo);
      assert.equal(r.status, 0, r.stderr);
      const gi = fs.readFileSync(path.join(repo, '.gitignore'), 'utf-8');
      assert.match(gi, /^user-custom\.log$/m, '用户原有 .gitignore 规则必须保留');
      assert.match(gi, new RegExp(`^# >>> agent-toolkit runtime（${profile} 档`, 'm'));
      for (const p of mustIgnore) assert.equal(isIgnored(repo, p), true, `${profile} 应忽略 ${p}`);
      for (const p of mustTrack) assert.equal(isIgnored(repo, p), false, `${profile} 不应忽略 ${p}`);
    }

    // install.mjs 默认 GITIGNORE_BLOCK 与 public 档逐字同源
    const pubGi = fs.readFileSync(path.join(base, 'public', '.gitignore'), 'utf-8').trim();
    const installSrc = fs.readFileSync(INSTALL_SCRIPT, 'utf-8');
    const m = /const GITIGNORE_BLOCK = `([\s\S]*?)`;/.exec(installSrc);
    assert.ok(m, 'install.mjs 应包含 GITIGNORE_BLOCK');
    assert.equal(pubGi.endsWith(m[1]), true);

    // 旧版单标记块迁移验证
    const legacyRepo = path.join(base, 'legacy');
    fs.mkdirSync(legacyRepo, { recursive: true });
    initGitRepo(legacyRepo, 'main');
    fs.writeFileSync(
      path.join(legacyRepo, '.gitignore'),
      'keep-me/\n\n# agent-toolkit local runtime\n.mcp.json\n',
      'utf-8',
    );
    assert.equal(runNode(GITIGNORE_SCRIPT, ['multi', '--root', legacyRepo], legacyRepo).status, 0);
    const migrated = fs.readFileSync(path.join(legacyRepo, '.gitignore'), 'utf-8');
    assert.match(migrated, /^keep-me\/$/m);
    assert.equal(migrated.includes('# agent-toolkit local runtime'), false, '旧单标记块应被迁移替换');
    assert.match(migrated, /# >>> agent-toolkit runtime（team 档/, 'multi 别名应映射到 team 档');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('全渲染器快照测试：MCP / OpenCode / CodeBuddy / Codex TOML / Antigravity / Pi / Claude', () => {
  const subs = [
    {
      name: 'sub1',
      providerName: 'sub1',
      npm: '@ai-sdk/anthropic',
      headers: { 'anthropic-version': '2023-06-01' },
      urlSuffix: '/v1',
      cbUrlSuffix: null,
      cbUrl: null,
      ocUrl: null,
      keyPlaceholder: null,
      token: 'tok-sub1',
      baseURL: 'https://api.example.com',
      models: [
        { id: 'sonnet-4', limit: { context: 1000000, output: 131072 }, known: true },
        { id: 'haiku-4', limit: { context: 1000000, output: 131072 }, known: true },
      ],
      slots: { haiku: 'haiku-4', sonnet: 'sonnet-4', opus: 'sonnet-4' },
      slotsBase: { haiku: 'haiku-4', sonnet: 'sonnet-4', opus: 'sonnet-4' },
    },
  ];
  const servers = {
    'docs.search': { type: 'http', url: 'https://mcp.example.com/search', headers: { Authorization: 'Bearer tok-sub1' } },
    'local tool': { type: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'], env: { API_KEY: 'tok-sub1' } },
  };

  assert.deepEqual(
    generateMcpJson({ profile: 'alpha', disabled: ['off'] }, { tok: 'tok-sub1' }, {
      alpha: {
        'docs.search': () => servers['docs.search'],
        off: () => ({ type: 'http', url: 'https://mcp.example.com/off' }),
      },
    }),
    { mcpServers: { 'docs.search': servers['docs.search'] } },
  );

  assert.deepEqual(generateAntigravityMcpJson(servers), {
    mcpServers: {
      'docs.search': {
        serverUrl: 'https://mcp.example.com/search',
        headers: { Authorization: 'Bearer tok-sub1' },
      },
      'local tool': {
        command: 'npx',
        args: ['-y', 'demo-mcp'],
        env: { API_KEY: 'tok-sub1' },
      },
    },
  });

  const expectedToml = [
    '[mcp_servers."docs.search"]',
    'url = "https://mcp.example.com/search"',
    'http_headers = { Authorization = "Bearer tok-sub1" }',
    '',
    '[mcp_servers."local tool"]',
    'command = "npx"',
    'args = ["-y", "demo-mcp"]',
    'env = { API_KEY = "tok-sub1" }',
    '',
  ].join('\n');
  assert.equal(renderCodexMcpToml(servers), expectedToml);

  const ocProviders = renderOpenCodeProviders(subs);
  assert.match(ocProviders, /"sub1": \{/);
  assert.match(ocProviders, /"baseURL": "https:\/\/api\.example\.com\/v1"/);
  assert.match(ocProviders, /"sonnet-4": \{/);

  const ocMcp = renderOpenCodeMcp(servers);
  assert.match(ocMcp, /"docs\.search": \{[\s\S]*"type": "remote"/);
  assert.match(ocMcp, /"local tool": \{[\s\S]*"type": "local"/);
  assert.doesNotMatch(ocMcp, /"protocol"/);
  assert.match(
    renderOpenCodeMcp({
      legacy: { type: 'http', url: 'https://mcp.example.com/legacy', headers: { Authorization: 'Bearer tok-sub1' }, protocol: 'legacy' },
    }),
    /"protocol": "legacy"/,
  );
  assert.match(
    renderOpenCodeMcp({
      legacyLocal: { type: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'], env: { API_KEY: 'tok-sub1' }, protocol: 'legacy' },
    }),
    /"protocol": "legacy"/,
  );
  // OpenCode 专属 protocol 不泄漏到 Codex TOML
  assert.doesNotMatch(
    renderCodexMcpToml({
      legacy: { type: 'http', url: 'https://mcp.example.com/legacy', headers: { Authorization: 'Bearer tok-sub1' }, protocol: 'legacy' },
    }),
    /protocol/,
  );

  const cbModels = renderCodeBuddyModels(subs);
  assert.match(cbModels, /"id": "sonnet-4"/);
  assert.match(cbModels, /"url": "https:\/\/api\.example\.com\/v1"/);

  // 端到端渲染快照：走真实 agents-sync.js 验证全部输出文件格式可解析且与黄金结构一致
  const base = makeTempDir('renderer-e2e-');
  const repo = path.join(base, 'app');
  const noGlobalEnv = { AGENTS_SNAPSHOTS_DIR: path.join(base, 'no-global') };
  try {
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo, 'main');
    fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.pi'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codebuddy'), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATES_DIR, 'opencode.template.jsonc'), path.join(repo, 'opencode.template.jsonc'));
    fs.copyFileSync(path.join(TEMPLATES_DIR, 'models.template.json'), path.join(repo, '.codebuddy', 'models.template.json'));
    writeJson(path.join(repo, '.claude', 'settings.sub1.json'), {
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        ANTHROPIC_AUTH_TOKEN: 'tok-sub1',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku-4',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet-4',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'sonnet-4',
      },
    });
    writeJson(path.join(repo, '.pi', 'settings.json'), {
      defaultThinkingLevel: 'medium',
      userCustom: 42,
    });
    writeJson(path.join(repo, 'agents.config.json'), {
      defaultSubscription: 'sub1',
      agentDefaults: { pi: { provider: 'sub1', model: 'sonnet-4' } },
      providers: { sub1: { urlSuffix: '/v1' } },
      mcp: {
        defaultProfile: 'alpha',
        defaultDisabled: ['svc-off'],
        keys: { tok1: 'sub1' },
        requiredKeys: { alpha: ['tok1'] },
        profiles: {
          alpha: {
            'docs.search': { type: 'http', url: 'https://mcp.example.com/search', token: '${tok1}' },
            'svc-off': { type: 'http', url: 'https://mcp.example.com/off', token: '${tok1}' },
          },
        },
      },
    });

    const res = runNode(SYNC_SCRIPT, [], repo, noGlobalEnv);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);

    assert.deepEqual(readJson(path.join(repo, '.mcp.json')), {
      mcpServers: {
        'docs.search': { type: 'http', url: 'https://mcp.example.com/search', headers: { Authorization: 'Bearer tok-sub1' } },
      },
    });
    assert.deepEqual(readJson(path.join(repo, '.agents', 'mcp_config.json')), {
      mcpServers: {
        'docs.search': { serverUrl: 'https://mcp.example.com/search', headers: { Authorization: 'Bearer tok-sub1' } },
      },
    });
    const codexToml = fs.readFileSync(path.join(repo, '.codex', 'config.toml'), 'utf-8');
    assert.match(codexToml, /\[mcp_servers\."docs\.search"\]/);
    assert.match(codexToml, /http_headers = \{ Authorization = "Bearer tok-sub1" \}/);

    const ocRaw = fs.readFileSync(path.join(repo, 'opencode.jsonc'), 'utf-8')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1');
    const oc = JSON.parse(ocRaw);
    assert.equal(oc.providers.sub1.settings.baseURL, 'https://api.example.com/v1');
    assert.equal(oc.mcp.servers['docs.search'].type, 'remote');

    const cbModelsJson = readJson(path.join(repo, '.codebuddy', 'models.json'));
    assert.ok(cbModelsJson.models.some((m) => m.id === 'sonnet-4' && m.apiKey === 'tok-sub1'));
    assert.deepEqual(readJson(path.join(repo, '.codebuddy', 'settings.local.json')), {
      enabledMcpjsonServers: ['docs.search'],
      disabledMcpjsonServers: ['svc-off'],
    });
    assert.deepEqual(readJson(path.join(repo, '.pi', 'settings.json')), {
      defaultThinkingLevel: 'medium',
      userCustom: 42,
      defaultProvider: 'sub1',
      defaultModel: 'sonnet-4',
    });
    const ccLocal = readJson(path.join(repo, '.claude', 'settings.local.json'));
    assert.equal(ccLocal.env.ANTHROPIC_AUTH_TOKEN, 'tok-sub1');
    assert.deepEqual(ccLocal.disabledMcpjsonServers, ['svc-off']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('public 档 worktree 自动回链与 ensure-skills-link.sh 断链自愈', () => {
  const base = makeTempDir('public-wt-');
  const repo = path.join(base, 'app');
  const wt = path.join(base, 'app-wt');
  const noGlobalEnv = { AGENTS_SNAPSHOTS_DIR: path.join(base, 'no-global') };
  try {
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo, 'main');
    assert.equal(runNode(GITIGNORE_SCRIPT, ['public', '--root', repo], repo).status, 0);
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'public gi']);
    fs.mkdirSync(path.join(repo, '.agents', 'skills', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'skills', 'demo', 'SKILL.md'), '# demo\n', 'utf-8');
    fs.writeFileSync(path.join(repo, '.agents', 'rules', 'r.md'), '# rule\n', 'utf-8');
    git(repo, ['worktree', 'add', wt, '-b', 'feat/wt']);

    const syncRes = runNode(SYNC_SCRIPT, [], repo, noGlobalEnv);
    assert.equal(syncRes.status, 0, syncRes.stderr);
    assert.equal(fs.readFileSync(path.join(wt, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf-8'), '# demo\n');
    assert.equal(fs.readFileSync(path.join(wt, '.agents', 'skills', 'demo', 'SKILL.md'), 'utf-8'), '# demo\n');

    fs.rmSync(path.join(repo, '.claude', 'skills'), { recursive: true, force: true });
    fs.symlinkSync('../.agents/broken-target', path.join(repo, '.claude', 'skills'));
    const hookRes = spawnSync('bash', [ENSURE_HOOK_SCRIPT], { cwd: repo, env: CLEAN_ENV, encoding: 'utf-8' });
    assert.equal(hookRes.status, 0, hookRes.stderr);
    assert.equal(fs.existsSync(path.join(repo, '.claude', 'skills', 'demo', 'SKILL.md')), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('toolkit-update 迁移提示（.mcp.json / .agents/mcp_config.json / agents.config.json）与 .build-hash 同版本传播', () => {
  const base = makeTempDir('updater-mig-hash-');
  const repo = path.join(base, 'downstream');
  const remoteDir = path.join(base, 'remote');
  try {
    // 1. 准备本地镜像远端
    fs.mkdirSync(path.join(remoteDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(remoteDir, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(remoteDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(remoteDir, 'SKILL.md'), '# skill\n', 'utf-8');
    fs.copyFileSync(INSTALL_SCRIPT, path.join(remoteDir, 'install.mjs'));
    fs.copyFileSync(ENSURE_HOOK_SCRIPT, path.join(remoteDir, 'hooks', 'ensure-skills-link.sh'));
    for (const f of fs.readdirSync(TEMPLATES_DIR)) {
      fs.copyFileSync(path.join(TEMPLATES_DIR, f), path.join(remoteDir, 'templates', f));
    }
    for (const f of [
      'agents-core.js', 'agents-config.js', 'agents-registry.js', 'agents-model.js', 'agents-sync.js',
      'worktree-init.js', 'worktree-sync.js', 'model-switch.js', 'mcp-manage.js',
      'skills-update.js', 'agents-gitignore.js',
    ]) {
      fs.copyFileSync(path.join(SCRIPTS_DIR, f), path.join(remoteDir, 'scripts', f));
    }
    fs.copyFileSync(UPDATER_SCRIPT, path.join(remoteDir, 'scripts', 'toolkit-update.js'));
    fs.writeFileSync(path.join(remoteDir, 'scripts', 'package.json'), '{\n  "type": "module"\n}\n', 'utf-8');
    fs.writeFileSync(path.join(remoteDir, 'VERSION'), '20261204.1\n', 'utf-8');
    fs.writeFileSync(path.join(remoteDir, '.build-hash'), 'hash-aaa111\n', 'utf-8');

    // 2. 模拟旧 private 仓库曾跟踪 .mcp.json 与 .agents/mcp_config.json
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo, 'main');
    const engineDir = copyEngineToProject(repo);
    assert.equal(runNode(GITIGNORE_SCRIPT, ['private', '--root', repo], repo).status, 0);
    writeJson(path.join(repo, '.mcp.json'), { mcpServers: {} });
    writeJson(path.join(repo, '.agents', 'mcp_config.json'), { mcpServers: {} });
    writeJson(path.join(repo, 'agents.config.json'), {
      toolkitVersion: '20261101.1',
      updates: { sourceUrl: remoteDir, autoUpdate: false },
    });
    git(repo, ['add', '-f', '.mcp.json', '.agents/mcp_config.json', 'agents.config.json', '.gitignore', 'scripts']);
    git(repo, ['commit', '-m', 'old private tracked mcp']);

    const up1 = runNode(path.join(engineDir, 'toolkit-update.js'), [], repo);
    assert.equal(up1.status, 0, `${up1.stdout}\n${up1.stderr}`);
    assert.match(up1.stdout, /git rm --cached .*\.mcp\.json/);
    assert.match(up1.stdout, /\.agents\/mcp_config\.json/);
    assert.equal(fs.readFileSync(path.join(engineDir, '.build-hash'), 'utf-8').trim(), 'hash-aaa111');

    // 清理 tracked-but-ignored 并提交干净工作区，准备测同版本 rebuild
    git(repo, ['rm', '--cached', '.mcp.json', '.agents/mcp_config.json']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'upgraded']);

    // 同版本且同 hash → 已是最新
    const upSame = runNode(path.join(engineDir, 'toolkit-update.js'), [], repo);
    assert.equal(upSame.status, 0, upSame.stderr);
    assert.match(upSame.stdout, /已是最新/);

    // 3. 模拟上游同版本 rebuild：VERSION 不变，仅 .build-hash 与脚本内容变更
    fs.writeFileSync(path.join(remoteDir, '.build-hash'), 'hash-bbb222\n', 'utf-8');
    fs.appendFileSync(path.join(remoteDir, 'scripts', 'agents-config.js'), '\n// same-version rebuild marker\n', 'utf-8');

    // --post-merge 在 autoUpdate=false 时应检测并提示同版本构建更新，但不改文件
    const pmGate = runNode(path.join(engineDir, 'toolkit-update.js'), ['--post-merge'], repo);
    assert.equal(pmGate.status, 0, pmGate.stderr);
    assert.match(pmGate.stdout, /检测到同版本构建更新/);
    assert.equal(fs.readFileSync(path.join(engineDir, '.build-hash'), 'utf-8').trim(), 'hash-aaa111');

    // 手动运行应拉齐同版本 rebuild 并更新 scripts/agent/.build-hash
    const upHash = runNode(path.join(engineDir, 'toolkit-update.js'), [], repo);
    assert.equal(upHash.status, 0, `${upHash.stdout}\n${upHash.stderr}`);
    assert.match(upHash.stdout, /构建哈希变更/);
    assert.equal(fs.readFileSync(path.join(engineDir, '.build-hash'), 'utf-8').trim(), 'hash-bbb222');
    assert.match(fs.readFileSync(path.join(engineDir, 'agents-config.js'), 'utf-8'), /same-version rebuild marker/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('.machine-state.json 并发写互斥锁：多进程并行更新无后写覆盖丢失', async () => {
  const dir = makeTempDir('state-lock-');
  const workerCount = 6;
  const iterations = 5;
  const coreUrl = new URL(`file://${path.join(SCRIPTS_DIR, 'agents-core.js')}`).href;

  try {
    const workers = Array.from({ length: workerCount }, (_, idx) => {
      const code = `
        import { patchMachineState } from ${JSON.stringify(coreUrl)};
        const dir = ${JSON.stringify(dir)};
        const idx = ${idx};
        for (let i = 0; i < ${iterations}; i++) {
          patchMachineState(dir, (cur) => ({
            [\`worker_\${idx}\`]: i + 1,
            totalWrites: (cur.totalWrites || 0) + 1,
          }));
        }
      `;
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          cwd: dir,
          env: CLEAN_ENV,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('exit', (status) => {
          if (status === 0) resolve();
          else reject(new Error(`worker ${idx} exited ${status}: ${stderr}`));
        });
      });
    });

    await Promise.all(workers);

    const state = readMachineStateRaw(dir);
    assert.equal(state.totalWrites, workerCount * iterations, '并发增量累加总数绝不能丢失');
    for (let idx = 0; idx < workerCount; idx++) {
      assert.equal(state[`worker_${idx}`], iterations, `worker_${idx} 字段必须完整保留`);
    }
    assert.equal(fs.existsSync(path.join(dir, `${STATE_FILE}.lock`)), false, '锁文件用完必须释放清理');

    // 验证 stale 锁自动回收
    const lockPath = path.join(dir, `${STATE_FILE}.lock`);
    fs.writeFileSync(lockPath, '99999999\n', 'utf-8');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    patchMachineState(dir, { recovered: true });
    assert.equal(readMachineStateRaw(dir).recovered, true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('I1 写前自检：拒绝覆写受 Git 追踪的生成物（.mcp.json）', () => {
  const base = makeTempDir('tracked-guard-');
  const repo = path.join(base, 'app');
  const noGlobalEnv = { AGENTS_SNAPSHOTS_DIR: path.join(base, 'no-global') };
  try {
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo, 'main');
    fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });
    writeJson(path.join(repo, '.claude', 'settings.sub1.json'), {
      env: {
        ANTHROPIC_AUTH_TOKEN: 'tok-sub1',
        ANTHROPIC_BASE_URL: 'https://api.example.com/v1',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'flash',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'pro',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'max',
      },
    });
    writeJson(path.join(repo, 'agents.config.json'), {
      defaultSubscription: 'sub1',
      mcp: {
        defaultProfile: 'alpha',
        keys: { tok1: 'sub1' },
        requiredKeys: { alpha: ['tok1'] },
        profiles: { alpha: { svc: { type: 'http', url: 'https://mcp.example.com', token: '${tok1}' } } },
      },
    });
    const originalMcp = '{\n  "mcpServers": {\n    "handcrafted": { "type": "http", "url": "https://keep.example.com" }\n  }\n}\n';
    fs.writeFileSync(path.join(repo, '.mcp.json'), originalMcp, 'utf-8');
    git(repo, ['add', '.mcp.json', 'agents.config.json']);
    git(repo, ['commit', '-m', 'track mcp']);

    const res = runNode(SYNC_SCRIPT, [], repo, noGlobalEnv);
    assert.notEqual(res.status, 0, '生成物已被 git 跟踪时 agents-sync 必须拒绝覆写并退出非零');
    assert.match(res.stderr, /拒绝覆写受 Git 追踪的生成物/);
    assert.match(res.stderr, /git rm --cached \.mcp\.json/);
    assert.equal(fs.readFileSync(path.join(repo, '.mcp.json'), 'utf-8'), originalMcp, 'tracked .mcp.json 内容不得被改写');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('withFileLock 释放侧 token 校验：不误删被抢占后他人新建的锁', () => {
  const dir = makeTempDir('lock-release-');
  const lockPath = path.join(dir, `${STATE_FILE}.lock`);
  try {
    withFileLock(lockPath, () => {
      // 模拟临界区内锁被另一等待者抢占：锁文件内容已换成他人的 token
      fs.writeFileSync(lockPath, '99999999:other-token\n', 'utf-8');
    });
    assert.equal(fs.existsSync(lockPath), true, '锁已被他人抢占时不得删除该锁');
    assert.equal(fs.readFileSync(lockPath, 'utf-8').trim(), '99999999:other-token');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('withFileLock 陈锁原子抢占：多等待者并发回收后状态一致', async () => {
  const dir = makeTempDir('lock-stale-race-');
  const lockPath = path.join(dir, `${STATE_FILE}.lock`);
  const coreUrl = new URL(`file://${path.join(SCRIPTS_DIR, 'agents-core.js')}`).href;
  const workerCount = 4;
  const iterations = 3;
  try {
    // 构造 mtime 已过期的陈锁（死 PID），让所有 worker 同时进入回收路径
    fs.writeFileSync(lockPath, '99999999\n', 'utf-8');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const workers = Array.from({ length: workerCount }, (_, idx) => {
      const code = `
        import { patchMachineState } from ${JSON.stringify(coreUrl)};
        const dir = ${JSON.stringify(dir)};
        const idx = ${idx};
        for (let i = 0; i < ${iterations}; i++) {
          patchMachineState(dir, (cur) => ({
            [\`worker_\${idx}\`]: i + 1,
            totalWrites: (cur.totalWrites || 0) + 1,
          }));
        }
      `;
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
          cwd: dir,
          env: CLEAN_ENV,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('exit', (status) => {
          if (status === 0) resolve();
          else reject(new Error(`worker ${idx} exited ${status}: ${stderr}`));
        });
      });
    });

    await Promise.all(workers);
    assert.equal(
      readMachineStateRaw(dir).totalWrites,
      workerCount * iterations,
      '陈锁抢占不得造成并发写丢失',
    );
    assert.equal(fs.existsSync(lockPath), false, '锁文件用完必须释放清理');
    assert.equal(
      fs.readdirSync(dir).filter((f) => f.includes('claim')).length,
      0,
      '项目目录不得残留抢占临时文件',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
