// "Needs your attention" per tab: something changed in a tab you weren't looking
// at — its agent finished or is asking you something, a long burst of output
// went quiet, it rang the bell, or one of its PRs changed state. The flag stays
// until you look at the tab (see renderer.js), then resets until the next change.
//
// Pure functions (no DOM, no timers, injected clock) so they can be unit-tested.

export const ATTENTION_TIMING = {
  settleMs: 3000, // output quiet this long = a burst ended
  minBusyMs: 4000, // …and it must have streamed at least this long while unwatched
  startGraceMs: 10000, // ignore the shell/agent booting right after a tab starts
  reviewDwellMs: 1200, // a tab counts as reviewed after being shown this long
};

// kind -> how it reads in the UI. Urgent ones are drawn louder.
export const ATTENTION_KINDS = {
  waiting: { text: 'asking you something', urgent: true },
  done: { text: 'agent finished', urgent: false },
  bell: { text: 'sent a notification', urgent: false },
  activity: { text: 'new output', urgent: false },
  work: { text: 'PR / ticket changed', urgent: false },
};

export function createTabActivity(now) {
  return {
    attention: null, // { kind, detail, at } while unreviewed
    agentState: null, // 'working' | 'idle' | 'waiting' — reported by the agent itself
    burstStart: null, // start of the current unwatched output burst
    lastOutput: 0,
    startedAt: now, // when the tab's shell started
    work: null, // Map key -> tone, the last PR/ticket states seen (null = not seen yet)
  };
}

// The tab's terminal (re)started.
export function resetTabActivity(rec, now) {
  rec.agentState = null;
  rec.burstStart = null;
  rec.lastOutput = 0;
  rec.startedAt = now;
}

// ---------- output bursts (fallback for programs that don't report state) ----------

// Record pty output. Only output nobody was watching builds a burst.
export function noteOutput(rec, now, viewing) {
  if (viewing || rec.agentState) rec.burstStart = null;
  else if (rec.burstStart === null || now - rec.lastOutput > ATTENTION_TIMING.settleMs) rec.burstStart = now;
  rec.lastOutput = now;
}

// Output has been quiet for settleMs. Returns 'activity' if the burst that just
// ended deserves a look, else null.
export function settleOutput(rec) {
  const start = rec.burstStart;
  rec.burstStart = null;
  if (start === null || rec.agentState) return null; // agents report their own state
  if (start - rec.startedAt < ATTENTION_TIMING.startGraceMs) return null;
  if (rec.lastOutput - start < ATTENTION_TIMING.minBusyMs) return null; // a blip (a clock tick, a redraw)
  return 'activity';
}

// ---------- agent-reported state ----------

// The agent says it is 'working' | 'idle' | 'waiting'. Returns the attention
// kind this transition raises, or null.
export function noteAgentState(rec, state) {
  const prev = rec.agentState;
  rec.agentState = state;
  rec.burstStart = null;
  if (state === prev) return null;
  if (state === 'waiting') return 'waiting';
  if (state === 'idle' && prev === 'working') return 'done';
  return null; // starting up, or a question was answered
}

// The shell printed a prompt: whatever agent ran in the tab has exited.
export function noteShellPrompt(rec) {
  rec.agentState = null;
}

// Agent state from a terminal title. pi (with the VibeDeck extension) sends it
// in the title metadata; Claude Code prefixes its title with a spinner glyph
// (◐/◑ while working, ✳ when idle). Returns { state, title } — title has the
// glyph stripped — or { state: null, title } when the title says nothing.
const CLAUDE_WORKING = /^[\u25D0\u25D1\u2800-\u28FF]\s+/;
const CLAUDE_IDLE = /^\u2733\s+/;
const AGENT_STATES = new Set(['working', 'idle', 'waiting']);

export function agentStateFromTitle(title, metadata) {
  const text = String(title || '');
  if (metadata && AGENT_STATES.has(metadata.state)) return { state: metadata.state, title: text };
  if (CLAUDE_WORKING.test(text)) return { state: 'working', title: text.replace(CLAUDE_WORKING, '') };
  if (CLAUDE_IDLE.test(text)) return { state: 'idle', title: text.replace(CLAUDE_IDLE, '') };
  return { state: null, title: text };
}

// ---------- the flag ----------

// Raise (or update) the flag. Keeps the first time it was raised, so "oldest
// first" means "waiting the longest". Returns true if anything changed.
export function flagAttention(rec, kind, detail, now) {
  const prev = rec.attention;
  const next = { kind, detail: detail || '', at: prev?.at ?? now };
  if (prev && prev.kind === next.kind && prev.detail === next.detail) return false;
  rec.attention = next;
  return true;
}

export function clearAttention(rec) {
  if (!rec.attention) return false;
  rec.attention = null;
  return true;
}

export function attentionText(attention) {
  if (!attention) return '';
  const base = ATTENTION_KINDS[attention.kind]?.text || 'changed';
  return attention.detail ? `${base}: ${attention.detail}` : base;
}

