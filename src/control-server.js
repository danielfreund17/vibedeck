'use strict';

// Local Unix-domain control server for VibeDeck's per-scope Orchestrator.
// Speaks newline-delimited JSON authenticated by a per-launch random token
// (`VIBEDECK_CTL_TOKEN`), scoped strictly to the caller's horizontal scope.
//
// Request:  { token, callerSlug, action, params }
// Response: { ok: true, data } | { ok: false, error, code?, details? }

const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const agents = require('./agents');
const orch = require('./orchestrator');
const transcript = require('./transcript');

const MUTATING_ACTIONS = new Set(['send', 'spawn', 'tag', 'untag', 'rename', 'focus', 'close']);
const MAX_LINE_BYTES = 1024 * 1024;
const PI_INBOX_ACK_MS = 450;
const PASTE_ENTER_DELAY_MS = 60;
const DEFAULT_WAIT_TIMEOUT_S = 120;
const MAX_WAIT_TIMEOUT_S = 600;

function timingSafeEquals(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function summarizeWork(session, workSnap) {
  const ticketMap = workSnap?.tickets || {};
  const prMap = workSnap?.statuses || {};
  const tickets = (session.tickets || []).map((key) => {
    const info = ticketMap[key] || {};
    return {
      key,
      label: info.label || key,
      title: info.title || null,
      state: info.state || null,
      url: info.url || null,
      done: Boolean(info.done),
      prs: Array.isArray(info.prs) ? info.prs : [],
    };
  });

  const prUrls = new Set(session.prs || []);
  for (const t of tickets) for (const u of t.prs) prUrls.add(u);
  const prs = [...prUrls].map((url) => {
    const st = prMap[url] || {};
    return {
      url,
      repo: st.repo || null,
      number: st.number || null,
      title: st.title || null,
      state: st.state || null,
      isDraft: Boolean(st.isDraft),
      checks: st.checks || null,
      reviewDecision: st.reviewDecision || null,
      error: st.error || null,
    };
  });

  return { tickets, prs };
}

function deriveTabState({ live, agent, runtimeState }) {
  if (!live) return 'stopped';
  if (runtimeState === 'waiting' || runtimeState === 'working' || runtimeState === 'idle') return runtimeState;
  if (agent) return 'idle';
  return 'shell';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createControlServer({
  socketPath,
  token = crypto.randomBytes(24).toString('hex'),
  configDir,
  registryDir,
  inboxDir,
  getRuntimeState, // () => { repos: [...], activeRepoId, activeSessionByRepo, windowFocused, activityBySessionId: { ... } }
  liveShells, // () => [{ slug, pid, ptyId }]
  getPtyBySlug, // (slug) => { proc, ptyId, ring } | null
  getWorkSnapshot, // () => workTracker.snapshot()
  tabIndex = null, // createTabIndex({ indexDir, snapshotsDir })
  requestRenderer, // async (action, params) => result
  discoverAgentsFn = agents.discoverAgents,
  log = console,
}) {
  const events = new EventEmitter();
  events.setMaxListeners(100);
  let server = null;
  let lastStates = new Map(); // slug -> { state, attentionAt }

  function loadCfg() {
    return orch.loadOrchestratorConfig(configDir).config;
  }

  function buildScopeView(callerSlug) {
    const runtime = getRuntimeState() || { repos: [] };
    const repos = Array.isArray(runtime.repos) ? runtime.repos : [];

    let scope = null;
    let caller = null;
    for (const repo of repos) {
      const hit = (repo.sessions || []).find((s) => s.slug === callerSlug);
      if (hit) {
        scope = repo;
        caller = hit;
        break;
      }
    }
    if (!scope || !caller) return null;

    const shells = liveShells();
    const liveBySlug = new Map(shells.map((s) => [s.slug, s]));
    const { agents: discovered } = discoverAgentsFn(shells, registryDir);
    const workSnap = getWorkSnapshot ? getWorkSnapshot() : null;
    const activityMap = runtime.activityBySessionId || {};
    const activeSid = runtime.activeSessionByRepo?.[scope.id] || null;
    const scopeFocused = runtime.activeRepoId === scope.id && Boolean(runtime.windowFocused);

    const workers = [];
    let workerIndex = 0;
    for (const session of scope.sessions || []) {
      if (session.role === 'orchestrator' || session.slug === caller.slug) continue;
      workerIndex++;
      const shellInfo = liveBySlug.get(session.slug) || null;
      const liveAgent = discovered[session.slug] || null;
      const savedAgent = session.lastAgent || tabIndex?.fallbackAgentForSlug(session.slug) || null;
      const effectiveAgent = liveAgent || savedAgent;
      const act = activityMap[session.id] || {};
      const state = deriveTabState({ live: Boolean(shellInfo), agent: liveAgent, runtimeState: act.agentState || null });
      workers.push({
        index: workerIndex,
        id: session.id,
        slug: session.slug,
        name: session.name,
        cwd: effectiveAgent?.cwd || session.cwd || scope.cwd,
        tags: Array.isArray(session.tags) ? session.tags : [],
        live: Boolean(shellInfo),
        agentLive: Boolean(liveAgent),
        active: session.id === activeSid,
        viewing: scopeFocused && session.id === activeSid,
        busy: Boolean(act.busy),
        state,
        attention: act.attention || null,
        lastOutputAt: act.lastOutput || null,
        agent: effectiveAgent
          ? {
              kind: effectiveAgent.kind,
              pid: liveAgent ? liveAgent.pid : null,
              sessionId: effectiveAgent.sessionId,
              cwd: effectiveAgent.cwd,
              sessionFile: effectiveAgent.sessionFile || null,
              live: Boolean(liveAgent),
            }
          : null,
        work: summarizeWork(session, workSnap),
      });
    }

    return {
      scope: { id: scope.id, name: scope.name, cwd: scope.cwd },
      caller: { id: caller.id, slug: caller.slug, name: caller.name, role: caller.role || 'worker' },
      workers,
    };
  }

  // Called by main.js whenever renderer pushes a runtime state update or a PTY exits.
  function notifyRuntimeChange(reason = 'update', slug = null) {
    const runtime = getRuntimeState() || { repos: [] };
    const activityMap = runtime.activityBySessionId || {};
    const shells = liveShells();
    const liveSlugs = new Set(shells.map((s) => s.slug));
    const changes = [];

    for (const repo of runtime.repos || []) {
      for (const s of repo.sessions || []) {
        const act = activityMap[s.id] || {};
        const prev = lastStates.get(s.slug) || { state: null, attentionAt: null, live: false };
        const live = liveSlugs.has(s.slug);
        const curState = act.agentState || (live ? 'shell' : 'stopped');
        const attentionAt = act.attention?.at || null;
        if (reason === 'exit' && slug === s.slug) {
          changes.push({ repoId: repo.id, slug: s.slug, event: 'exit', prevState: prev.state, state: 'stopped' });
        } else if (curState !== prev.state) {
          if (prev.state === 'working' && curState === 'idle') {
            changes.push({ repoId: repo.id, slug: s.slug, event: 'idle', prevState: prev.state, state: curState });
          } else if (curState === 'waiting') {
            changes.push({ repoId: repo.id, slug: s.slug, event: 'waiting', prevState: prev.state, state: curState });
          } else if (prev.live && !live) {
            changes.push({ repoId: repo.id, slug: s.slug, event: 'exit', prevState: prev.state, state: 'stopped' });
          }
        }
        if (attentionAt && attentionAt !== prev.attentionAt) {
          changes.push({
            repoId: repo.id,
            slug: s.slug,
            event: act.attention?.kind === 'work' ? 'work' : 'attention',
            detail: act.attention?.detail || '',
            state: curState,
          });
        }
        lastStates.set(s.slug, { state: curState, attentionAt, live });
      }
    }

    for (const ch of changes) events.emit('change', ch);
  }

  // Try native pi inbox delivery (`pi.sendUserMessage`), returning null if the
  // pi process doesn't have the inbox watcher active.
  async function tryPiInboxSend(agentPid, { text, deliverAs, force, from }) {
    if (!inboxDir || !agentPid) return null;
    const dir = path.join(inboxDir, `pi-${agentPid}`);
    if (!fs.existsSync(dir)) return null;

    const id = crypto.randomUUID();
    const msgFile = path.join(dir, `msg-${Date.now()}-${id}.json`);
    const ackFile = path.join(dir, `ack-${id}.json`);
    const payload = { id, text, deliverAs, force: Boolean(force), from, sentAt: new Date().toISOString() };
    try {
      fs.writeFileSync(`${msgFile}.tmp`, JSON.stringify(payload), 'utf8');
      fs.renameSync(`${msgFile}.tmp`, msgFile);
    } catch {
      return null;
    }

    const deadline = Date.now() + PI_INBOX_ACK_MS;
    while (Date.now() < deadline) {
      if (fs.existsSync(ackFile)) {
        try {
          const ack = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
          fs.unlinkSync(ackFile);
          return ack;
        } catch {
          return null;
        }
      }
      await sleep(30);
    }

    // Extension didn't pick it up in time — remove the unread message file.
    try {
      fs.unlinkSync(msgFile);
    } catch {
      /* already consumed */
    }
    return null;
  }

  async function writeToPty(ptyEntry, message, { isAgent }) {
    if (isAgent) {
      // Bracketed paste + brief settle before CR so Ink/TUI apps (Claude Code,
      // pi) reliably commit multiline pastes before submitting.
      ptyEntry.proc.write(`\x1b[200~${message}\x1b[201~`);
      await sleep(PASTE_ENTER_DELAY_MS);
      ptyEntry.proc.write('\r');
    } else {
      ptyEntry.proc.write(`${message}\r`);
    }
  }

  async function handleAction(callerSlug, action, params = {}) {
    if (action === 'prompt') {
      const cfg = loadCfg();
      return { ok: true, data: { prompt: orch.buildOrchestratorPrompt({ localConfig: cfg }) } };
    }

    const view = buildScopeView(callerSlug);
    if (!view) {
      return { ok: false, code: 'UNKNOWN_CALLER', error: `session "${callerSlug}" not found in VibeDeck state` };
    }

    const cfg = loadCfg();
    if (MUTATING_ACTIONS.has(action) && view.caller.role !== 'orchestrator' && !cfg.allowWorkerControl) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: 'only this scope’s Orchestrator tab can control other tabs (open it with ⌘0)',
      };
    }

    if (action === 'status') {
      return { ok: true, data: view };
    }

    if (action === 'brief') {
      const workers = view.workers.map((w) => {
        const idxRes = tabIndex && w.agent?.sessionFile ? tabIndex.getIndex(w.agent.sessionFile) : null;
        const card = idxRes?.record?.card
          ? {
              goal: idxRes.record.card.goal,
              recentUserPrompts: idxRes.record.card.recentUserPrompts,
              lastAssistant: idxRes.record.card.lastAssistant,
              turnCount: idxRes.record.card.turnCount,
              lastMessageAt: idxRes.record.card.lastMessageAt,
              editedFiles: idxRes.record.card.editedFiles.slice(-6),
              urlCount: idxRes.record.card.urls.length,
            }
          : null;
        return { ...w, card };
      });
      return { ok: true, data: { scope: view.scope, caller: view.caller, workers } };
    }

    if (action === 'search') {
      if (!tabIndex) return { ok: false, code: 'UNAVAILABLE', error: 'tab index is not enabled' };
      const query = String(params.query || '').trim();
      if (!query) return { ok: false, code: 'INVALID_INPUT', error: 'search query cannot be empty' };
      const candidates = [...view.workers];
      if (params.archived) {
        const openSlugs = new Set([view.caller.slug, ...view.workers.map((w) => w.slug)]);
        candidates.push(...tabIndex.archivedTabsForScope(view.scope, openSlugs));
      }
      const entries = candidates.map((tab) => {
        const res = tab.agent?.sessionFile ? tabIndex.getIndex(tab.agent.sessionFile) : null;
        return { tab, record: res?.record || null };
      });
      const found = tabIndex.searchTabs(entries, {
        query,
        regex: Boolean(params.regex),
        limit: params.limit,
      });
      if (found.error) return { ok: false, code: 'INVALID_INPUT', error: found.error };
      return {
        ok: true,
        data: {
          scope: view.scope,
          query,
          regex: Boolean(params.regex),
          searchedTabs: entries.length,
          totalMatches: found.totalMatches,
          results: found.results,
        },
      };
    }

    if (action === 'read') {
      const resolved = orch.resolveTargetTab(view.workers, params.target);
      if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
      const tab = resolved.tab;
      const mode = params.mode || 'auto';
      const turnsLimit = Math.max(1, Math.min(50, Number(params.turns) || 8));
      const terminalLines = Math.max(5, Math.min(200, Number(params.terminalLines) || 40));

      let turns = [];
      let transcriptError = null;
      let totalMatches = null;
      if (params.grep && tab.agent?.sessionFile && tabIndex) {
        const res = tabIndex.grepTab(tab.agent.sessionFile, {
          pattern: params.grep,
          regex: Boolean(params.regex),
          context: params.context ?? 1,
          limit: turnsLimit,
        });
        if (res.error) return { ok: false, code: 'INVALID_INPUT', error: res.error };
        turns = res.turns;
        totalMatches = res.totalMatches;
      } else if (params.around != null && tab.agent?.sessionFile && tabIndex) {
        const res = tabIndex.readAround(tab.agent.sessionFile, {
          around: params.around,
          radius: params.context ?? 4,
        });
        turns = res.turns;
        transcriptError = res.error || null;
      } else if (mode !== 'terminal' && tab.agent?.sessionFile) {
        const res = transcript.readTranscriptTail(tab.agent.sessionFile, {
          maxTurns: turnsLimit,
          includeTools: Boolean(params.includeTools),
        });
        turns = res.turns;
        transcriptError = res.error;
      }

      const ptyEntry = getPtyBySlug ? getPtyBySlug(tab.slug) : null;
      const includeTerminal =
        !params.grep &&
        params.around == null &&
        (mode === 'terminal' || !turns.length || tab.state === 'waiting' || Boolean(params.includeTerminal));
      const terminalTail = includeTerminal && ptyEntry?.ring ? ptyEntry.ring.tailLines(terminalLines) : [];

      return {
        ok: true,
        data: {
          tab,
          turns,
          totalMatches,
          transcriptError,
          terminalTail,
        },
      };
    }

    if (action === 'send') {
      const resolved = orch.resolveTargetTab(view.workers, params.target);
      if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
      const message = String(params.message ?? '');
      if (!message.trim()) return { ok: false, code: 'INVALID_INPUT', error: 'message cannot be empty' };

      let tab = resolved.tab;
      const force = Boolean(params.force);
      const mode = params.mode || 'auto';

      if (tab.viewing && !force) {
        return {
          ok: false,
          code: 'USER_VIEWING',
          error: `user is currently focused on tab #${tab.index} (“${tab.name}”); pass --force to send anyway`,
        };
      }

      if (!tab.live) {
        if (!params.startIfStopped) {
          return {
            ok: false,
            code: 'TAB_STOPPED',
            error: `tab #${tab.index} (“${tab.name}”) has no running shell; pass --start to start it`,
          };
        }
        await requestRenderer('start-tab', { scopeId: view.scope.id, sessionId: tab.id });
        await sleep(900);
        const refreshed = buildScopeView(callerSlug);
        tab = refreshed?.workers.find((w) => w.id === tab.id) || tab;
      }

      const ptyEntry = getPtyBySlug ? getPtyBySlug(tab.slug) : null;
      if (!ptyEntry) {
        return { ok: false, code: 'TAB_STOPPED', error: `tab #${tab.index} (“${tab.name}”) shell is not live` };
      }

      // 1. Prefer native pi inbox when target is a live pi agent (works even while working!).
      if (tab.agent?.live && tab.agent.kind === 'pi' && mode !== 'pty') {
        const deliverAs = mode === 'steer' ? 'steer' : 'followUp';
        const ack = await tryPiInboxSend(tab.agent.pid, {
          text: message,
          deliverAs,
          force,
          from: callerSlug,
        });
        if (ack) {
          if (!ack.ok) {
            return {
              ok: false,
              code: 'TARGET_WAITING',
              error: ack.error || `tab #${tab.index} (“${tab.name}”) is waiting for user input; pass --force to override`,
            };
          }
          return {
            ok: true,
            data: { tab: { index: tab.index, slug: tab.slug, name: tab.name }, via: 'pi-inbox', delivered: ack.delivered },
          };
        }
      }

      // 2. PTY delivery (Claude Code, shell, or older pi without inbox watcher).
      if (tab.state === 'waiting' && !force) {
        return {
          ok: false,
          code: 'TARGET_WAITING',
          error: `tab #${tab.index} (“${tab.name}”) is waiting for user input (question/confirmation); read it first or pass --force`,
        };
      }
      if (tab.state === 'working' && !force) {
        return {
          ok: false,
          code: 'TARGET_BUSY',
          error: `tab #${tab.index} (“${tab.name}”) is currently working; wait until idle (or use a pi tab with the VibeDeck extension for follow-up/steer) or pass --force`,
        };
      }

      await writeToPty(ptyEntry, message, { isAgent: Boolean(tab.agent?.live) });
      return {
        ok: true,
        data: { tab: { index: tab.index, slug: tab.slug, name: tab.name }, via: 'pty', delivered: 'pty' },
      };
    }

    if (action === 'spawn') {
      const agent = params.agent || cfg.workerAgent || 'pi';
      if (!orch.WORKER_AGENTS.has(agent)) {
        return { ok: false, code: 'INVALID_INPUT', error: `unknown agent "${agent}" (expected pi, claude, or shell)` };
      }
      const cwd = params.cwd ? path.resolve(view.scope.cwd, String(params.cwd)) : view.scope.cwd;
      try {
        if (!fs.statSync(cwd).isDirectory()) {
          return { ok: false, code: 'INVALID_INPUT', error: `cwd is not a directory: ${cwd}` };
        }
      } catch {
        return { ok: false, code: 'INVALID_INPUT', error: `cwd does not exist: ${cwd}` };
      }
      const flags = [...(cfg.workerFlags || []), ...(Array.isArray(params.flags) ? params.flags : [])];
      const initialCommand = orch.buildWorkerCommand({ agent, prompt: params.prompt || '', flags });
      const created = await requestRenderer('spawn', {
        scopeId: view.scope.id,
        name: typeof params.name === 'string' && params.name.trim() ? params.name.trim() : null,
        cwd,
        tags: Array.isArray(params.tags) ? params.tags.map(String) : [],
        initialCommand,
      });
      return { ok: true, data: { tab: created, agent, cwd, command: initialCommand } };
    }

    if (action === 'tag' || action === 'untag') {
      const resolved = orch.resolveTargetTab(view.workers, params.target);
      if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
      const tags = (Array.isArray(params.tags) ? params.tags : []).map((t) => String(t).trim()).filter(Boolean);
      if (!tags.length) return { ok: false, code: 'INVALID_INPUT', error: 'at least one tag is required' };
      const updated = await requestRenderer(action, {
        scopeId: view.scope.id,
        sessionId: resolved.tab.id,
        tags,
      });
      return { ok: true, data: { tab: updated } };
    }

    if (action === 'rename') {
      const resolved = orch.resolveTargetTab(view.workers, params.target);
      if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
      const name = String(params.name || '').trim();
      if (!name) return { ok: false, code: 'INVALID_INPUT', error: 'new name cannot be empty' };
      const updated = await requestRenderer('rename', {
        scopeId: view.scope.id,
        sessionId: resolved.tab.id,
        name,
      });
      return { ok: true, data: { tab: updated } };
    }

    if (action === 'focus') {
      const resolved = orch.resolveTargetTab(view.workers, params.target);
      if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
      await requestRenderer('focus', { scopeId: view.scope.id, sessionId: resolved.tab.id });
      return { ok: true, data: { tab: { index: resolved.tab.index, slug: resolved.tab.slug, name: resolved.tab.name } } };
    }

    if (action === 'close') {
      const resolved = orch.resolveTargetTab(view.workers, params.target);
      if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
      if (resolved.tab.state === 'working' && !params.force) {
        return {
          ok: false,
          code: 'TARGET_BUSY',
          error: `tab #${resolved.tab.index} (“${resolved.tab.name}”) is currently working; pass --force to close anyway`,
        };
      }
      await requestRenderer('close', { scopeId: view.scope.id, sessionId: resolved.tab.id });
      return { ok: true, data: { closed: { index: resolved.tab.index, slug: resolved.tab.slug, name: resolved.tab.name } } };
    }

    if (action === 'wait') {
      const targetQueries = Array.isArray(params.targets) ? params.targets.filter(Boolean) : [];
      let targetSlugs;
      if (targetQueries.length) {
        targetSlugs = new Set();
        for (const q of targetQueries) {
          const resolved = orch.resolveTargetTab(view.workers, q);
          if (resolved.error) return { ok: false, code: 'TARGET_ERROR', error: resolved.error, details: resolved.matches };
          targetSlugs.add(resolved.tab.slug);
        }
      } else {
        targetSlugs = new Set(view.workers.map((w) => w.slug));
      }

      const waitAll = Boolean(params.all);
      const timeoutSec = Math.max(1, Math.min(MAX_WAIT_TIMEOUT_S, Number(params.timeoutSeconds) || DEFAULT_WAIT_TIMEOUT_S));

      // If waiting for all targets and none are currently working, return immediately.
      const watched = view.workers.filter((w) => targetSlugs.has(w.slug));
      if (!watched.length) {
        return { ok: true, data: { timedOut: false, event: 'empty', tabs: [] } };
      }
      if (waitAll && !watched.some((w) => w.state === 'working')) {
        return { ok: true, data: { timedOut: false, event: 'all-idle', tabs: watched } };
      }

      return await new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          events.off('change', onChange);
          resolve({ ok: true, data: result });
        };

        const onChange = (ch) => {
          if (ch.repoId !== view.scope.id || !targetSlugs.has(ch.slug)) return;
          const latest = buildScopeView(callerSlug);
          const tabs = (latest?.workers || []).filter((w) => targetSlugs.has(w.slug));
          const hit = tabs.find((w) => w.slug === ch.slug) || null;
          if (waitAll) {
            if (!tabs.some((w) => w.state === 'working')) {
              finish({ timedOut: false, event: 'all-idle', tab: hit, tabs });
            }
            return;
          }
          finish({ timedOut: false, event: ch.event, detail: ch.detail || null, tab: hit, tabs });
        };

        events.on('change', onChange);
        const timer = setTimeout(() => {
          const latest = buildScopeView(callerSlug);
          const tabs = (latest?.workers || []).filter((w) => targetSlugs.has(w.slug));
          finish({ timedOut: true, event: 'timeout', tabs });
        }, timeoutSec * 1000);
      });
    }

    return { ok: false, code: 'UNKNOWN_ACTION', error: `unknown action "${action}"` };
  }

  function handleLine(socket, line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      socket.end(JSON.stringify({ ok: false, code: 'BAD_JSON', error: 'invalid JSON request' }) + '\n');
      return;
    }
    if (!req || typeof req !== 'object' || !timingSafeEquals(req.token, token)) {
      socket.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'invalid VibeDeck control token' }) + '\n');
      return;
    }
    const callerSlug = typeof req.callerSlug === 'string' ? req.callerSlug : '';
    const action = typeof req.action === 'string' ? req.action : '';
    Promise.resolve(handleAction(callerSlug, action, req.params || {}))
      .then((res) => {
        if (!socket.destroyed) socket.end(JSON.stringify(res) + '\n');
      })
      .catch((error) => {
        log.error(`[vibedeck] control ${action}:`, error);
        if (!socket.destroyed) {
          socket.end(JSON.stringify({ ok: false, code: 'INTERNAL', error: String(error?.message || error) }) + '\n');
        }
      });
  }

  function start() {
    if (server) return Promise.resolve();
    return new Promise((resolve, reject) => {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true });
      try {
        fs.unlinkSync(socketPath);
      } catch {
        /* no stale socket */
      }
      server = net.createServer((socket) => {
        let buf = '';
        let handled = false;
        socket.on('data', (chunk) => {
          if (handled) return;
          buf += chunk.toString('utf8');
          if (buf.length > MAX_LINE_BYTES) {
            handled = true;
            socket.end(JSON.stringify({ ok: false, code: 'TOO_LARGE', error: 'request too large' }) + '\n');
            return;
          }
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            handled = true;
            handleLine(socket, buf.slice(0, nl));
          }
        });
        socket.on('error', () => {
          /* client disconnected */
        });
      });
      server.on('error', reject);
      server.listen(socketPath, () => {
        try {
          fs.chmodSync(socketPath, 0o600);
        } catch {
          /* best effort */
        }
        resolve();
      });
    });
  }

  function stop() {
    if (!server) return;
    const s = server;
    server = null;
    try {
      s.close();
    } catch {
      /* noop */
    }
    try {
      fs.unlinkSync(socketPath);
    } catch {
      /* noop */
    }
    events.removeAllListeners();
  }

  return {
    socketPath,
    token,
    start,
    stop,
    notifyRuntimeChange,
    handleAction, // exposed for direct unit/integration testing
  };
}

module.exports = { createControlServer, deriveTabState };
