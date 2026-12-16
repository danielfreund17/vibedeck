'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcript = require('../src/transcript');

test('stripAnsi should remove CSI, OSC and DCS sequences and normalize line endings', () => {
  const raw = '\x1b]0;pi · Fix bug\x07\x1b[32mPASS\x1b[0m tests/app.test.js\r\n\x1b[1;31mFAIL\x1b[0m\r\n';
  assert.equal(transcript.stripAnsi(raw), 'PASS tests/app.test.js\nFAIL\n');
});

test('createRingBuffer should cap capacity and return clean tail lines', () => {
  const ring = transcript.createRingBuffer(64);
  ring.append('line 1\nline 2\nline 3\n');
  ring.append('\x1b[33mline 4\x1b[0m\nline 5\n\n');
  assert.deepEqual(ring.tailLines(3), ['line 3', 'line 4', 'line 5']);

  ring.append('x'.repeat(80) + '\nfinal line\n');
  assert.equal(ring.raw().length <= 64, true);
  assert.deepEqual(ring.tailLines(1), ['final line']);
});

test('parseTranscriptLines should extract turns from pi JSONL transcripts', () => {
  const lines = [
    JSON.stringify({ type: 'session', version: 3 }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-10-26T10:00:00Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Run the test suite' }] },
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-10-26T10:00:02Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running tests now.' },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npm test' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'message',
      message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'All 12 passed' }] },
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-10-26T10:00:05Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'All 12 tests pass.' }] },
    }),
  ];

  const turns = transcript.parseTranscriptLines(lines, { maxTurns: 10, includeTools: true });
  assert.equal(turns.length, 3);
  assert.equal(turns[0].role, 'user');
  assert.equal(turns[0].text, 'Run the test suite');
  assert.equal(turns[1].role, 'assistant');
  assert.deepEqual(turns[1].tools, ['bash: npm test']);
  assert.equal(turns[2].text, 'All 12 tests pass.');
});

test('parseTranscriptLines should extract turns from Claude Code JSONL transcripts and skip tool-result-only user entries', () => {
  const lines = [
    JSON.stringify({ type: 'user', timestamp: '2026-10-26T11:00:00Z', message: { role: 'user', content: 'Fix the flaky test' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-10-26T11:00:03Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking test file.' },
          { type: 'tool_use', id: 'u1', name: 'Read', input: { file_path: 'test/app.test.js' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'file body' }] },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-10-26T11:00:08Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed the race condition.' }] },
    }),
  ];

  const turns = transcript.parseTranscriptLines(lines, { maxTurns: 10, includeTools: false });
  assert.equal(turns.length, 3);
  assert.equal(turns[0].text, 'Fix the flaky test');
  assert.equal(turns[1].toolCount, 1);
  assert.equal(turns[2].text, 'Fixed the race condition.');
});

test('readTranscriptTail should read only the tail of large files and skip partial leading lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-transcript-'));
  try {
    const file = path.join(dir, 'session.jsonl');
    const lines = [];
    for (let i = 1; i <= 50; i++) {
      lines.push(
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: `Prompt number ${i} ${'a'.repeat(40)}` },
        })
      );
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

    const res = transcript.readTranscriptTail(file, { maxBytes: 1024, maxTurns: 3 });
    assert.equal(res.error, null);
    assert.equal(res.turns.length, 3);
    assert.match(res.turns[0].text, /^Prompt number 48/);
    assert.match(res.turns[2].text, /^Prompt number 50/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
