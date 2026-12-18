'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, clipboard, shell: electronShell } = require('electron');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const state = require('./state');
const shell = require('./shell');
const snap = require('./snapshot');
const store = require('./snapshot-store');
const { createWorkTracker } = require('./work-tracker');
const orch = require('./orchestrator');
const transcript = require('./transcript');
const { createTabIndex } = require('./tab-index');
const { createControlServer } = require('./control-server');

// Keep dev (`npm start`) and the packaged .app pointed at the same state/config.
// VIBEDECK_USER_DATA points a dev/test run at a throwaway state dir instead.
app.setPath('userData', process.env.VIBEDECK_USER_DATA || path.join(app.getPath('appData'), 'vibedeck'));

let mainWindow = null;

// ptyId -> { proc, slug }. ptyId identifies a live shell for this app run; slug
// is the app's durable session id (its layout persists in state; the shell
// doesn't survive a restart).
const ptys = new Map();
let sessionUpdateWatcher = null;

function userDataDir() {
  return app.getPath('userData');
}

function sessionUpdatesDir() {
  return path.join(userDataDir(), 'session-updates');
}

function agentRegistryDir() {
  return store.agentRegistryDir(userDataDir());
}

function agentInboxDir() {
  return orch.agentInboxDir(userDataDir());
}

function tabIndexDir() {
  return path.join(userDataDir(), 'tab-index');
}

// Packaged builds unpack integrations/bin next to app.asar so vibedeck-ctl and
// vibedeck-attach are directly executable on PATH inside every VibeDeck shell.
function bundledBinDir() {
  const base = app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked');
  const dir = path.join(base, 'integrations', 'bin');
  return fs.existsSync(dir) ? dir : null;
}

// Local, uncommitted configuration (ticket trackers): $VIBEDECK_CONFIG_DIR, else
// the repo's gitignored local/ when run from source (`npm start`), else
// <userData>/local for the installed app (install-app.sh symlinks it to the
// repo's local/). See examples/local/.
function localConfigDir() {
  if (process.env.VIBEDECK_CONFIG_DIR) return process.env.VIBEDECK_CONFIG_DIR;
  if (!app.isPackaged) return path.join(app.getAppPath(), 'local');
  return path.join(userDataDir(), 'local');
}

// ---- session work tracking (tickets + PRs per tab; see work-tracker.js) ----
let workTracker = null;

// ---- scope orchestrator control server (see control-server.js) ----
let tabIndex = null;
let controlServer = null;
let runtimeState = null;
const pendingRendererRequests = new Map();
const lastObservedAgents = new Map(); // slug -> serialized signature, to avoid noisy IPC

function reportObservedAgents(agentsBySlug) {
  const delta = {};
  let changed = false;
  for (const [slug, a] of Object.entries(agentsBySlug || {})) {
    const clean = {
      kind: a.kind,
      sessionId: a.sessionId,
      sessionFile: a.sessionFile || null,
      cwd: a.cwd,
      flags: Array.isArray(a.flags) ? a.flags : [],
    };
    const sig = JSON.stringify(clean);
    if (lastObservedAgents.get(slug) !== sig) {
      lastObservedAgents.set(slug, sig);
      delta[slug] = clean;
      changed = true;
    }
  }
  if (changed) sendToRenderer('agents:observed', delta);
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function getPtyBySlug(slug) {
  for (const [ptyId, entry] of ptys.entries()) {
    if (entry.slug === slug) return { ptyId, ...entry };
  }
  return null;
}

function requestRenderer(action, params = {}, timeoutMs = 15000) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return Promise.reject(new Error('VibeDeck window is not available'));
  }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRendererRequests.delete(id);
      reject(new Error(`renderer did not respond to "${action}" within ${timeoutMs}ms`));
    }, timeoutMs);
    pendingRendererRequests.set(id, { resolve, reject, timer });
    mainWindow.webContents.send('orchestrator:command', { id, action, params });
  });
}

// ---- session snapshots (which agent conversation runs in which tab) ----

const DAILY_CHECK_INTERVAL_MS = 15 * 60 * 1000;
let dailySnapshotTimer = null;
let quitSnapshotTaken = false;

// [{ slug, pid }] for every tab whose shell is alive in this app run.
function liveShells() {
  return [...ptys.values()].map(({ slug, proc }) => ({ slug, pid: proc.pid })).filter((s) => s.pid);
}

function safeTakeSnapshot(trigger) {
  try {
    return store.takeSnapshot(userDataDir(), liveShells(), trigger);
  } catch (error) {
    console.error(`[vibedeck] ${trigger} snapshot failed:`, error);
    return { saved: false, trigger, error: String(error?.message || error) };
  }
}

