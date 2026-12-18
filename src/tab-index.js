'use strict';

// Incremental, zero-LLM transcript indexer and search engine for VibeDeck's
// per-scope Orchestrator.
//
// Raw pi / Claude Code `.jsonl` transcripts are dominated by tool outputs and
// base64 attachments (often 50-100x larger than the actual conversation).
// This module incrementally tails each tab's transcript from a saved byte
// offset, strips tool-output bloat, and maintains:
//   - a compact deterministic card (goal, recent asks, latest conclusion, URLs,
//     edited files, turn count, timestamps) for `vibedeck-ctl brief`
//   - a stripped turn log for millisecond full-history `vibedeck-ctl search`
//     and `vibedeck-ctl read --grep / --around`.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const snap = require('./snapshot');

const INDEX_VERSION = 1;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_LINE_PARSE_BYTES = 8 * 1024 * 1024;
const MAX_TURN_TEXT_CHARS = 4000;
const MAX_URLS = 50;
const MAX_FILES = 25;
const MAX_RECENT_PROMPTS = 3;

const TRIVIAL_PROMPT_RE = /^(?:ok|okay|k|y|yes|yep|yeah|no|nope|go|do it|proceed|continue|ship it|looks good|lgtm|thanks|thx|done|approved|\/\S+)$/i;
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;

function cacheKeyForFile(filePath) {
  return crypto.createHash('sha256').update(String(filePath)).digest('hex').slice(0, 16);
}

function truncate(text, max) {
  const s = String(text || '').trim();
  if (!max || s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

// Turn markdown-heavy agent prose into a compact single-paragraph excerpt.
function cleanExcerpt(text, max = 280) {
  const s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(s, max);
}

function isTrivialPrompt(text) {
  const cleaned = String(text || '').trim();
  if (cleaned.length < 8) return true;
  return TRIVIAL_PROMPT_RE.test(cleaned);
}

function extractUrls(text) {
  if (!text) return [];
  const out = [];
  for (const raw of String(text).match(URL_RE) || []) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    if (cleaned.length >= 10) out.push(cleaned);
  }
  return out;
}

function pushUniqueCapped(list, items, max) {
  for (const item of items) {
    if (!item) continue;
    const idx = list.indexOf(item);
    if (idx >= 0) list.splice(idx, 1);
    list.push(item);
  }
  if (list.length > max) list.splice(0, list.length - max);
}

function shortFilePath(rawPath) {
  const p = String(rawPath || '').trim();
  if (!p) return null;
  const parts = p.split('/').filter(Boolean);
  if (parts.length <= 2) return p;
  return parts.slice(-2).join('/');
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function extractToolActivity(content) {
  const editedFiles = [];
  const readFiles = [];
  const urls = [];
  let count = 0;
  if (!Array.isArray(content)) return { editedFiles, readFiles, urls, count };
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type !== 'toolCall' && block.type !== 'tool_use') continue;
    count++;
    const name = String(block.name || '').toLowerCase();
    const input = block.type === 'toolCall' ? block.arguments : block.input;
    if (!input || typeof input !== 'object') continue;

    const fp = input.file_path || input.path;
    if (typeof fp === 'string' && fp.trim()) {
      const short = shortFilePath(fp);
      if (name === 'edit' || name === 'write' || name === 'multiedit' || name === 'notebookedit') {
        editedFiles.push(short);
      } else if (name === 'read') {
        readFiles.push(short);
      }
    }
    for (const key of ['url', 'command', 'cmd', 'query', 'link', 'ticketIdOrUrl']) {
      if (typeof input[key] === 'string') urls.push(...extractUrls(input[key]));
    }
  }
  return { editedFiles, readFiles, urls, count };
}

function emptyRecord(filePath) {
  return {
    version: INDEX_VERSION,
    filePath,
    size: 0,
    mtimeMs: 0,
    offset: 0,
    partial: '',
    card: {
      goal: null,
      firstUserPrompt: null,
      recentUserPrompts: [],
      lastAssistant: null,
      turnCount: 0,
      toolCallCount: 0,
      firstMessageAt: null,
      lastMessageAt: null,
      urls: [],
      editedFiles: [],
      readFiles: [],
    },
    turns: [], // [{ i, r: 'u'|'a', ts, t }]
  };
}

