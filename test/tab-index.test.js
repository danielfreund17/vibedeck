'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTabIndex, indexFileIncremental } = require('../src/tab-index');

test('indexFileIncremental should strip toolResult bloat, extract card metadata, and tail new turns incrementally', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-idx-'));
  try {
    const file = path.join(dir, 'session.jsonl');
    const lines = [
      JSON.stringify({ type: 'message', timestamp: '2026-10-26T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'ok' }] } }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-26T10:00:10Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Investigate checkout webhook timeout https://example.com/thread/987654' }] },
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-26T10:00:20Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking webhook handler.' },
            { type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: '/repo/src/webhooks/checkout.js' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'HUGE_NOISE_BLOB ' + 'x'.repeat(20000) }] },
      }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

    const first = indexFileIncremental(file);
    assert.equal(first.error, null);
    assert.equal(first.dirty, true);
    assert.match(first.record.card.goal, /Investigate checkout webhook timeout/);
    assert.deepEqual(first.record.card.editedFiles, ['webhooks/checkout.js']);
    assert.deepEqual(first.record.card.urls, ['https://example.com/thread/987654']);
    assert.equal(first.record.turns.length, 3);
    assert.equal(
      first.record.turns.some((t) => t.t.includes('HUGE_NOISE_BLOB')),
      false,
      'toolResult blobs must not pollute the stripped turn index'
    );

    // Unchanged file -> zero-cost no-op
    const unchanged = indexFileIncremental(file, first.record);
    assert.equal(unchanged.dirty, false);

    // Append a new assistant conclusion and verify incremental tail picks it up
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: 'message',
        timestamp: '2026-10-26T10:01:00Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed retry backoff and verified all tests pass.' }] },
      }) + '\n',
      'utf8'
    );
    const second = indexFileIncremental(file, first.record);
    assert.equal(second.dirty, true);
    assert.equal(second.record.turns.length, 4);
    assert.match(second.record.card.lastAssistant, /Fixed retry backoff/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createTabIndex should search across live, stopped, and archived tabs and support grep/around', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-idx-full-'));
  try {
    const indexDir = path.join(root, 'index');
    const snapshotsDir = path.join(root, 'snapshots');
    fs.mkdirSync(snapshotsDir);

    const file1 = path.join(root, 't1.jsonl');
    const file2 = path.join(root, 't2.jsonl');
    const archivedFile = path.join(root, 'archived.jsonl');

    fs.writeFileSync(
      file1,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-10-26T09:00:00Z', message: { role: 'user', content: 'Fix pagination cursor bug in orders API' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-10-26T09:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Patched cursor encoding for empty pages.' }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-10-26T09:05:00Z', message: { role: 'user', content: 'Now check rate limiter edge case' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-10-26T09:06:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Rate limiter burst cap verified.' }] } }),
      ].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      file2,
      JSON.stringify({ type: 'message', timestamp: '2026-10-26T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Discuss thread https://chat.example/p1797432628 about billing retries' }] } }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      archivedFile,
      JSON.stringify({ type: 'message', timestamp: '2026-10-20T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Legacy OAuth migration notes' }] } }) + '\n',
      'utf8'
    );

    // Snapshot with a stopped tab (t2) and a closed/archived tab (tg_arch)
    fs.writeFileSync(
      path.join(snapshotsDir, '2026-10-26T12-00-00-000Z-daily.json'),
      JSON.stringify({
        version: 1,
        takenAt: '2026-10-26T12:00:00.000Z',
        trigger: 'daily',
        agentCount: 2,
        repos: [
          {
            id: 'r1',
            name: 'acme-api',
            cwd: '/repo/acme-api',
            sessions: [
              { id: 's2', slug: 'tg_t2', name: 'Billing retries', cwd: '/repo/acme-api', agent: { kind: 'pi', sessionId: 'p2', sessionFile: file2, cwd: '/repo/acme-api', flags: [] } },
              { id: 'sa', slug: 'tg_arch', name: 'Old OAuth work', cwd: '/repo/acme-api', agent: { kind: 'pi', sessionId: 'pa', sessionFile: archivedFile, cwd: '/repo/acme-api', flags: [] } },
            ],
          },
        ],
      })
    );

    const idx = createTabIndex({ indexDir, snapshotsDir });

    // Recover stopped tab's agent from snapshot
    assert.equal(idx.fallbackAgentForSlug('tg_t2')?.sessionFile, file2);

    // Build entries for search (including archived)
    const archived = idx.archivedTabsForScope({ id: 'r1', cwd: '/repo/acme-api' }, new Set(['tg_t1', 'tg_t2']));
    assert.equal(archived.length, 1);
    assert.equal(archived[0].slug, 'tg_arch');

    const entries = [
      { tab: { index: 1, id: 's1', slug: 'tg_t1', name: 'Orders API', state: 'idle', agent: { kind: 'claude' }, tags: [], work: { tickets: [], prs: [] }, cwd: '/repo/acme-api' }, record: idx.getIndex(file1).record },
      { tab: { index: 2, id: 's2', slug: 'tg_t2', name: 'Billing retries', state: 'stopped', agent: { kind: 'pi' }, tags: [], work: { tickets: [], prs: [] }, cwd: '/repo/acme-api' }, record: idx.getIndex(file2).record },
      { tab: archived[0], record: idx.getIndex(archivedFile).record },
    ];

    // URL timestamp search hits stopped tab #2
    const urlSearch = idx.searchTabs(entries, { query: '1797432628' });
    assert.equal(urlSearch.totalMatches, 1);
    assert.equal(urlSearch.results[0].tab.slug, 'tg_t2');
    assert.equal(urlSearch.results[0].metaHits.some((h) => h.includes('1797432628')), true);

    // Regex OR search matches both orders & OAuth archived tab
    const regexSearch = idx.searchTabs(entries, { query: 'cursor encoding|OAuth migration', regex: true });
    assert.equal(regexSearch.totalMatches, 2);

    // Grep + readAround inside t1
    const grepped = idx.grepTab(file1, { pattern: 'cursor encoding', context: 1 });
    assert.equal(grepped.totalMatches, 1);
    assert.equal(grepped.turns.some((t) => t.turnIndex === 2 && t.matched), true);
    assert.equal(grepped.turns.length, 3, 'matched turn #2 plus 1 turn before and after');

    const around = idx.readAround(file1, { around: 3, radius: 1 });
    assert.deepEqual(around.turns.map((t) => t.turnIndex), [2, 3, 4]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
