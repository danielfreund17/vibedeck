'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// renderer/attention.js is an ES module (loaded by the renderer); import it dynamically.
const load = () => import('../renderer/attention.js');

const T0 = 1_000_000;

async function startedTab() {
  const a = await load();
  const rec = a.createTabActivity(T0);
  const after = T0 + a.ATTENTION_TIMING.startGraceMs + 1000; // past the boot grace period
  return { a, rec, after };
}

// Output every 200ms from `from` for `ms`.
function stream(a, rec, from, ms, viewing = false) {
  for (let t = from; t <= from + ms; t += 200) a.noteOutput(rec, t, viewing);
}

test('settleOutput should flag a long burst of output nobody was watching', async () => {
  const { a, rec, after } = await startedTab();
  stream(a, rec, after, a.ATTENTION_TIMING.minBusyMs + 1000);
  assert.equal(a.settleOutput(rec), 'activity');
  assert.equal(rec.burstStart, null);
});

test('settleOutput should ignore a short blip such as a clock redraw', async () => {
  const { a, rec, after } = await startedTab();
  stream(a, rec, after, 400);
  assert.equal(a.settleOutput(rec), null);
});

test('settleOutput should ignore output the user was watching', async () => {
  const { a, rec, after } = await startedTab();
  stream(a, rec, after, a.ATTENTION_TIMING.minBusyMs + 1000, true);
  assert.equal(a.settleOutput(rec), null);
});

test('settleOutput should ignore the shell and agent booting right after the tab starts', async () => {
  const { a, rec } = await startedTab();
  stream(a, rec, T0 + 100, a.ATTENTION_TIMING.minBusyMs + 1000);
  assert.equal(a.settleOutput(rec), null);
});

test('noteOutput should start a new burst after a quiet gap', async () => {
  const { a, rec, after } = await startedTab();
  a.noteOutput(rec, after, false);
  const later = after + a.ATTENTION_TIMING.settleMs + 1;
  a.noteOutput(rec, later, false);
  assert.equal(rec.burstStart, later);
});

test('settleOutput should leave tabs whose agent reports its own state to that agent', async () => {
  const { a, rec, after } = await startedTab();
  a.noteAgentState(rec, 'working');
  stream(a, rec, after, a.ATTENTION_TIMING.minBusyMs + 1000);
  assert.equal(a.settleOutput(rec), null);
});

test('noteShellPrompt should hand the tab back to output bursts once the agent exits', async () => {
  const { a, rec, after } = await startedTab();
  a.noteAgentState(rec, 'idle');
  a.noteShellPrompt(rec);
  stream(a, rec, after, a.ATTENTION_TIMING.minBusyMs + 1000);
  assert.equal(a.settleOutput(rec), 'activity');
});

test('noteAgentState should flag an agent that finished working', async () => {
  const { a, rec } = await startedTab();
  assert.equal(a.noteAgentState(rec, 'idle'), null); // agent started up idle
  assert.equal(a.noteAgentState(rec, 'working'), null);
  assert.equal(a.noteAgentState(rec, 'working'), null); // repeated title updates
  assert.equal(a.noteAgentState(rec, 'idle'), 'done');
});

test('noteAgentState should flag an agent waiting for input, but not the answer to it', async () => {
  const { a, rec } = await startedTab();
  a.noteAgentState(rec, 'working');
  assert.equal(a.noteAgentState(rec, 'waiting'), 'waiting');
  assert.equal(a.noteAgentState(rec, 'working'), null);
  a.noteAgentState(rec, 'waiting');
  assert.equal(a.noteAgentState(rec, 'idle'), null); // dialog cancelled while idle
});

test('agentStateFromTitle should read the state pi reports in its title metadata', async () => {
  const { agentStateFromTitle } = await load();
  assert.deepEqual(agentStateFromTitle('pi · Fix bug', { state: 'working' }), { state: 'working', title: 'pi · Fix bug' });
  assert.deepEqual(agentStateFromTitle('pi · Fix bug', { state: 'bogus' }), { state: null, title: 'pi · Fix bug' });
  assert.deepEqual(agentStateFromTitle('pi · Fix bug', { title: 'Fix bug' }), { state: null, title: 'pi · Fix bug' });
});

test("agentStateFromTitle should read Claude Code's spinner glyph and strip it from the name", async () => {
  const { agentStateFromTitle } = await load();
  assert.deepEqual(agentStateFromTitle('\u25D0 Fix login bug'), { state: 'working', title: 'Fix login bug' });
  assert.deepEqual(agentStateFromTitle('\u25D1 Fix login bug'), { state: 'working', title: 'Fix login bug' });
  assert.deepEqual(agentStateFromTitle('\u2733 Fix login bug'), { state: 'idle', title: 'Fix login bug' });
  assert.deepEqual(agentStateFromTitle('npm run dev'), { state: null, title: 'npm run dev' });
});

test('flagAttention should keep the time first raised and report only real changes', async () => {
  const { a, rec } = await startedTab();
  assert.equal(a.flagAttention(rec, 'done', '', 100), true);
  assert.equal(a.flagAttention(rec, 'done', '', 200), false);
  assert.equal(a.flagAttention(rec, 'waiting', '', 300), true);
  assert.deepEqual(rec.attention, { kind: 'waiting', detail: '', at: 100 });
  assert.equal(a.isUrgent(rec.attention), true);
  assert.equal(a.clearAttention(rec), true);
  assert.equal(a.clearAttention(rec), false);
  assert.equal(rec.attention, null);
});

