'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const orch = require('../src/orchestrator');
const snap = require('../src/snapshot');

test('normalizeOrchestratorConfig should parse valid settings and drop unsafe flags', () => {
  const { config, errors } = orch.normalizeOrchestratorConfig(
    {
      orchestrator: {
        command: 'claude',
        workerAgent: 'claude',
        workerFlags: ['--model', 'opus', '$(rm -rf ~)'],
        promptFile: './orchestrator.md',
        instructions: 'Keep replies concise.',
        allowWorkerControl: true,
      },
    },
    '/tmp/cfg'
  );
  assert.equal(config.command, 'claude');
  assert.equal(config.workerAgent, 'claude');
  assert.deepEqual(config.workerFlags, ['--model', 'opus']);
  assert.equal(config.promptFile, path.resolve('/tmp/cfg/orchestrator.md'));
  assert.equal(config.instructions, 'Keep replies concise.');
  assert.equal(config.allowWorkerControl, true);
  assert.equal(errors.length, 1);
});

test('buildOrchestratorPrompt should stay generic by default and append local promptFile and instructions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-orch-'));
  try {
    const promptFile = path.join(dir, 'custom.md');
    fs.writeFileSync(promptFile, 'Always tag ready PRs with needs review.', 'utf8');

    const generic = orch.buildOrchestratorPrompt();
    assert.match(generic, /vibedeck-ctl status/);
    assert.doesNotMatch(generic, /Local Instructions/);

    const customized = orch.buildOrchestratorPrompt({
      localConfig: { promptFile, instructions: 'Prefer small PRs.' },
    });
    assert.match(customized, /## Local Instructions/);
    assert.match(customized, /Always tag ready PRs with needs review\./);
    assert.match(customized, /Prefer small PRs\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveTargetTab should resolve by index, slug, exact name, unique substring, and report ambiguity', () => {
  const workers = [
    { index: 1, id: 'id-1', slug: 'tg_aaa', name: 'Auth middleware' },
    { index: 2, id: 'id-2', slug: 'tg_bbb', name: 'Auth tests' },
    { index: 3, id: 'id-3', slug: 'tg_ccc', name: 'Billing refactor' },
  ];

  assert.equal(orch.resolveTargetTab(workers, '2').tab.slug, 'tg_bbb');
  assert.equal(orch.resolveTargetTab(workers, 'tg_ccc').tab.index, 3);
  assert.equal(orch.resolveTargetTab(workers, 'id-1').tab.slug, 'tg_aaa');
  assert.equal(orch.resolveTargetTab(workers, 'auth tests').tab.slug, 'tg_bbb');
  assert.equal(orch.resolveTargetTab(workers, 'billing').tab.slug, 'tg_ccc');

  const amb = orch.resolveTargetTab(workers, 'auth');
  assert.match(amb.error, /multiple tabs match/i);
  assert.equal(amb.matches.length, 2);

  const missing = orch.resolveTargetTab(workers, '9');
  assert.match(missing.error, /no worker tab #9/i);
});

test('buildWorkerCommand should quote prompts safely and drop unsafe flags', () => {
  assert.equal(orch.buildWorkerCommand({ agent: 'pi', prompt: "Fix it's bug", flags: ['--model', 'sonnet', '; evil'] }), "pi --model sonnet 'Fix it'\\''s bug'");
  assert.equal(orch.buildWorkerCommand({ agent: 'claude', prompt: 'Check CI' }), "claude 'Check CI'");
  assert.equal(orch.buildWorkerCommand({ agent: 'shell', prompt: 'npm run dev' }), 'npm run dev');
  assert.equal(orch.buildWorkerCommand({ agent: 'shell' }), null);
});

test('controlSocketPath should stay within macOS Unix socket path length limits', () => {
  assert.equal(orch.controlSocketPath('/tmp/vd'), '/tmp/vd/ctl.sock');
  const deep = '/tmp/' + 'a'.repeat(110);
  const sock = orch.controlSocketPath(deep);
  assert.equal(Buffer.byteLength(sock, 'utf8') <= 95, true);
  assert.match(sock, /vibedeck-ctl-[a-f0-9]{12}\.sock$/);
});

test('buildSnapshot should preserve orchestrator role on sessions', () => {
  const snapshot = snap.buildSnapshot({
    state: {
      repos: [
        {
          id: 'r1',
          name: 'acme-api',
          cwd: '/repo/acme-api',
          sessions: [
            { id: 's0', slug: 'tg_king', role: 'orchestrator', name: 'Orchestrator', nameSource: 'manual', cwd: '/repo/acme-api' },
            { id: 's1', slug: 'tg_w1', name: 'Bug fix', nameSource: 'manual', cwd: '/repo/acme-api' },
          ],
        },
      ],
    },
    agentsBySlug: {
      tg_king: { kind: 'pi', sessionId: 'orch-1', cwd: '/repo/acme-api', sessionFile: '/o.jsonl', flags: [] },
    },
    trigger: 'manual',
  });
  assert.equal(snapshot.repos[0].sessions[0].role, 'orchestrator');
  assert.equal(snapshot.repos[0].sessions[1].role, undefined);
});
