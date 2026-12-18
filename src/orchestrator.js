'use strict';

// Scope Orchestrator ("King session") helpers:
//   - optional local config (`orchestrator` section of <configDir>/config.json)
//   - generic orchestrator prompt generation (+ optional local prompt addendum)
//   - target tab resolution within a horizontal scope
//   - safe launch commands for workers and orchestrators
//   - Unix socket path sizing (macOS sun_path is 104 bytes)
//
// Everything here is completely tool/company-agnostic; team- or stack-specific
// workflow rules belong in the gitignored `local/` config folder.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const snap = require('./snapshot');

const CONFIG_FILE = 'config.json';
const WORKER_AGENTS = new Set(['pi', 'claude', 'shell']);
const SAFE_FLAG_RE = /^[A-Za-z0-9._:/@=+-]{1,128}$/;

function expandHome(p) {
  return typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

function defaultOrchestratorConfig() {
  return {
    command: null, // optional shell command run when opening a new Orchestrator tab
    workerAgent: 'pi', // default agent for `vibedeck-ctl spawn`
    workerFlags: [], // optional safe extra flags for spawned workers
    promptFile: null, // optional local markdown/text file appended to orchestrator prompt
    instructions: '', // optional inline extra instructions
    allowWorkerControl: false, // keep mutations restricted to the Orchestrator tab by default
  };
}

function normalizeOrchestratorConfig(raw, configDir = '') {
  const errors = [];
  const base = defaultOrchestratorConfig();
  const cfg = raw?.orchestrator;
  if (!cfg || typeof cfg !== 'object') return { config: base, errors };

  if (typeof cfg.command === 'string' && cfg.command.trim()) {
    base.command = cfg.command.trim();
  }
  if (typeof cfg.workerAgent === 'string' && WORKER_AGENTS.has(cfg.workerAgent.trim())) {
    base.workerAgent = cfg.workerAgent.trim();
  } else if (cfg.workerAgent != null) {
    errors.push(`orchestrator.workerAgent: expected one of ${[...WORKER_AGENTS].join(', ')}`);
  }
  if (Array.isArray(cfg.workerFlags)) {
    for (const flag of cfg.workerFlags) {
      if (typeof flag === 'string' && SAFE_FLAG_RE.test(flag)) base.workerFlags.push(flag);
      else errors.push(`orchestrator.workerFlags: dropped unsafe flag "${String(flag)}"`);
    }
  }
  if (typeof cfg.promptFile === 'string' && cfg.promptFile.trim()) {
    base.promptFile = path.resolve(configDir, expandHome(cfg.promptFile.trim()));
  }
  if (typeof cfg.instructions === 'string' && cfg.instructions.trim()) {
    base.instructions = cfg.instructions.trim();
  }
  if (cfg.allowWorkerControl === true) {
    base.allowWorkerControl = true;
  }
  return { config: base, errors };
}

function loadOrchestratorConfig(configDir) {
  const file = configDir ? path.join(configDir, CONFIG_FILE) : null;
  if (!file || !fs.existsSync(file)) return { file, config: defaultOrchestratorConfig(), errors: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { file, config: defaultOrchestratorConfig(), errors: [`${file}: ${error.message}`] };
  }
  return { file, ...normalizeOrchestratorConfig(raw, configDir) };
}

function readLocalPromptAddendum(config) {
  const parts = [];
  if (config?.promptFile) {
    try {
      const content = fs.readFileSync(config.promptFile, 'utf8').trim();
      if (content) parts.push(content);
    } catch {
      /* missing/unreadable local prompt file is non-fatal */
    }
  }
  if (config?.instructions) parts.push(config.instructions.trim());
  return parts.join('\n\n');
}

function buildOrchestratorPrompt({ localConfig } = {}) {
  const base = [
    '# VibeDeck Scope Orchestrator',
    '',
    'You are the **Orchestrator** for the current VibeDeck horizontal scope (project).',
    'Your job is to give the user a clear view of all worker tabs in this scope and coordinate them on request using `vibedeck-ctl`.',
    '',
    '## Commands (`vibedeck-ctl`)',
    '- `vibedeck-ctl brief [--json]` — **start here for scope overview**: returns every worker tab (live and stopped) with its goal, latest outcome, tags, attention, ticket titles, PR titles/CI, and touched files.',
    '- `vibedeck-ctl search <query> [--regex] [--archived] [--limit N] [--json]` — **instant full-history search** across all tabs in this scope (names, tags, ticket/PR titles, URLs, and full conversation history). Pass `--regex "id1|id2|term"` for OR matching, and `--archived` to include closed tabs from recent snapshots.',
    '- `vibedeck-ctl status [--json]` — compact one-line status per worker tab (index, state, live/saved agent, tags, attention, tickets/PRs).',
    '- `vibedeck-ctl read <target> [--turns N] [--tools] [--grep PATTERN] [--regex] [--around TURN] [--terminal] [--lines N]` — inspect a tab (live or stopped). Use `--grep` to search inside a long session or `--around <turn>` to read context around a `search` hit.',
    '- `vibedeck-ctl send <target> <message> [--follow-up | --steer | --pty] [--force] [--start]` — send instructions to a worker tab (or pass `--stdin` for multiline text).',
    '- `vibedeck-ctl spawn [--name NAME] [--agent pi|claude|shell] [--cwd DIR] [--tag TAG ...] [--prompt TEXT | --stdin]` — open a new worker tab in this scope.',
    '- `vibedeck-ctl wait [target ...] [--timeout SECS] [--all]` — block until a targeted worker (or any worker) finishes, asks a question, or exits.',
    '- `vibedeck-ctl tag <target> <tag> [...]` / `vibedeck-ctl untag <target> <tag> [...]` — manage tags on a worker tab.',
    '- `vibedeck-ctl rename <target> <new-name>` — rename a worker tab.',
    '- `vibedeck-ctl focus <target>` — bring a worker tab to the foreground for the user.',
    '- `vibedeck-ctl close <target> [--force]` — close a worker tab.',
    '',
    'Targets can be referenced by 1-based index (`1`, `2`, …), exact slug/id, or a unique name substring.',
    '',
    '## Operating Guidelines',
    '- For "what is going on?" / scope summaries, run `vibedeck-ctl brief` first.',
    '- For "which session discussed X / this link / this ticket / this PR?", run `vibedeck-ctl search` immediately (use `--regex "term1|term2|id"` for multiple clues, and retry with `--archived` if no open tab matches).',
    '- **NEVER run `grep`, `rg`, or `find` over `~/.pi/agent/sessions/` or `~/.claude/projects/`** — those directories contain multi-GB raw logs with tool-output blobs and take minutes to scan. `vibedeck-ctl search` searches the stripped scope index in milliseconds.',
    '- Use `vibedeck-ctl read <target>` (or `--grep` / `--around`) before reporting detailed conclusions, blockers, or errors from a worker tab.',
    '- Prefer `--follow-up` (default) over `--steer` when sending to a busy `pi` tab, unless the user explicitly asks to interrupt it.',
    '- If a worker tab is in `waiting` state (asking a question or permission prompt), summarize what it is asking and let the user decide — do not blindly force input into confirmation dialogs.',
    '- Do not spawn, close, or trigger expensive/destructive work across tabs unless the user asked for it.',
    '- When reporting status across many tabs, lead with what needs attention (waiting, failing CI, finished with findings) and group the rest concisely.',
  ].join('\n');

  const addendum = readLocalPromptAddendum(localConfig);
  return addendum ? `${base}\n\n## Local Instructions\n\n${addendum}\n` : `${base}\n`;
}

function writeOrchestratorPromptFile(userDataDir, configDir) {
  const { config } = loadOrchestratorConfig(configDir);
  const content = buildOrchestratorPrompt({ localConfig: config });
  const file = path.join(userDataDir, 'orchestrator-prompt.md');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, content, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

// Resolve a target within a scope's worker tabs:
//   1. 1-based index ("1", "2", ...)
//   2. exact slug or id
//   3. exact case-insensitive name
//   4. unique case-insensitive substring of name
function resolveTargetTab(workers, query) {
  const raw = String(query ?? '').trim();
  if (!raw) return { error: 'missing target tab (pass index, slug, or name)' };

  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    const found = workers.find((w) => w.index === idx);
    if (found) return { tab: found };
    return { error: `no worker tab #${idx} in this scope (have ${workers.length})` };
  }

  const byId = workers.find((w) => w.slug === raw || w.id === raw);
  if (byId) return { tab: byId };

  const lower = raw.toLowerCase();
  const exact = workers.filter((w) => String(w.name || '').toLowerCase() === lower);
  if (exact.length === 1) return { tab: exact[0] };
  if (exact.length > 1) {
    return {
      error: `ambiguous tab name "${raw}" — specify index or slug`,
      matches: exact.map((w) => ({ index: w.index, slug: w.slug, name: w.name })),
    };
  }

  const sub = workers.filter((w) => String(w.name || '').toLowerCase().includes(lower));
  if (sub.length === 1) return { tab: sub[0] };
  if (sub.length > 1) {
    return {
      error: `multiple tabs match "${raw}" — specify index or slug`,
      matches: sub.map((w) => ({ index: w.index, slug: w.slug, name: w.name })),
    };
  }

  return { error: `no worker tab matching "${raw}" in this scope` };
}

function sanitizeFlags(flags) {
  return (Array.isArray(flags) ? flags : []).map(String).filter((f) => SAFE_FLAG_RE.test(f));
}

// Build a safe shell command to start a worker agent in a newly spawned tab.
function buildWorkerCommand({ agent = 'pi', prompt = '', flags = [] } = {}) {
  const kind = WORKER_AGENTS.has(agent) ? agent : 'pi';
  const safeFlags = sanitizeFlags(flags);
  const text = typeof prompt === 'string' ? prompt.trim() : '';

  if (kind === 'shell') {
    return text || null;
  }
  const parts = [kind, ...safeFlags];
  if (text) parts.push(snap.shellQuote(text));
  return parts.join(' ');
}

// Build a launch command for an Orchestrator tab when user triggers a quick-start.
function buildOrchestratorLaunchCommand(kind) {
  if (kind === 'pi') return 'pi --append-system-prompt "$VIBEDECK_ORCHESTRATOR_PROMPT_FILE"';
  if (kind === 'claude') return 'claude --append-system-prompt "$(cat "$VIBEDECK_ORCHESTRATOR_PROMPT_FILE")"';
  return null;
}

// Unix domain socket path for vibedeck-ctl. macOS caps sun_path at 104 bytes;
// fall back to /tmp/vibedeck-ctl-<hash>.sock when userDataDir is deep.
function controlSocketPath(userDataDir) {
  const direct = path.join(userDataDir, 'ctl.sock');
  if (Buffer.byteLength(direct, 'utf8') <= 95) return direct;
  const hash = crypto.createHash('sha256').update(String(userDataDir)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `vibedeck-ctl-${hash}.sock`);
}

function agentInboxDir(userDataDir) {
  return path.join(userDataDir, 'agent-inbox');
}

module.exports = {
  WORKER_AGENTS,
  defaultOrchestratorConfig,
  normalizeOrchestratorConfig,
  loadOrchestratorConfig,
  buildOrchestratorPrompt,
  writeOrchestratorPromptFile,
  resolveTargetTab,
  buildWorkerCommand,
  buildOrchestratorLaunchCommand,
  controlSocketPath,
  agentInboxDir,
};
