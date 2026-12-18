'use strict';

// Transcript & terminal-tail reading for VibeDeck's scope orchestrator.
// Supports both pi and Claude Code `.jsonl` session transcripts, plus a clean
// ANSI-stripped PTY ring buffer for shells or interactive prompts.

const fs = require('fs');

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_TEXT = 2000;
const DEFAULT_RING_BYTES = 32 * 1024;

// Strip ANSI CSI, OSC, DCS and single-char escapes for readable terminal text.
function stripAnsi(raw) {
  return String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC (titles, cwd, links)
    .replace(/\x1bP[^\x1b]*\x1b\\/g, '') // DCS
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[@-Z\\-_]/g, '') // 2-byte ESC sequences
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// Fixed-capacity rolling text buffer per live PTY.
function createRingBuffer(maxBytes = DEFAULT_RING_BYTES) {
  let buf = '';
  return {
    append(chunk) {
      if (!chunk) return;
      buf += String(chunk);
      if (buf.length > maxBytes) buf = buf.slice(buf.length - maxBytes);
    },
    raw() {
      return buf;
    },
    tailLines(limit = 40) {
      const n = Math.max(1, Math.min(500, Number(limit) || 40));
      const clean = stripAnsi(buf);
      const lines = clean.split('\n');
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      return lines.slice(-n);
    },
    clear() {
      buf = '';
    },
  };
}

function truncate(text, max) {
  const s = String(text || '').trim();
  if (!max || s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function summarizeToolCall(name, input) {
  const tool = String(name || 'tool');
  if (!input || typeof input !== 'object') return tool;
  const arg =
    input.command ||
    input.cmd ||
    input.path ||
    input.file_path ||
    input.pattern ||
    input.query ||
    input.url ||
    input.description ||
    '';
  if (!arg) return tool;
  const oneLine = String(arg).replace(/\s+/g, ' ').trim();
  return `${tool}: ${truncate(oneLine, 120)}`;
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

function extractToolCalls(content) {
  if (!Array.isArray(content)) return [];
  const tools = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'toolCall') {
      tools.push(summarizeToolCall(block.name, block.arguments));
    } else if (block.type === 'tool_use') {
      tools.push(summarizeToolCall(block.name, block.input));
    }
  }
  return tools;
}

// Parse pi or Claude Code JSONL lines into a uniform list of recent turns.
// Returns [{ role: 'user' | 'assistant', timestamp, text, tools? }].
function parseTranscriptLines(lines, { maxTurns = DEFAULT_MAX_TURNS, includeTools = false, maxTextChars = DEFAULT_MAX_TEXT } = {}) {
  const turns = [];
  for (const raw of lines || []) {
    if (!raw || !raw.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    let role = null;
    let content = null;
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : null;

    // pi format: { type: 'message', message: { role, content } }
    if (entry.type === 'message' && entry.message && typeof entry.message === 'object') {
      role = entry.message.role;
      content = entry.message.content;
    } else if ((entry.type === 'user' || entry.type === 'assistant') && entry.message && typeof entry.message === 'object') {
      // Claude Code format: { type: 'user'|'assistant', message: { role, content } }
      role = entry.message.role || entry.type;
      content = entry.message.content;
    } else {
      continue;
    }

    if (role !== 'user' && role !== 'assistant') continue;
    // Skip Claude user entries that only carry tool_result blocks (no human text).
    if (role === 'user' && Array.isArray(content) && content.every((b) => b && b.type === 'tool_result')) {
      continue;
    }

    const text = truncate(extractTextFromContent(content), maxTextChars);
    const tools = role === 'assistant' ? extractToolCalls(content) : [];
    if (!text && (!includeTools || !tools.length)) continue;

    const turn = { role, timestamp, text };
    if (includeTools && tools.length) turn.tools = tools;
    else if (tools.length) turn.toolCount = tools.length;
    turns.push(turn);
  }

  const limit = Math.max(1, Math.min(100, Number(maxTurns) || DEFAULT_MAX_TURNS));
  return turns.slice(-limit);
}

// Read the tail of a JSONL transcript file without loading multi-MB history.
function readTranscriptTail(filePath, options = {}) {
  if (!filePath) return { turns: [], error: 'no transcript file' };
  const maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    return { turns: [], error: error.code === 'ENOENT' ? 'transcript file not found' : error.message };
  }
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  if (length <= 0) return { turns: [], error: null };

  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.toString('utf8');
  if (start > 0) {
    // Discard the potentially truncated first line when reading mid-file.
    const firstNl = text.indexOf('\n');
    text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
  }
  return { turns: parseTranscriptLines(text.split('\n'), options), error: null };
}

module.exports = {
  stripAnsi,
  createRingBuffer,
  parseTranscriptLines,
  readTranscriptTail,
};
