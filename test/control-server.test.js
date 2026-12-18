'use strict';

// Integration tests for the per-scope Orchestrator control server + vibedeck-ctl CLI.
// Spins up a real Unix domain socket with mock runtime state, mock PTYs, real
// transcript files, and real pi inbox files — no Electron window required.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createControlServer } = require('../src/control-server');
const { createTabIndex } = require('../src/tab-index');
const orch = require('../src/orchestrator');
const transcript = require('../src/transcript');

const CTL_BIN = path.join(__dirname, '..', 'integrations', 'bin', 'vibedeck-ctl');

function runCtl(args, env, stdinText = null) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CTL_BIN, ...args], { env, timeout: 10000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code || 1 : 0, stdout, stderr });
    });
    if (stdinText != null) child.stdin.end(stdinText);
  });
}

function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-ctl-test-'));
  const scopeADir = path.join(root, 'repo-a');
  const scopeBDir = path.join(root, 'repo-b');
  const configDir = path.join(root, 'local');
  const inboxDir = path.join(root, 'inbox');
  fs.mkdirSync(scopeADir);
  fs.mkdirSync(scopeBDir);
  fs.mkdirSync(configDir);
  fs.mkdirSync(inboxDir);

  const piTranscript = path.join(root, 'w1.jsonl');
  fs.writeFileSync(
    piTranscript,
    [
      JSON.stringify({ type: 'message', timestamp: '2026-10-26T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Investigate flaky retry on https://chat.example/thread/998877' }] } }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-26T10:00:05Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Found a missing await in retry loop.' }] },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const stoppedTranscript = path.join(root, 'w3-stopped.jsonl');
  fs.writeFileSync(
    stoppedTranscript,
    [
      JSON.stringify({ type: 'message', timestamp: '2026-10-25T15:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Investigate invoice PDF font rendering bug' }] } }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-25T15:02:00Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Switched PDF renderer to embed fallback fonts.' }] },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const runtime = {
    repos: [
      {
        id: 'repo-a',
        name: 'acme-api',
        cwd: scopeADir,
        sessions: [
          { id: 'sa-king', slug: 'tg_king_a', role: 'orchestrator', name: 'Orchestrator', cwd: scopeADir, tags: [], tickets: [], prs: [] },
          { id: 'sa-1', slug: 'tg_w1', role: 'worker', name: 'Retry bug', cwd: scopeADir, tags: ['in progress'], tickets: [], prs: ['https://github.com/acme/api/pull/42'] },
          { id: 'sa-2', slug: 'tg_w2', role: 'worker', name: 'Claude refactor', cwd: scopeADir, tags: [], tickets: [], prs: [] },
          {
            id: 'sa-stopped',
            slug: 'tg_stopped',
            role: 'worker',
            name: 'Invoice PDF fix',
            cwd: scopeADir,
            tags: ['needs QA'],
            tickets: [],
            prs: [],
            lastAgent: { kind: 'pi', sessionId: 'pi-stopped', cwd: scopeADir, sessionFile: stoppedTranscript, flags: [] },
          },
        ],
      },
      {
        id: 'repo-b',
        name: 'web-app',
        cwd: scopeBDir,
        sessions: [
          { id: 'sb-1', slug: 'tg_other', role: 'worker', name: 'Secret other scope', cwd: scopeBDir, tags: [], tickets: [], prs: [] },
        ],
      },
    ],
    activeRepoId: 'repo-a',
    activeSessionByRepo: { 'repo-a': 'sa-king' },
    windowFocused: true,
    activityBySessionId: {
      'sa-1': { agentState: 'working', attention: null, lastOutput: Date.now(), busy: true },
      'sa-2': { agentState: 'idle', attention: { kind: 'done', detail: '', at: Date.now() - 5000 }, lastOutput: Date.now(), busy: false },
    },
  };

  const ptyWrites = { tg_w1: [], tg_w2: [] };
  const rings = { tg_w1: transcript.createRingBuffer(), tg_w2: transcript.createRingBuffer() };
  rings.tg_w2.append('Ready for next task.\n$ \n');

  const ptysBySlug = {
    tg_king_a: { ptyId: 'p0', proc: { pid: 1000, write() {} }, ring: transcript.createRingBuffer() },
    tg_w1: { ptyId: 'p1', proc: { pid: 1001, write: (d) => ptyWrites.tg_w1.push(d) }, ring: rings.tg_w1 },
    tg_w2: { ptyId: 'p2', proc: { pid: 1002, write: (d) => ptyWrites.tg_w2.push(d) }, ring: rings.tg_w2 },
  };

  const discovered = {
    tg_w1: { kind: 'pi', pid: 2001, sessionId: 'pi-sess-1', cwd: scopeADir, sessionFile: piTranscript, flags: [] },
    tg_w2: { kind: 'claude', pid: 2002, sessionId: 'cl-sess-2', cwd: scopeADir, sessionFile: null, flags: [] },
  };

  const tabIndex = createTabIndex({ indexDir: path.join(root, 'tab-index'), snapshotsDir: path.join(root, 'snapshots') });
  const rendererCalls = [];
  const server = createControlServer({
    socketPath: orch.controlSocketPath(root),
    token: 'test-token-123',
    configDir,
    registryDir: path.join(root, 'registry'),
    inboxDir,
    getRuntimeState: () => runtime,
    liveShells: () => Object.entries(ptysBySlug).map(([slug, p]) => ({ slug, pid: p.proc.pid, ptyId: p.ptyId })),
    getPtyBySlug: (slug) => ptysBySlug[slug] || null,
    getWorkSnapshot: () => ({
      tickets: {},
      statuses: {
        'https://github.com/acme/api/pull/42': { repo: 'acme/api', number: 42, title: 'Fix retry await', state: 'OPEN', isDraft: false, checks: 'FAILURE', reviewDecision: null },
      },
    }),
    tabIndex,
    discoverAgentsFn: () => ({ agents: discovered, unidentified: [] }),
    requestRenderer: async (action, params) => {
      rendererCalls.push({ action, params });
      if (action === 'spawn') {
        const created = { id: 'sa-3', slug: 'tg_w3', role: 'worker', name: params.name || 'session 3', cwd: params.cwd, tags: params.tags || [], tickets: [], prs: [] };
        runtime.repos[0].sessions.push(created);
        return { index: 3, id: created.id, slug: created.slug, name: created.name, cwd: created.cwd, tags: created.tags };
      }
      if (action === 'tag') {
        const s = runtime.repos[0].sessions.find((x) => x.id === params.sessionId);
        s.tags = [...new Set([...s.tags, ...params.tags])];
        return { index: 1, id: s.id, slug: s.slug, name: s.name, tags: s.tags };
      }
      if (action === 'rename') {
        const s = runtime.repos[0].sessions.find((x) => x.id === params.sessionId);
        s.name = params.name;
        return { index: 1, id: s.id, slug: s.slug, name: s.name };
      }
      return { ok: true };
    },
    log: { error() {}, warn() {}, info() {} },
  });

  const envFor = (slug) => ({
    ...process.env,
    VIBEDECK_CTL_SOCKET: server.socketPath,
    VIBEDECK_CTL_TOKEN: server.token,
    VIBEDECK_SESSION_SLUG: slug,
  });

  return {
    root,
    scopeADir,
    inboxDir,
    runtime,
    ptyWrites,
    rendererCalls,
    server,
    envFor,
    cleanup: () => {
      server.stop();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('control server and vibedeck-ctl should enforce scope isolation and report full scope status', async () => {
  const h = makeHarness();
  await h.server.start();
  try {
    const res = await runCtl(['status', '--json'], h.envFor('tg_king_a'));
    assert.equal(res.code, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.scope.name, 'acme-api');
    assert.equal(data.workers.length, 3, 'only workers in scope A, excluding self and scope B');
    assert.equal(data.workers[0].name, 'Retry bug');
    assert.equal(data.workers[0].state, 'working');
    assert.equal(data.workers[0].work.prs[0].checks, 'FAILURE');
    assert.equal(data.workers[1].name, 'Claude refactor');
    assert.equal(data.workers[1].state, 'idle');
    assert.equal(data.workers[2].name, 'Invoice PDF fix');
    assert.equal(data.workers[2].state, 'stopped');
    assert.equal(data.workers[2].agent.kind, 'pi', 'stopped tab retains saved lastAgent');
    assert.equal(data.workers[2].agent.live, false);

    // Scope B tab cannot be targeted from Scope A.
    const cross = await runCtl(['read', 'tg_other', '--json'], h.envFor('tg_king_a'));
    assert.equal(cross.code, 1);
    assert.match(cross.stdout, /no worker tab matching/i);

    // Bad token is rejected.
    const badAuth = await runCtl(['status', '--json'], { ...h.envFor('tg_king_a'), VIBEDECK_CTL_TOKEN: 'wrong' });
    assert.equal(badAuth.code, 1);
    assert.match(badAuth.stdout, /invalid VibeDeck control token/i);
  } finally {
    h.cleanup();
  }
});

test('control server should allow read-only from worker tabs but restrict mutations to the Orchestrator', async () => {
  const h = makeHarness();
  await h.server.start();
  try {
    const readOk = await runCtl(['status'], h.envFor('tg_w1'));
    assert.equal(readOk.code, 0);

    const mutateBlocked = await runCtl(['send', 'Claude refactor', 'hello'], h.envFor('tg_w1'));
    assert.equal(mutateBlocked.code, 1);
    assert.match(mutateBlocked.stderr, /only this scope’s Orchestrator tab/i);
  } finally {
    h.cleanup();
  }
});

test('vibedeck-ctl read should return transcript turns for pi and terminal tail for shell/claude', async () => {
  const h = makeHarness();
  await h.server.start();
  try {
    const piRead = await runCtl(['read', '1', '--json'], h.envFor('tg_king_a'));
    assert.equal(piRead.code, 0, piRead.stderr);
    const piData = JSON.parse(piRead.stdout);
    assert.equal(piData.turns.length, 2);
    assert.match(piData.turns[1].text, /missing await/);

    const clRead = await runCtl(['read', 'Claude refactor', '--json'], h.envFor('tg_king_a'));
    assert.equal(clRead.code, 0, clRead.stderr);
    const clData = JSON.parse(clRead.stdout);
    assert.deepEqual(clData.terminalTail, ['Ready for next task.', '$ ']);

    // Stopped tab is still readable via its saved lastAgent transcript + --grep!
    const stoppedRead = await runCtl(['read', 'Invoice PDF', '--grep', 'fallback fonts', '--json'], h.envFor('tg_king_a'));
    assert.equal(stoppedRead.code, 0, stoppedRead.stderr);
    const stoppedData = JSON.parse(stoppedRead.stdout);
    assert.equal(stoppedData.totalMatches, 1);
    assert.match(stoppedData.turns.find((t) => t.matched).text, /fallback fonts/);
  } finally {
    h.cleanup();
  }
});

test('vibedeck-ctl brief and search should give zero-LLM awareness across live and stopped tabs', async () => {
  const h = makeHarness();
  await h.server.start();
  try {
    const brief = await runCtl(['brief', '--json'], h.envFor('tg_king_a'));
    assert.equal(brief.code, 0, brief.stderr);
    const briefData = JSON.parse(brief.stdout);
    assert.equal(briefData.workers.length, 3);
    assert.match(briefData.workers[0].card.goal, /Investigate flaky retry/);
    assert.match(briefData.workers[0].card.lastAssistant, /missing await/);
    assert.match(briefData.workers[2].card.goal, /invoice PDF font/i);
    assert.match(briefData.workers[2].card.lastAssistant, /fallback fonts/i);

    const searchUrl = await runCtl(['search', '998877', '--json'], h.envFor('tg_king_a'));
    assert.equal(searchUrl.code, 0, searchUrl.stderr);
    const urlRes = JSON.parse(searchUrl.stdout);
    assert.equal(urlRes.totalMatches, 1);
    assert.equal(urlRes.results[0].tab.slug, 'tg_w1');

    const searchStopped = await runCtl(['search', 'fallback fonts', '--json'], h.envFor('tg_king_a'));
    assert.equal(searchStopped.code, 0, searchStopped.stderr);
    const stopRes = JSON.parse(searchStopped.stdout);
    assert.equal(stopRes.totalMatches, 1);
    assert.equal(stopRes.results[0].tab.slug, 'tg_stopped');
  } finally {
    h.cleanup();
  }
});

test('vibedeck-ctl send should use native pi inbox when available and idle-safe bracketed paste for Claude', async () => {
  const h = makeHarness();
  await h.server.start();
  try {
    // 1. Native pi inbox watcher simulation for pid 2001 (even while working!).
    const piInbox = path.join(h.inboxDir, 'pi-2001');
    fs.mkdirSync(piInbox, { recursive: true });
    let receivedMsg = null;
    const watcher = fs.watch(piInbox, (_evt, name) => {
      if (!name || !name.startsWith('msg-') || !name.endsWith('.json')) return;
      const file = path.join(piInbox, name);
      if (!fs.existsSync(file)) return;
      receivedMsg = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.unlinkSync(file);
      fs.writeFileSync(path.join(piInbox, `ack-${receivedMsg.id}.json`), JSON.stringify({ ok: true, delivered: receivedMsg.deliverAs }));
    });
    try {
      const piSend = await runCtl(['send', '1', 'Also add a regression test', '--follow-up', '--json'], h.envFor('tg_king_a'));
      assert.equal(piSend.code, 0, piSend.stderr);
      const out = JSON.parse(piSend.stdout);
      assert.equal(out.via, 'pi-inbox');
      assert.equal(out.delivered, 'followUp');
      assert.equal(receivedMsg.text, 'Also add a regression test');
    } finally {
      watcher.close();
    }

    // 2. Claude tab is idle -> bracketed paste + CR.
    const clSend = await runCtl(['send', '2', '--stdin', '--json'], h.envFor('tg_king_a'), 'Rebase onto main\nand run tests');
    assert.equal(clSend.code, 0, clSend.stderr);
    assert.equal(h.ptyWrites.tg_w2.length, 2);
    assert.equal(h.ptyWrites.tg_w2[0], '\x1b[200~Rebase onto main\nand run tests\x1b[201~');
    assert.equal(h.ptyWrites.tg_w2[1], '\r');

    // 3. Claude tab is working -> refused without --force.
    h.runtime.activityBySessionId['sa-2'].agentState = 'working';
    const busy = await runCtl(['send', '2', 'Interrupt'], h.envFor('tg_king_a'));
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, /currently working/i);

    // 4. User viewing target tab -> refused without --force.
    h.runtime.activityBySessionId['sa-2'].agentState = 'idle';
    h.runtime.activeSessionByRepo['repo-a'] = 'sa-2';
    const viewing = await runCtl(['send', '2', 'Hey'], h.envFor('tg_king_a'));
    assert.equal(viewing.code, 1);
    assert.match(viewing.stderr, /currently focused/i);
  } finally {
    h.cleanup();
  }
});

test('vibedeck-ctl spawn, tag, rename and wait should coordinate with renderer and state transitions', async () => {
  const h = makeHarness();
  await h.server.start();
  try {
    const spawned = await runCtl(
      ['spawn', '--name', 'Fix pagination', '--agent', 'pi', '--tag', 'in progress', '--prompt', 'Audit cursor pagination', '--json'],
      h.envFor('tg_king_a')
    );
    assert.equal(spawned.code, 0, spawned.stderr);
    const spawnData = JSON.parse(spawned.stdout);
    assert.equal(spawnData.tab.name, 'Fix pagination');
    assert.equal(spawnData.command, "pi 'Audit cursor pagination'");

    const tagged = await runCtl(['tag', '1', 'needs QA', '--json'], h.envFor('tg_king_a'));
    assert.equal(tagged.code, 0, tagged.stderr);
    assert.equal(JSON.parse(tagged.stdout).tab.tags.includes('needs QA'), true);

    const renamed = await runCtl(['rename', '1', 'Retry loop fix', '--json'], h.envFor('tg_king_a'));
    assert.equal(renamed.code, 0, renamed.stderr);
    assert.equal(JSON.parse(renamed.stdout).tab.name, 'Retry loop fix');

    // Event-driven wait: prime baseline, start wait, then flip worker 1 working -> idle.
    h.server.notifyRuntimeChange('sync');
    const waitPromise = runCtl(['wait', '1', '--timeout', '5', '--json'], h.envFor('tg_king_a'));
    setTimeout(() => {
      h.runtime.activityBySessionId['sa-1'].agentState = 'idle';
      h.server.notifyRuntimeChange('sync');
    }, 120);
    const waited = await waitPromise;
    assert.equal(waited.code, 0, waited.stderr);
    const waitData = JSON.parse(waited.stdout);
    assert.equal(waitData.timedOut, false);
    assert.equal(waitData.event, 'idle');
    assert.equal(waitData.tab.slug, 'tg_w1');
  } finally {
    h.cleanup();
  }
});