// Once per local calendar day. Retries every interval until a day's snapshot
// lands (e.g. when nothing was running yet at the first check).
function maybeTakeDailySnapshot() {
  if (!snap.hasDailyFor(store.listSnapshotNames(userDataDir()))) safeTakeSnapshot('daily');
}

function startDailySnapshots() {
  setTimeout(maybeTakeDailySnapshot, 2 * 60 * 1000); // let restored agents start first
  dailySnapshotTimer = setInterval(maybeTakeDailySnapshot, DAILY_CHECK_INTERVAL_MS);
}

// Scan registered parent folders one level deep for git repositories.
function scanRepos(parentFolders) {
  const out = [];
  const seen = new Set();
  for (const parent of Array.isArray(parentFolders) ? parentFolders : []) {
    let entries;
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue; // unreadable / removed folder
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(parent, ent.name);
      try {
        fs.accessSync(path.join(full, '.git'));
      } catch {
        continue; // not a git repo
      }
      if (seen.has(full)) continue;
      seen.add(full);
      out.push({ name: ent.name, path: full, parent });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0e0f13',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // App keyboard shortcuts, handled before the page so Chromium/xterm can't
  // claim them (⌘P, ⌘T, ⌘1-9, ⌘⌥ arrows, ⌘⇧[ ]). Dispatched to the renderer
  // via the same "menu-action" channel the menu items use.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    let action = null;
    if (
      input.shift &&
      !input.meta &&
      !input.control &&
      !input.alt &&
      (input.key === 'Enter' || input.code === 'Enter' || input.code === 'NumpadEnter')
    ) {
      action = 'newline'; // Shift+Enter — insert a newline instead of submitting
    } else if (input.control && input.shift && input.code === 'Backquote') {
      action = 'new-session'; // Ctrl+Shift+` — new session (VS Code style)
    } else if (input.meta && input.shift) {
      // brackets = horizontal (scopes); ' \ = vertical (sessions)
      if ((input.key || '').toLowerCase() === 'p') action = 'command-palette';
      else if (input.code === 'BracketLeft') action = 'prev-scope';
      else if (input.code === 'BracketRight') action = 'next-scope';
      else if (input.code === 'Quote') action = 'prev-session';
      else if (input.code === 'Backslash') action = 'next-session';
    } else if (input.meta) {
      const k = (input.key || '').toLowerCase();
      if (k === 'p') action = 'palette';
      else if (k === 't') action = 'new-session';
      else if (k === 'w') action = 'close-session';
      else if (k === 'j') action = 'next-attention';
      else if (input.key === '0') action = 'orchestrator';
      else if (/^[1-9]$/.test(input.key)) action = `session:${input.key}`;
    }
    if (action) {
      event.preventDefault();
      sendMenu(action);
    }
  });
}

function sendMenu(action) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu-action', action);
  }
}

function shellIntegrationScript() {
  // Emit OSC 7 (current directory) on each prompt so the renderer can track the
  // session's real cwd/worktree without modifying user dotfiles.
  return [
    '__vibedeck_emit_cwd() {',
    '  printf \'\\033]7;file://%s%s\\007\' "$(hostname 2>/dev/null || printf localhost)" "$PWD"',
    '}',
    'if [ -n "${ZSH_VERSION-}" ]; then',
    '  autoload -Uz add-zsh-hook 2>/dev/null || true',
    '  if command -v add-zsh-hook >/dev/null 2>&1; then',
    '    add-zsh-hook precmd __vibedeck_emit_cwd 2>/dev/null || true',
    '  else',
    '    case " ${precmd_functions[*]-} " in',
    '      *" __vibedeck_emit_cwd "*) ;;',
    '      *) precmd_functions+=(__vibedeck_emit_cwd) ;;',
    '    esac',
    '  fi',
    'elif [ -n "${BASH_VERSION-}" ]; then',
    '  case ";${PROMPT_COMMAND-};" in',
    '    *";__vibedeck_emit_cwd;"*) ;;',
    '    *) PROMPT_COMMAND="__vibedeck_emit_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;',
    '  esac',
    'fi',
    '__vibedeck_emit_cwd',
  ].join('\n');
}

