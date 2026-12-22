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

const SYNC_SCRIPT = path.join(SCRIPTS_DIR, 'agents-sync.js');
const TEMPLATES_DIR = path.join(TOOLKIT_ROOT, 'templates');

const {
  buildProfilesFromConfig,
  validateMcpProfilesConfig,
  renderCodexMcpToml,
} = await import(path.join(SCRIPTS_DIR, 'agents-registry.js'));
const { renderCodeBuddyModels } = await import(path.join(SCRIPTS_DIR, 'agents-sync.js'));

function makeTempDir(prefix = 'sync-reg-test-') {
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

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf-8');
}

test('P1-1: cleanupStaleLinks 保留受 Git 追踪的陈旧软链，仅清理未追踪陈旧软链', () => {
  const base = makeTempDir('stale-symlink-');
  const repo = path.join(base, 'app');
  const noGlobalEnv = { AGENTS_SNAPSHOTS_DIR: path.join(base, 'no-global') };
  try {
    initGitRepo(repo, 'main');
    fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.opencode'), { recursive: true });

    // 受 Git 追踪的指向 .agents/rules 的陈旧软链（.opencode 不再维护 rules 软链）
    fs.symlinkSync('../.agents/rules', path.join(repo, '.opencode', 'rules'));
    git(repo, ['add', '.opencode/rules']);
    git(repo, ['commit', '-m', 'track custom symlink']);

    // 未追踪的陈旧指向 .agents/rules 的软链
    fs.symlinkSync('../.agents/rules', path.join(repo, '.claude', 'legacy-rules'));

    const res = runNode(SYNC_SCRIPT, [], repo, noGlobalEnv);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(
      fs.lstatSync(path.join(repo, '.opencode', 'rules')).isSymbolicLink(),
      true,
      '受 Git 追踪的软链绝不能被删除',
    );
    assert.equal(
      fs.existsSync(path.join(repo, '.claude', 'legacy-rules')),
      false,
      '未追踪的陈旧软链应被清理',
    );
    assert.match(res.stdout, /跳过受 Git 追踪的链接 \.opencode\/rules/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P2-1: buildProfilesFromConfig / validateMcpProfilesConfig 校验 schema 与未解析占位符', () => {
  assert.throws(
    () => buildProfilesFromConfig({ profiles: { p1: { s1: { type: 'http' } } } }),
    /url/,
  );
  assert.throws(
    () => buildProfilesFromConfig({ profiles: { p1: { s1: { type: 'grpc', url: 'https://x' } } } }),
    /type 无效/,
  );
  assert.throws(
    () => buildProfilesFromConfig({ profiles: { p1: { s1: { type: 'stdio' } } } }),
    /command/,
  );

  // validateMcpProfilesConfig 应检出未在 requiredKeys 声明的占位符
  const issues = validateMcpProfilesConfig({
    profiles: {
      p1: {
        svc: { type: 'http', url: 'https://mcp.example.com/${missingVar}', token: '${tok}' },
      },
    },
    requiredKeys: { p1: ['tok'] },
  });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].variable, 'missingVar');

  // 未解析占位符应在调用 factory 时立即抛错
  const profiles = buildProfilesFromConfig({
    profiles: {
      p1: {
        svc: { type: 'http', url: 'https://mcp.example.com/${missingVar}', token: '${tok}' },
      },
    },
  });
  assert.throws(
    () => profiles.p1.svc({ tok: 'ok' }),
    /存在未解析变量.*\$\{missingVar\}/,
  );
});

test('P2-5: renderCodexMcpToml 规范化 OpenCode/Antigravity 字段并拦截嵌套对象', () => {
  const toml = renderCodexMcpToml({
    localTool: {
      type: 'local',
      command: ['npx', '-y', 'demo-mcp'],
      environment: { API_KEY: 'secret-val' },
    },
    remoteTool: {
      serverUrl: 'https://mcp.example.com/sse',
      headers: { Authorization: 'Bearer abc' },
    },
  });

  assert.match(toml, /\[mcp_servers\.localTool\]/);
  assert.match(toml, /command = "npx"/);
  assert.match(toml, /args = \["-y", "demo-mcp"\]/);
  assert.match(toml, /env = \{ API_KEY = "secret-val" \}/);
  assert.match(toml, /url = "https:\/\/mcp\.example\.com\/sse"/);
  assert.match(toml, /http_headers = \{ Authorization = "Bearer abc" \}/);

  // 嵌套对象或对象数组必须显式抛错，避免产出非法 TOML
  assert.throws(
    () => renderCodexMcpToml({ bad: { command: 'x', meta: { nested: { a: 1 } } } }),
    /不支持的嵌套结构/,
  );
  assert.throws(
    () => renderCodexMcpToml({ bad2: { command: 'x', args: [{ k: 1 }] } }),
    /不支持的嵌套对象数组/,
  );
});