test('attentionText should describe why the tab is flagged', async () => {
  const { attentionText } = await load();
  assert.equal(attentionText({ kind: 'done', detail: '' }), 'agent finished');
  assert.equal(attentionText({ kind: 'work', detail: 'api#12 CI failed' }), 'PR / ticket changed: api#12 CI failed');
  assert.equal(attentionText(null), '');
});

test('attentionQueue should list flagged tabs across scopes, longest-waiting first', async () => {
  const a = await load();
  const recs = new Map([
    ['s1', { attention: { kind: 'done', at: 300 } }],
    ['s2', { attention: null }],
    ['s3', { attention: { kind: 'waiting', at: 100 } }],
  ]);
  const repos = [
    { id: 'r1', sessions: [{ id: 's1' }, { id: 's2' }] },
    { id: 'r2', sessions: [{ id: 's3' }, { id: 's4' }] },
  ];
  assert.deepEqual(
    a.attentionQueue(repos, recs).map((e) => e.session.id),
    ['s3', 's1']
  );
});

function pr(label, tone) {
  return { kind: 'pr', key: `https://github.com/o/${label}`, label, tone };
}

test('noteWorkStates should take a baseline first and then report state changes', async () => {
  const { a, rec } = await startedTab();
  assert.equal(a.noteWorkStates(rec, [pr('api#1', 'pending'), pr('web#2', 'open')]), '');
  assert.equal(a.noteWorkStates(rec, [pr('api#1', 'failing'), pr('web#2', 'merged')]), 'api#1 CI failed, web#2 merged');
  assert.equal(a.noteWorkStates(rec, [pr('api#1', 'failing'), pr('web#2', 'merged')]), '');
});

test('noteWorkStates should call a pending PR going green "CI passed"', async () => {
  const { a, rec } = await startedTab();
  a.noteWorkStates(rec, [pr('api#1', 'pending')]);
  assert.equal(a.noteWorkStates(rec, [pr('api#1', 'open')]), 'api#1 CI passed');
});

test('noteWorkStates should ignore CI starting, first status fetches and gh errors', async () => {
  const { a, rec } = await startedTab();
  a.noteWorkStates(rec, [pr('api#1', 'open'), pr('api#2', 'unknown'), pr('api#3', 'open')]);
  assert.equal(a.noteWorkStates(rec, [pr('api#1', 'pending'), pr('api#2', 'open'), pr('api#3', 'error')]), '');
  assert.equal(a.noteWorkStates(rec, [pr('api#1', 'pending'), pr('api#2', 'open'), pr('api#3', 'open')]), '');
  assert.equal(a.noteWorkStates(rec, [pr('api#9', 'merged')]), ''); // newly attached
});

test("noteWorkStates should follow PRs under tickets and tickets' own state", async () => {
  const { a, rec } = await startedTab();
  const ticket = (prs, tone) => ({ kind: 'ticket', key: 'jira:A-1', label: 'A-1', tone, prs });
  a.noteWorkStates(rec, [ticket([pr('api#1', 'open')], 'open'), { kind: 'ticket', key: 'jira:B-2', label: 'B-2', tone: 'ticket', prs: [] }]);
  assert.equal(
    a.noteWorkStates(rec, [ticket([pr('api#1', 'changes')], 'changes'), { kind: 'ticket', key: 'jira:B-2', label: 'B-2', tone: 'done', prs: [] }]),
    'api#1 changes requested, B-2 done'
  );
});

test('scanNotifications should count a bare bell', async () => {
  const { createNotificationScanner, scanNotifications } = await load();
  const s = createNotificationScanner();
  assert.equal(scanNotifications(s, 'build done\x07\r\n'), 1);
});

test('scanNotifications should not count bells that end titles or cwd reports', async () => {
  const { createNotificationScanner, scanNotifications } = await load();
  const s = createNotificationScanner();
  assert.equal(scanNotifications(s, '\x1b]0;pi · Fix bug\x07\x1b]7;file://host/tmp\x07\x1b[31mred\x1b[0m'), 0);
  assert.equal(scanNotifications(s, '\x1b]2;title\x1b\\'), 0);
  assert.equal(scanNotifications(s, '\x1bP+q544e\x07'), 0); // DCS ended by BEL
});

test('scanNotifications should keep escape state across chunks', async () => {
  const { createNotificationScanner, scanNotifications } = await load();
  const s = createNotificationScanner();
  assert.equal(scanNotifications(s, 'x\x1b]0;a long ti'), 0);
  assert.equal(scanNotifications(s, 'tle\x07'), 0);
  assert.equal(scanNotifications(s, '\x1b'), 0);
  assert.equal(scanNotifications(s, ']9;Claude is done\x07'), 1);
});

test('scanNotifications should count desktop notifications but not progress reports', async () => {
  const { createNotificationScanner, scanNotifications } = await load();
  const s = createNotificationScanner();
  assert.equal(scanNotifications(s, '\x1b]9;Task finished\x07'), 1);
  assert.equal(scanNotifications(s, '\x1b]777;notify;Claude;done\x1b\\'), 1);
  assert.equal(scanNotifications(s, '\x1b]99;i=1:d=0;Hello\x1b\\'), 1);
  assert.equal(scanNotifications(s, '\x1b]9;4;1;50\x07'), 0);
});

test('scanNotifications should recover when an escape interrupts an OSC', async () => {
  const { createNotificationScanner, scanNotifications } = await load();
  const s = createNotificationScanner();
  assert.equal(scanNotifications(s, '\x1b]0;broken\x1b[0m\x07'), 1); // OSC abandoned; the BEL is bare
});