// After a session's shell settles at its first prompt (output goes quiet), cd it
// into the repo and run any initial command. Queued commands (e.g. from snapshot
// restore arriving while the active tab's shell is still booting) flush cleanly
// right after init instead of racing with shell startup.
function scheduleInitialCd(entry, dir, initialCommand) {
  const { proc } = entry;
  const quoted = `'${String(dir).replace(/'/g, `'\\''`)}'`;
  let timer = null;
  let maxTimer = null;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    if (maxTimer) clearTimeout(maxTimer);
    try {
      sub.dispose();
    } catch {
      /* noop */
    }
    const cmds = [];
    if (initialCommand) cmds.push(initialCommand);
    if (entry.queuedCommands?.length) cmds.push(...entry.queuedCommands.splice(0));
    try {
      const then = cmds.length ? ` && ${cmds.join(' && ')}` : '';
      proc.write(`${shellIntegrationScript()}\rbuiltin cd -- ${quoted}; clear${then}\r`);
    } catch {
      /* pty gone */
    }
    entry.initDone = true;
  };

  const sub = proc.onData(() => {
    if (done) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(finish, 900);
  });
  maxTimer = setTimeout(finish, 6000);
}

// A native menu owns the app shortcuts. Menu accelerators are handled before
// the web contents, so keys Chromium would otherwise claim (⌘P, ⌘T, ⌘1-9,
// ⌘⌥ arrows) reliably reach the app even when the terminal is focused.
function buildMenu() {
  const item = (label, accelerator, action) => ({
    label,
    accelerator,
    registerAccelerator: false, // show the shortcut, but let before-input-event own it
    click: () => sendMenu(action),
  });
  const jump = [];
  for (let i = 1; i <= 9; i++) jump.push(item(`Session ${i}`, `Cmd+${i}`, `session:${i}`));

  const template = [
    { role: 'appMenu' },
    {
      label: 'Edit',
      submenu: [
        { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => sendMenu('copy') },
        { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: () => sendMenu('paste') },
        { type: 'separator' },
        { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: () => sendMenu('select-all') },
      ],
    },
    {
      label: 'Go',
      submenu: [
        item('Open Repo Palette', 'Cmd+P', 'palette'),
        item('Command Palette', 'Cmd+Shift+P', 'command-palette'),
        item('New Session', 'Cmd+T', 'new-session'),
        item('Close Active Session', 'Cmd+W', 'close-session'),
        { type: 'separator' },
        item('Save Session Snapshot', undefined, 'snapshot-save'),
        item('Restore Latest Snapshot…', undefined, 'snapshot-restore-latest'),
        { type: 'separator' },
        item('Previous Scope', 'Cmd+Shift+[', 'prev-scope'),
        item('Next Scope', 'Cmd+Shift+]', 'next-scope'),
        item('Previous Session', "Cmd+Shift+'", 'prev-session'),
        item('Next Session', 'Cmd+Shift+\\', 'next-session'),
        item('Next Tab Needing Attention', 'Cmd+J', 'next-attention'),
        item('Orchestrator', 'Cmd+0', 'orchestrator'),
        { type: 'separator' },
        { label: 'Jump to Session', submenu: jump },
      ],
    },
    { role: 'viewMenu' },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  createWindow();
  buildMenu();
  const extraBins = [bundledBinDir()].filter(Boolean);
  workTracker = createWorkTracker({
    configDir: localConfigDir(),
    registryDir: agentRegistryDir(),
    liveShells,
    send: sendToRenderer,
    onAgentsObserved: reportObservedAgents,
    env: shell.toolEnv(extraBins),
  });
  workTracker.start();
  try {
    orch.writeOrchestratorPromptFile(userDataDir(), localConfigDir());
  } catch (error) {
    console.error('[vibedeck] failed to write orchestrator prompt:', error);
  }
  tabIndex = createTabIndex({
    indexDir: tabIndexDir(),
    snapshotsDir: store.snapshotsDir(userDataDir()),
  });
  controlServer = createControlServer({
    socketPath: orch.controlSocketPath(userDataDir()),
    configDir: localConfigDir(),
    registryDir: agentRegistryDir(),
    inboxDir: agentInboxDir(),
    getRuntimeState: () => runtimeState || state.loadState(userDataDir()),
    liveShells,
    getPtyBySlug,
    getWorkSnapshot: () => workTracker?.snapshot() || null,
    tabIndex,
    requestRenderer,
  });
  controlServer.start().catch((error) => console.error('[vibedeck] control server failed:', error));
  startSessionUpdateWatcher();
  startDailySnapshots();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Kill every session's shell on quit — nothing persists past the app.
app.on('before-quit', () => {
  // Snapshot before the shells (and their agents) are killed below.
  if (!quitSnapshotTaken) {
    quitSnapshotTaken = true;
    safeTakeSnapshot('quit');
  }
  if (dailySnapshotTimer) clearInterval(dailySnapshotTimer);
  workTracker?.stop();
  controlServer?.stop();
  for (const pending of pendingRendererRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error('app quitting'));
  }
  pendingRendererRequests.clear();
  try {
    sessionUpdateWatcher?.close();
  } catch {
    /* noop */
  }
  for (const { proc } of ptys.values()) {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
  }
});

function readSessionUpdate(fileName) {
  if (!fileName || !fileName.endsWith('.json')) return;
  const file = path.join(sessionUpdatesDir(), fileName);
  setTimeout(() => {
    let update;
    try {
      update = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    // `vibedeck-attach` drops { slug, attach: ["<ticket id>" | "<PR URL>", …] }.
    if (update && typeof update.slug === 'string' && Array.isArray(update.attach) && workTracker) {
      const refs = update.attach.map((text) => workTracker.parseRef(String(text))).filter(Boolean);
      const tickets = refs.filter((r) => r.kind === 'ticket').map((r) => r.key);
      const prs = refs.filter((r) => r.kind === 'pr').map((r) => r.url);
      if (tickets.length || prs.length) sendToRenderer('work:refs', { slug: update.slug, tickets, prs, manual: true });
    }
    try {
      fs.unlinkSync(file);
    } catch {
      /* best effort cleanup */
    }
  }, 50);
}

function startSessionUpdateWatcher() {
  const dir = sessionUpdatesDir();
  fs.mkdirSync(dir, { recursive: true });
  try {
    sessionUpdateWatcher = fs.watch(dir, (_event, fileName) => readSessionUpdate(fileName));
  } catch {
    sessionUpdateWatcher = null;
  }
  try {
    for (const fileName of fs.readdirSync(dir)) readSessionUpdate(fileName);
  } catch {
    /* noop */
  }
}

// ---- app info ----
ipcMain.handle('app:info', () => ({ hostname: os.hostname(), homedir: os.homedir() }));

// Tabs waiting for a look (see renderer/attention.js) show as the Dock badge.
ipcMain.on('attention:count', (_e, count) => {
  const n = Number(count) || 0;
  app.dock?.setBadge(n > 0 ? String(n) : '');
});

// Renderer runtime mirror for the scope orchestrator control server.
ipcMain.on('runtime:sync', (_e, snapshot) => {
  runtimeState = snapshot || null;
  controlServer?.notifyRuntimeChange('sync');
});

ipcMain.on('orchestrator:reply', (_e, { id, result }) => {
  const pending = pendingRendererRequests.get(id);
  if (!pending) return;
  pendingRendererRequests.delete(id);
  clearTimeout(pending.timer);
  if (result?.error) pending.reject(new Error(result.error));
  else pending.resolve(result?.data);
});

ipcMain.handle('orchestrator:info', () => {
  const { config } = orch.loadOrchestratorConfig(localConfigDir());
  const promptFile = orch.writeOrchestratorPromptFile(userDataDir(), localConfigDir());
  return {
    defaultCommand: config.command || null,
    workerAgent: config.workerAgent || 'pi',
    launchCommands: {
      pi: orch.buildOrchestratorLaunchCommand('pi'),
      claude: orch.buildOrchestratorLaunchCommand('claude'),
    },
    promptFile,
  };
});

// ---- clipboard (xterm manages its own selection, so we copy/paste explicitly) ----
ipcMain.handle('clipboard:write', (_e, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});
ipcMain.handle('clipboard:read', () => clipboard.readText());

// Open terminal links in the user's default browser. Only allow web URLs; terminal
// output is untrusted and must not be able to launch arbitrary app protocols.
ipcMain.handle('shell:openExternalUrl', async (_e, rawUrl) => {
  let url;
  try {
    url = new URL(String(rawUrl ?? ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  await electronShell.openExternal(url.toString());
  return true;
});

// If the clipboard holds an image, stash it as a temp PNG and return the path so
// the renderer can type it into the terminal — Claude Code / pi read an image
// path from the prompt, the same way a drag-and-drop works. Returns null when
// there's no image (the renderer then falls back to a normal text paste).
ipcMain.handle('clipboard:readImage', () => {
  const img = clipboard.readImage();
  if (img.isEmpty()) return null;
  try {
    const dir = path.join(os.tmpdir(), 'vibedeck-paste');
    fs.mkdirSync(dir, { recursive: true });
    // Best-effort prune of pastes older than a day so the dir doesn't grow.
    try {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      }
    } catch {
      /* pruning is best-effort */
    }
    const file = path.join(dir, `img-${crypto.randomUUID()}.png`);
    fs.writeFileSync(file, img.toPNG());
    return file;
  } catch {
    return null; // fall back to text paste
  }
});

// ---- state ----
ipcMain.handle('state:load', () => state.loadState(userDataDir()));
ipcMain.handle('state:save', (_e, s) => {
  state.saveState(userDataDir(), s);
  return true;
});

// ---- folder picker ----
ipcMain.handle('dialog:pickFolder', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a project folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const p = res.filePaths[0];
  return { path: p, name: path.basename(p) };
});

// ---- live-session reconciliation on launch (always empty: nothing persists) ----
ipcMain.handle('sessions:live', () => shell.listSessions());

// ---- repo discovery under registered parent folders ----
ipcMain.handle('repos:scan', (_e, parentFolders) => scanRepos(parentFolders));

// ---- session work tracking ----
ipcMain.handle('work:sync', (_e, sessions) => workTracker?.sync(sessions));
ipcMain.handle('work:refresh', () => workTracker?.refresh({ force: true }));
ipcMain.handle('work:snapshot', () => workTracker?.snapshot() || null);
ipcMain.handle('work:parseRef', (_e, text) => workTracker?.parseRef(String(text || '')) || null);

// ---- sessions ----
// ---- snapshots ----
ipcMain.handle('snapshot:save', () => safeTakeSnapshot('manual'));
ipcMain.handle('snapshot:list', () => store.snapshotSummaries(userDataDir()));
ipcMain.handle('snapshot:plan', (_e, name) => store.planSnapshotRestore(userDataDir(), liveShells(), name));

ipcMain.handle('session:start', (_e, { slug, role, cwd, cols, rows, initialCommand }) => {
  let promptFile = null;
  if (role === 'orchestrator') {
    try {
      promptFile = orch.writeOrchestratorPromptFile(userDataDir(), localConfigDir());
    } catch {
      /* best effort */
    }
  }
  const { proc, isNew, startDir } = shell.spawnSession({
    slug,
    role,
    cwd,
    cols,
    rows,
    updatesDir: sessionUpdatesDir(),
    agentsDir: agentRegistryDir(),
    inboxDir: agentInboxDir(),
    ctlSocket: controlServer?.socketPath || null,
    ctlToken: controlServer?.token || null,
    promptFile,
    extraBins: [bundledBinDir()].filter(Boolean),
  });
  const ptyId = crypto.randomUUID();
  const ring = transcript.createRingBuffer();
  const entry = { proc, slug, ring, initDone: !isNew, queuedCommands: [] };
  ptys.set(ptyId, entry);

  proc.onData((data) => {
    ring.append(data);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('session:data', { ptyId, data });
    }
  });
  proc.onExit(() => {
    ptys.delete(ptyId);
    controlServer?.notifyRuntimeChange('exit', slug);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('session:exit', { ptyId });
    }
  });

  // Some shells cd on startup (RVM/oh-my-zsh here), overriding the pty's cwd.
  // Once the shell settles at its first prompt, cd into the repo.
  // initialCommand (snapshot restore / orchestrator spawn) runs right after that cd.
  if (isNew) scheduleInitialCd(entry, startDir, typeof initialCommand === 'string' ? initialCommand : null);

  return { ptyId };
});

ipcMain.on('session:write', (_e, { ptyId, data }) => {
  const entry = ptys.get(ptyId);
  if (entry) {
    try {
      entry.proc.write(data);
    } catch {
      /* pty gone */
    }
  }
});

// Run a shell command cleanly after the shell's initial cd/setup settles (or
// immediately if already settled). Avoids racing with scheduleInitialCd on restore.
ipcMain.on('session:runCommand', (_e, { ptyId, command }) => {
  const entry = ptys.get(ptyId);
  if (!entry || typeof command !== 'string' || !command.trim()) return;
  if (!entry.initDone) {
    entry.queuedCommands.push(command);
    return;
  }
  try {
    entry.proc.write(`${command}\r`);
  } catch {
    /* pty gone */
  }
});

ipcMain.on('session:resize', (_e, { ptyId, cols, rows }) => {
  const entry = ptys.get(ptyId);
  if (entry && cols > 0 && rows > 0) {
    try {
      entry.proc.resize(cols, rows);
    } catch {
      /* pty gone */
    }
  }
});

// Destroy a session: kill its shell.
ipcMain.handle('session:kill', (_e, { ptyId }) => {
  if (ptyId && ptys.has(ptyId)) {
    try {
      ptys.get(ptyId).proc.kill();
    } catch {
      /* already gone */
    }
    ptys.delete(ptyId);
  }
  return true;
});