function processLine(record, line) {
  if (!line || line[0] !== '{') return;
  // Fast pre-filter before JSON.parse: skip bulky tool-result records.
  if (line.includes('"role":"toolResult"')) return;
  if (line.includes('"type":"tool_result"') && !line.includes('"type":"text"')) return;
  if (line.length > MAX_LINE_PARSE_BYTES) return;

  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (!entry || typeof entry !== 'object') return;

  let role = null;
  let content = null;
  const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;

  if (entry.type === 'message' && entry.message && typeof entry.message === 'object') {
    role = entry.message.role;
    content = entry.message.content;
  } else if ((entry.type === 'user' || entry.type === 'assistant') && entry.message && typeof entry.message === 'object') {
    role = entry.message.role || entry.type;
    content = entry.message.content;
  } else {
    return;
  }

  if (role !== 'user' && role !== 'assistant') return;
  if (role === 'user' && Array.isArray(content) && content.every((b) => b && b.type === 'tool_result')) return;

  const text = extractTextFromContent(content);
  const card = record.card;

  if (ts) {
    if (!card.firstMessageAt) card.firstMessageAt = ts;
    card.lastMessageAt = ts;
  }

  if (role === 'assistant') {
    const act = extractToolActivity(content);
    card.toolCallCount += act.count;
    pushUniqueCapped(card.editedFiles, act.editedFiles, MAX_FILES);
    pushUniqueCapped(card.readFiles, act.readFiles, MAX_FILES);
    pushUniqueCapped(card.urls, act.urls, MAX_URLS);
  }

  if (!text) return;

  pushUniqueCapped(card.urls, extractUrls(text), MAX_URLS);
  const turnIndex = record.turns.length + 1;
  record.turns.push({
    i: turnIndex,
    r: role === 'user' ? 'u' : 'a',
    ts,
    t: truncate(text, MAX_TURN_TEXT_CHARS),
  });
  card.turnCount = turnIndex;

  if (role === 'user') {
    const excerpt = cleanExcerpt(text, 240);
    if (!card.firstUserPrompt && excerpt) card.firstUserPrompt = excerpt;
    if (!card.goal && !isTrivialPrompt(text)) card.goal = excerpt;
    if (!isTrivialPrompt(text)) {
      const shortAsk = cleanExcerpt(text, 160);
      card.recentUserPrompts.push(shortAsk);
      if (card.recentUserPrompts.length > MAX_RECENT_PROMPTS) {
        card.recentUserPrompts.splice(0, card.recentUserPrompts.length - MAX_RECENT_PROMPTS);
      }
    }
  } else {
    const excerpt = cleanExcerpt(text, 320);
    if (excerpt) card.lastAssistant = excerpt;
  }
}

// Incrementally advance an index record from `existing.offset` to EOF.
function indexFileIncremental(filePath, existing = null) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    return { record: existing || emptyRecord(filePath), dirty: false, error: error.code === 'ENOENT' ? 'transcript file not found' : error.message };
  }

  if (
    existing &&
    existing.version === INDEX_VERSION &&
    existing.filePath === filePath &&
    existing.size === stat.size &&
    existing.mtimeMs === stat.mtimeMs
  ) {
    return { record: existing, dirty: false, error: null };
  }

  let record =
    existing && existing.version === INDEX_VERSION && existing.filePath === filePath && stat.size >= existing.offset
      ? existing
      : emptyRecord(filePath);

  if (stat.size > record.offset) {
    const fd = fs.openSync(filePath, 'r');
    try {
      while (record.offset < stat.size) {
        const len = Math.min(CHUNK_BYTES, stat.size - record.offset);
        const buf = Buffer.alloc(len);
        const bytesRead = fs.readSync(fd, buf, 0, len, record.offset);
        if (bytesRead <= 0) break;
        record.offset += bytesRead;
        const text = record.partial + buf.toString('utf8', 0, bytesRead);
        const lines = text.split('\n');
        record.partial = lines.pop() || '';
        for (const line of lines) processLine(record, line);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  record.size = stat.size;
  record.mtimeMs = stat.mtimeMs;
  if (!record.card.goal && record.card.firstUserPrompt) {
    record.card.goal = record.card.firstUserPrompt;
  }
  return { record, dirty: true, error: null };
}

// Parse a free-form search query into tokens (respecting "quoted phrases").
function tokenizeQuery(query) {
  const tokens = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(query || '')))) {
    const tok = (m[1] || m[2] || '').trim().toLowerCase();
    if (tok) tokens.push(tok);
  }
  return tokens;
}