export function isUrgent(attention) {
  return Boolean(attention && ATTENTION_KINDS[attention.kind]?.urgent);
}

// Flagged sessions, oldest flag first: [{ repo, session, attention }].
export function attentionQueue(repos, activityById) {
  const out = [];
  for (const repo of repos || []) {
    for (const session of repo.sessions || []) {
      const attention = activityById.get(session.id)?.attention;
      if (attention) out.push({ repo, session, attention });
    }
  }
  return out.sort((a, b) => a.attention.at - b.attention.at);
}

// ---------- PR / ticket state changes ----------

// Tones from work.js worth telling you about. Moving *to* pending is left out:
// that's CI starting after a push the agent itself just made.
const WORK_CHANGE_TEXT = {
  failing: 'CI failed',
  changes: 'changes requested',
  approved: 'approved',
  merged: 'merged',
  closed: 'closed',
  done: 'done',
  draft: 'back to draft',
  open: 'ready for review',
};
const UNSETTLED_TONES = new Set(['unknown', 'error']); // not a real state (yet)

// items (from work.js buildWorkItems) -> Map key -> { label, tone }: every PR
// (including those under tickets), plus tickets without PRs.
export function workStates(items) {
  const states = new Map();
  for (const item of items || []) {
    if (item.kind === 'ticket') {
      for (const pr of item.prs || []) states.set(pr.key, { label: pr.label, tone: pr.tone });
      if (!item.prs?.length) states.set(item.key, { label: item.label, tone: item.tone });
    } else {
      states.set(item.key, { label: item.label, tone: item.tone });
    }
  }
  return states;
}

// Compare against the last states seen. Returns a short description of what
// changed ("api#12 CI failed"), or '' if nothing worth a look. Updates rec.work.
export function noteWorkStates(rec, items) {
  const next = workStates(items);
  const prev = rec.work;
  rec.work = next;
  if (!prev) return ''; // first look (app start): nothing "changed"
  const changes = [];
  for (const [key, { label, tone }] of next) {
    const before = prev.get(key)?.tone;
    if (!before || before === tone || UNSETTLED_TONES.has(before) || UNSETTLED_TONES.has(tone)) continue;
    if (tone === 'pending') continue;
    const text = before === 'pending' && (tone === 'open' || tone === 'approved' || tone === 'draft') ? 'CI passed' : WORK_CHANGE_TEXT[tone];
    if (text) changes.push(`${label} ${text}`);
  }
  return changes.join(', ');
}

// ---------- terminal notifications in the pty stream ----------

// Finds bells and desktop-notification escapes in pty output: a bare BEL
// (`printf '\a'`, Claude Code's "terminal bell" notifications) or OSC 9 / 99 /
// 777 notifications. BELs that terminate other escape sequences (titles, cwd
// reports) don't count. Keeps its parse state across chunks.
export function createNotificationScanner() {
  return { mode: 'ground', osc: '' };
}

const OSC_NOTIFY = /^(?:9;(?!4;)|99;|777;notify;)/; // OSC 9;4 is a progress bar, not a notification

export function scanNotifications(scanner, data) {
  let found = 0;
  const finishOsc = () => {
    if (OSC_NOTIFY.test(scanner.osc)) found++;
    scanner.osc = '';
    scanner.mode = 'ground';
  };
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    switch (scanner.mode) {
      case 'ground':
        if (c === 0x1b) scanner.mode = 'esc';
        else if (c === 0x07) found++;
        break;
      case 'esc':
        if (c === 0x5d) {
          scanner.mode = 'osc'; // ]
          scanner.osc = '';
        } else if (c === 0x5b) scanner.mode = 'csi'; // [
        else if (c === 0x50 || c === 0x5f || c === 0x5e || c === 0x58) scanner.mode = 'str'; // P _ ^ X
        else if (c !== 0x1b) scanner.mode = 'ground';
        break;
      case 'csi':
        if (c === 0x1b) scanner.mode = 'esc';
        else if (c >= 0x40 && c <= 0x7e) scanner.mode = 'ground';
        break;
      case 'osc':
        if (c === 0x07) finishOsc();
        else if (c === 0x1b) scanner.mode = 'oscEsc';
        else if (scanner.osc.length < 16) scanner.osc += data[i];
        break;
      case 'oscEsc':
        if (c === 0x5c) finishOsc(); // ESC \ (ST)
        else {
          scanner.osc = '';
          scanner.mode = 'esc';
          i--; // reprocess this byte as the start of a new escape
        }
        break;
      case 'str':
        if (c === 0x1b) scanner.mode = 'strEsc';
        else if (c === 0x07) scanner.mode = 'ground';
        break;
      case 'strEsc':
        scanner.mode = c === 0x5c ? 'ground' : 'str';
        break;
      default:
        scanner.mode = 'ground';
    }
  }
  return found;
}