test('P2-6: 缺少 MCP key 时 opencode.jsonc 仍刷新模型配置并保留既有 mcp 块', () => {
  const base = makeTempDir('oc-decouple-');
  const repo = path.join(base, 'app');
  const noGlobalEnv = { AGENTS_SNAPSHOTS_DIR: path.join(base, 'no-global') };
  try {
    initGitRepo(repo, 'main');
    fs.mkdirSync(path.join(repo, '.agents', 'rules'), { recursive: true });
    fs.copyFileSync(path.join(TEMPLATES_DIR, 'opencode.template.jsonc'), path.join(repo, 'opencode.template.jsonc'));
    writeJson(path.join(repo, '.claude', 'settings.sub1.json'), {
      env: {
        ANTHROPIC_BASE_URL: 'https://api.example.com',
        ANTHROPIC_AUTH_TOKEN: 'tok-sub1',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'haiku-v2',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet-v2',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'sonnet-v2',
      },
    });
    // 预置旧的 opencode.jsonc（含手写/历史 mcp 块与旧模型名）
    writeJson(path.join(repo, 'opencode.jsonc'), {
      model: 'sub1/old-model',
      providers: { sub1: { settings: { baseURL: 'https://old.example.com' } } },
      mcp: {
        servers: {
          preserved: { type: 'remote', url: 'https://keep.example.com/mcp' },
        },
      },
    });
    // agents.config.json 配置了无法解析的 MCP requiredKey，触发 mcpResult.skipped
    writeJson(path.join(repo, 'agents.config.json'), {
      defaultSubscription: 'sub1',
      providers: { sub1: { urlSuffix: '/v1' } },
      mcp: {
        defaultProfile: 'alpha',
        keys: { missingKey: 'nonexistent-sub' },
        requiredKeys: { alpha: ['missingKey'] },
        profiles: {
          alpha: {
            svc: { type: 'http', url: 'https://mcp.example.com', token: '${missingKey}' },
          },
        },
      },
    });

    const res = runNode(SYNC_SCRIPT, [], repo, noGlobalEnv);
    // MCP 缺密钥时退出码为 1 以告警，但其余平面（含 opencode.jsonc 模型段）必须完成刷新
    assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
    const ocRaw = fs.readFileSync(path.join(repo, 'opencode.jsonc'), 'utf-8')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1');
    const oc = JSON.parse(ocRaw);
    assert.equal(oc.providers.sub1.settings.baseURL, 'https://api.example.com/v1', 'providers 应刷新为最新配置');
    assert.deepEqual(
      oc.mcp,
      { servers: { preserved: { type: 'remote', url: 'https://keep.example.com/mcp' } } },
      '原有 mcp 块必须原样保留',
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('P3-3: renderCodeBuddyModels 根据 supportsVision 元数据正确设置 supportsImages', () => {
  const subs = [
    {
      name: 'sub1',
      providerName: 'sub1',
      urlSuffix: '/v1',
      cbUrlSuffix: null,
      cbUrl: null,
      token: 'tok-1',
      baseURL: 'https://api.example.com',
      models: [
        { id: 'vision-from-limit', limit: { context: 200000, output: 16384, supportsVision: true } },
        { id: 'vision-from-catalog', limit: { context: 200000, output: 16384 } },
        { id: 'text-only', limit: { context: 200000, output: 16384 } },
      ],
    },
  ];
  const fragment = renderCodeBuddyModels(subs, { capability: { 'vision-from-catalog': { supportsVision: true } } });
  const rendered = JSON.parse(`[${fragment.replace(/,(\s*[}\]])/g, '$1').replace(/,\s*$/, '')}]`);
  const byId = Object.fromEntries(rendered.map((m) => [m.id, m]));
  assert.equal(byId['vision-from-limit'].supportsImages, true);
  assert.equal(byId['vision-from-catalog'].supportsImages, true);
  assert.equal(byId['text-only'].supportsImages, false);
});

// 模型预设解析：generic 内核只依赖订阅快照与 preset，不携带任何私有订阅名。
test('agents-model: normalize presets + resolve all five agents + scope precedence', async () => {
  const model = await import(path.join(SCRIPTS_DIR, 'agents-model.js'));
  const snapshots = {
    sub1: {
      env: {
        ANTHROPIC_AUTH_TOKEN: 't1',
        ANTHROPIC_BASE_URL: 'https://sub1.example/v1',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 's1-h',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 's1-s[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 's1-o[1m]',
      },
      model: 'sonnet',
      effortLevel: 'high',
    },
    sub2: {
      env: {
        ANTHROPIC_AUTH_TOKEN: 't2',
        ANTHROPIC_BASE_URL: 'https://sub2.example/v1',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 's2-h',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 's2-s',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 's2-o',
      },
    },
  };
  const subs = model.subscriptionsFromSnapshots(snapshots);
  const presets = model.normalizeModelPresets({
    globalAgentDefaults: {
      claude: { subscription: 'sub2' },
      codex: { provider: 'sub2', model: 's2-s' },
      opencode: { provider: 'sub2', model: 's2-s' },
      pi: { provider: 'sub2', model: 's2-s' },
      codebuddy: { provider: 'sub2', model: 'custom-local:s2-s' },
    },
    presets: {
      primary: {
        claude: { subscription: 'sub1', model: 's1-s' },
        codex: { subscription: 'sub1', model: 's1-s' },
        opencode: { subscription: 'sub1', model: 's1-s' },
        pi: { subscription: 'sub1', model: 's1-s' },
        codebuddy: { subscription: 'sub1', model: 's1-s' },
      },
    },
  });
  assert.ok(presets.default, 'default preset 必须从 globalAgentDefaults 派生');
  assert.equal(presets.primary.codex.model, 's1-s');

  const targets = Object.fromEntries(
    model.MODEL_AGENTS.map((agent) => [
      agent,
      model.resolveAgentTarget({
        agent,
        target: model.getPresetForAgent(presets, 'primary', agent),
        subscriptions: subs,
      }),
    ]),
  );
  assert.equal(targets.claude.slot, 'sonnet');
  assert.equal(targets.claude.model, 's1-s');
  assert.equal(targets.codex.profile, 'sub1');
  assert.equal(targets.codex.model, 's1-s');
  assert.equal(targets.opencode.modelRef, 'sub1/s1-s');
  assert.equal(targets.opencode.smallModelRef, 'sub1/s1-h');
  assert.equal(targets.pi.provider, 'sub1');
  assert.equal(targets.codebuddy.nativeModel, 'custom-local:s1-s');

  const state = {
    globalModelPreset: 'default',
    projectModelPreset: 'primary',
    slotModelPresets: { wt1: 'default' },
    projectAgentPresets: { codex: 'default' },
  };
  const cfg = { modelPreset: 'default' };
  assert.deepEqual(model.pickScopedPreset({ agent: 'codex', state, cfg, slotKey: '.' }), {
    preset: 'default',
    source: 'project',
  });
  assert.deepEqual(model.pickScopedPreset({ agent: 'codex', state, cfg, slotKey: 'wt1' }), {
    preset: 'default',
    source: 'slot',
  });
  assert.deepEqual(
    model.pickScopedPreset({ agent: 'codex', state, cfg, slotKey: 'wt1', sessionPreset: 'primary' }),
    { preset: 'primary', source: 'session' },
  );
  assert.deepEqual(model.resolveEffectivePreset({ agent: 'pi', state: { globalModelPreset: 'default' }, cfg: {}, slotKey: '.' }), {
    preset: 'default',
    source: 'global',
  });
});

test('agents-model: rewriteCodexTopLevelConfig 只改顶层模型/provider，保留 provider/MCP 表', async () => {
  const model = await import(path.join(SCRIPTS_DIR, 'agents-model.js'));
  const src = [
    '# user comment',
    'model = "old-model"',
    'model_provider = "old"',
    'model_context_window = 123',
    'model_catalog_json = "/old/catalog.json"',
    'model_reasoning_effort = "high"',
    '',
    '[model_providers.p2]',
    'name = "P2"',
    'base_url = "https://p2.example/v1"',
    '',
    '[mcp_servers.demo]',
    'url = "https://mcp.example"',
    '',
  ].join('\n');
  const out = model.rewriteCodexTopLevelConfig(
    src,
    { model: 'm2', profile: 'p2' },
    { contextWindow: 1000000, catalogPath: '/home/u/.codex/catalogs/p2.json' },
  );
  assert.match(out, /^model = "m2"$/m);
  assert.match(out, /^model_provider = "p2"$/m);
  assert.match(out, /^model_context_window = 1000000$/m);
  assert.match(out, /^model_catalog_json = "\/home\/u\/\.codex\/catalogs\/p2\.json"$/m);
  assert.match(out, /^model_reasoning_effort = "high"$/m, '未托管的 reasoning effort 应保留');
  assert.doesNotMatch(out, /^model = "old-model"$/m);
  assert.doesNotMatch(out, /^model_context_window = 123$/m);
  assert.match(out, /\[model_providers\.p2\][\s\S]*?base_url = "https:\/\/p2\.example\/v1"/);
  assert.match(out, /\[mcp_servers\.demo\][\s\S]*?url = "https:\/\/mcp\.example"/);
  assert.match(out, /^# user comment$/m);
});