function buildSnippet(text, matchIndex, matchLen, radius = 110) {
  const flat = String(text || '').replace(/\s+/g, ' ');
  const start = Math.max(0, matchIndex - radius);
  const end = Math.min(flat.length, matchIndex + matchLen + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

function matchText(text, { regex, tokens }) {
  const s = String(text || '');
  if (!s) return null;
  if (regex) {
    const m = regex.exec(s);
    if (!m) return null;
    return { matchedCount: 1, allMatched: true, index: m.index, length: m[0].length };
  }
  const lower = s.toLowerCase();
  let matchedCount = 0;
  let firstIdx = -1;
  let firstLen = 0;
  for (const tok of tokens) {
    const idx = lower.indexOf(tok);
    if (idx >= 0) {
      matchedCount++;
      if (firstIdx < 0 || idx < firstIdx) {
        firstIdx = idx;
        firstLen = tok.length;
      }
    }
  }
  if (matchedCount === 0) return null;
  return { matchedCount, allMatched: matchedCount === tokens.length, index: firstIdx, length: firstLen };
}

// Search across a list of tab descriptors:
//   entries: [{ tab, record }] where tab has { index, id, slug, name, state, agent, tags, work, archived, cwd }
function searchIndexedTabs(entries, { query, regex = false, limit = 10, maxSnippetsPerTab = 3 } = {}) {
  const raw = String(query || '').trim();
  if (!raw) return { error: 'search query cannot be empty' };

  let compiledRegex = null;
  let tokens = [];
  if (regex) {
    try {
      compiledRegex = new RegExp(raw, 'i');
    } catch (err) {
      return { error: `invalid regex: ${err.message}` };
    }
  } else {
    tokens = tokenizeQuery(raw);
    if (!tokens.length) return { error: 'search query cannot be empty' };
  }

  const matcher = { regex: compiledRegex, tokens };
  const results = [];

  for (const { tab, record } of entries) {
    const metaHits = [];
    const seenTokens = new Set();
    let score = 0;

    const checkMeta = (label, value, weight) => {
      if (!value) return;
      const hit = matchText(value, matcher);
      if (!hit) return;
      if (compiledRegex) {
        score += weight;
        metaHits.push(`${label}: ${truncate(value, 120)}`);
      } else {
        const lower = String(value).toLowerCase();
        for (const tok of tokens) if (lower.includes(tok)) seenTokens.add(tok);
        score += weight * (hit.allMatched ? 1.5 : hit.matchedCount / tokens.length);
        metaHits.push(`${label}: ${truncate(value, 120)}`);
      }
    };

    checkMeta('name', tab.name, 14);
    for (const tag of tab.tags || []) checkMeta('tag', tag, 8);
    for (const t of tab.work?.tickets || []) {
      checkMeta('ticket', [t.label, t.title, t.url].filter(Boolean).join(' '), 16);
    }
    for (const pr of tab.work?.prs || []) {
      checkMeta('pr', [pr.repo && pr.number ? `${pr.repo}#${pr.number}` : '', pr.title, pr.url].filter(Boolean).join(' '), 16);
    }
    for (const u of record?.card?.urls || []) checkMeta('url', u, 15);
    for (const f of record?.card?.editedFiles || []) checkMeta('file', f, 10);

    const turnHits = [];
    const turns = record?.turns || [];
    for (let idx = turns.length - 1; idx >= 0; idx--) {
      const turn = turns[idx];
      const hit = matchText(turn.t, matcher);
      if (!hit) continue;
      if (!compiledRegex) {
        const lower = turn.t.toLowerCase();
        for (const tok of tokens) if (lower.includes(tok)) seenTokens.add(tok);
      }
      const turnScore = hit.allMatched ? 10 : 3 * (hit.matchedCount / tokens.length);
      turnHits.push({
        turnIndex: turn.i,
        role: turn.r === 'u' ? 'user' : 'assistant',
        timestamp: turn.ts,
        score: turnScore,
        excerpt: buildSnippet(turn.t, hit.index, hit.length),
      });
    }

    // For non-regex multi-word queries, require all tokens to appear somewhere in
    // the tab (metadata + conversation); if none match all tokens, skip.
    if (!compiledRegex && seenTokens.size < tokens.length) continue;
    if (compiledRegex && !metaHits.length && !turnHits.length) continue;

    // Combine top turn hits (prefer full-turn matches, then most recent).
    turnHits.sort((a, b) => b.score - a.score || b.turnIndex - a.turnIndex);
    score += turnHits.slice(0, 5).reduce((sum, h) => sum + h.score, 0);
    if (!tab.archived) score += 2; // slight tie-breaker for active/open tabs over archived

    results.push({
      tab: {
        index: tab.index ?? null,
        id: tab.id,
        slug: tab.slug,
        name: tab.name,
        state: tab.state,
        agent: tab.agent ? tab.agent.kind : null,
        tags: tab.tags || [],
        archived: Boolean(tab.archived),
        cwd: tab.cwd,
      },
      score: Math.round(score * 10) / 10,
      metaHits: metaHits.slice(0, 5),
      snippets: turnHits.slice(0, maxSnippetsPerTab).map(({ turnIndex, role, timestamp, excerpt }) => ({
        turnIndex,
        role,
        timestamp,
        excerpt,
      })),
      card: record?.card
        ? {
            goal: record.card.goal,
            lastAssistant: record.card.lastAssistant,
            lastMessageAt: record.card.lastMessageAt,
            turnCount: record.card.turnCount,
          }
        : null,
    });
  }

  results.sort((a, b) => b.score - a.score || String(b.card?.lastMessageAt || '').localeCompare(String(a.card?.lastMessageAt || '')));
  const maxResults = Math.max(1, Math.min(50, Number(limit) || 10));
  return { results: results.slice(0, maxResults), totalMatches: results.length };
}

function grepIndexedTurns(record, { pattern, regex = false, context = 1, limit = 15 } = {}) {
  const raw = String(pattern || '').trim();
  if (!raw) return { error: 'grep pattern cannot be empty' };
  let compiledRegex = null;
  let tokens = [];
  if (regex) {
    try {
      compiledRegex = new RegExp(raw, 'i');
    } catch (err) {
      return { error: `invalid regex: ${err.message}` };
    }
  } else {
    tokens = tokenizeQuery(raw);
    if (!tokens.length) return { error: 'grep pattern cannot be empty' };
  }

  const turns = record?.turns || [];
  const matcher = { regex: compiledRegex, tokens };
  const matchedIndices = [];
  for (let i = 0; i < turns.length; i++) {
    const hit = matchText(turns[i].t, matcher);
    if (hit && hit.allMatched) matchedIndices.push(i);
  }
  const capped = matchedIndices.slice(-Math.max(1, Math.min(50, Number(limit) || 15)));
  const ctx = Math.max(0, Math.min(5, Number(context) || 0));
  const included = new Set();
  for (const idx of capped) {
    for (let j = Math.max(0, idx - ctx); j <= Math.min(turns.length - 1, idx + ctx); j++) included.add(j);
  }
  const out = [...included]
    .sort((a, b) => a - b)
    .map((idx) => ({
      turnIndex: turns[idx].i,
      role: turns[idx].r === 'u' ? 'user' : 'assistant',
      timestamp: turns[idx].ts,
      text: turns[idx].t,
      matched: capped.includes(idx),
    }));
  return { turns: out, totalMatches: matchedIndices.length };
}

function readTurnsAround(record, { around, radius = 4 } = {}) {
  const turns = record?.turns || [];
  const target = Number(around);
  if (!Number.isFinite(target) || target < 1) return { turns: [] };
  const r = Math.max(0, Math.min(20, Number(radius) || 4));
  const start = Math.max(1, target - r);
  const end = target + r;
  return {
    turns: turns
      .filter((t) => t.i >= start && t.i <= end)
      .map((t) => ({
        turnIndex: t.i,
        role: t.r === 'u' ? 'user' : 'assistant',
        timestamp: t.ts,
        text: t.t,
        matched: t.i === target,
      })),
  };
}

// Persistent manager backed by <indexDir>/<sha>.json + snapshot fallback cache.
function createTabIndex({ indexDir, snapshotsDir, log = console }) {
  const mem = new Map(); // filePath -> record
  let snapCache = { key: '', agentBySlug: new Map(), archivedByRepo: new Map() };

  function diskFile(filePath) {
    return path.join(indexDir, `${cacheKeyForFile(filePath)}.json`);
  }

  function loadRecord(filePath) {
    if (mem.has(filePath)) return mem.get(filePath);
    if (!indexDir) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(diskFile(filePath), 'utf8'));
      if (parsed && parsed.version === INDEX_VERSION && parsed.filePath === filePath) {
        mem.set(filePath, parsed);
        return parsed;
      }
    } catch {
      /* cache miss or corrupt */
    }
    return null;
  }

  function saveRecord(record) {
    if (!indexDir) return;
    try {
      fs.mkdirSync(indexDir, { recursive: true });
      const file = diskFile(record.filePath);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(record), 'utf8');
      fs.renameSync(`${file}.tmp`, file);
    } catch (error) {
      log.warn?.(`[vibedeck] tab-index save failed: ${error.message}`);
    }
  }

  function getIndex(filePath) {
    if (!filePath) return { record: null, error: 'no transcript file' };
    const existing = loadRecord(filePath);
    const { record, dirty, error } = indexFileIncremental(filePath, existing);
    if (!error) {
      mem.set(filePath, record);
      if (dirty) saveRecord(record);
    }
    return { record: error ? null : record, error };
  }

  // Scan snapshots newest-first to recover the last known agent for stopped tabs
  // (and archived/closed tabs for `search --archived`). Cached by directory listing.
  function loadSnapshotHistory() {
    if (!snapshotsDir) return snapCache;
    let names;
    try {
      names = snap.sortSnapshotNames(fs.readdirSync(snapshotsDir)).map((e) => e.name);
    } catch {
      return snapCache;
    }
    const key = names.join('|');
    if (key === snapCache.key) return snapCache;

    const agentBySlug = new Map();
    const archivedByRepo = new Map(); // repoId|cwd -> Map(slug -> session)
    // Walk up to the 20 newest snapshots (covers ~2 weeks of daily + recent quit/manual).
    for (const name of names.slice(0, 20)) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join(snapshotsDir, name), 'utf8'));
      } catch {
        continue;
      }
      for (const repo of data?.repos || []) {
        for (const s of repo.sessions || []) {
          if (s.agent && !agentBySlug.has(s.slug)) {
            agentBySlug.set(s.slug, { ...s.agent, fromSnapshot: name });
          }
          if (s.agent) {
            const keys = [repo.id, repo.cwd].filter(Boolean);
            for (const k of keys) {
              if (!archivedByRepo.has(k)) archivedByRepo.set(k, new Map());
              const m = archivedByRepo.get(k);
              if (!m.has(s.slug)) {
                m.set(s.slug, {
                  id: s.id,
                  slug: s.slug,
                  name: s.name,
                  tags: Array.isArray(s.tags) ? s.tags : [],
                  cwd: s.cwd || repo.cwd,
                  agent: s.agent,
                  snapshotAt: data.takenAt || null,
                });
              }
            }
          }
        }
      }
    }
    snapCache = { key, agentBySlug, archivedByRepo };
    return snapCache;
  }

  function fallbackAgentForSlug(slug) {
    return loadSnapshotHistory().agentBySlug.get(slug) || null;
  }

  function archivedTabsForScope(scope, currentSlugs) {
    const hist = loadSnapshotHistory();
    const seen = new Set(currentSlugs || []);
    const out = [];
    for (const k of [scope.id, scope.cwd]) {
      const m = hist.archivedByRepo.get(k);
      if (!m) continue;
      for (const [slug, sess] of m.entries()) {
        if (seen.has(slug)) continue;
        seen.add(slug);
        out.push({
          ...sess,
          index: null,
          state: 'archived',
          archived: true,
          work: { tickets: [], prs: [] },
        });
      }
    }
    return out;
  }

  return {
    getIndex,
    fallbackAgentForSlug,
    archivedTabsForScope,
    searchTabs: searchIndexedTabs,
    grepTab: (filePath, opts) => {
      const { record, error } = getIndex(filePath);
      if (error || !record) return { error: error || 'no transcript', turns: [] };
      return grepIndexedTurns(record, opts);
    },
    readAround: (filePath, opts) => {
      const { record, error } = getIndex(filePath);
      if (error || !record) return { error: error || 'no transcript', turns: [] };
      return readTurnsAround(record, opts);
    },
  };
}

module.exports = {
  INDEX_VERSION,
  cleanExcerpt,
  isTrivialPrompt,
  extractUrls,
  indexFileIncremental,
  tokenizeQuery,
  searchIndexedTabs,
  grepIndexedTurns,
  readTurnsAround,
  createTabIndex,
};
