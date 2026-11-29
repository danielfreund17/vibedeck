/**
 * VibeDeck companion extension for pi.
 *
 * Emits contextual terminal titles plus hidden VibeDeck metadata so VibeDeck can
 * auto-name the vertical session tab, follow pi's current cwd after /resume, and
 * flag the tab when pi finishes or asks you something while you're elsewhere.
 * Manual VibeDeck renames still win because VibeDeck treats user-provided tab
 * names as a hard override.
 */

import { Buffer } from 'node:buffer';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const GENERIC_PROMPTS = new Set([
  'do it',
  'go',
  'yes',
  'yep',
  'ok',
  'okay',
  'continue',
  'proceed',
  'ship it',
  'implement it',
]);

function cleanupPrompt(prompt: string): string {
  return prompt
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('/') && !line.startsWith('```'))
    ?.replace(/https?:\/\/\S+/g, '')
    .replace(/\/var\/folders\/\S+/g, '')
    .replace(/^(can you|could you|please|pls|i want you to|let'?s|we need to|help me)\s+/i, '')
    .replace(/[.!?]+$/g, '')
    .trim() ?? '';
}

function toTitle(prompt: string): string | null {
  const cleaned = cleanupPrompt(prompt);
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  if (GENERIC_PROMPTS.has(lower) || lower.length < 8) return null;

  const prMatch = cleaned.match(/\b(?:pr|pull request)\s*#?(\d+)\b/i);
  if (prMatch) return `PR #${prMatch[1]}`;

  const ticketMatch = cleaned.match(/\b(t\d{5,}|CONVO\d[\d_-]*)\b/i);
  const words = cleaned
    .replace(/[^\p{L}\p{N}#/_-]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((word) => !/^(the|a|an|to|for|with|this|that|and|or|of|in|on)$/i.test(word));

  const picked = words.slice(0, 5).join(' ');
  if (!picked) return ticketMatch?.[1] ?? null;

  const title = picked.charAt(0).toUpperCase() + picked.slice(1);
  return title.length > 42 ? `${title.slice(0, 41)}…` : title;
}

function encodeMetadata(metadata: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(metadata), 'utf8').toString('base64url');
}

function fallbackTitle(ctx: ExtensionContext): string {
  return basename(ctx.cwd) || 'session';
}

// Register this pi process's open conversation so VibeDeck snapshots can
// re-launch it later (`pi --session <id>`). Only inside a VibeDeck tab.
function registryFile(): string | null {
  if (!process.env.VIBEDECK_SESSION_SLUG) return null;
  const dir = process.env.VIBEDECK_AGENTS_DIR || join(homedir(), 'Library/Application Support/vibedeck/agent-registry');
  return join(dir, `pi-${process.pid}.json`);
}

function registerSession(ctx: ExtensionContext): void {
  const file = registryFile();
  if (!file) return;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const entry = {
      pid: process.pid,
      slug: process.env.VIBEDECK_SESSION_SLUG,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile() ?? null,
      cwd: ctx.cwd,
      argv: process.argv.slice(2),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(`${file}.tmp`, JSON.stringify(entry), 'utf8');
    renameSync(`${file}.tmp`, file);
  } catch {
    // Best effort: a missed registration only means this tab isn't snapshotted.
  }
}

function unregisterSession(): void {
  const file = registryFile();
  if (file) rmSync(file, { force: true });
}

// What pi is doing, for VibeDeck's "needs attention" highlight.
type AgentState = 'idle' | 'working' | 'waiting';
let agentState: AgentState = 'idle';
let lastTitle: string | null = null;

function emitVibeDeckTitle(ctx: ExtensionContext, title: string): void {
  lastTitle = title;
  const metadata = encodeMetadata({ source: 'pi', cwd: ctx.cwd, title, state: agentState });
  ctx.ui.setTitle(`pi · ${title} ⟦vd:${metadata}⟧`);
}

export default function (pi: ExtensionAPI) {
  let generated = false;
  let running = false;

  const setAgentState = (ctx: ExtensionContext, next: AgentState) => {
    if (next === agentState) return;
    agentState = next;
    emitVibeDeckTitle(ctx, lastTitle || pi.getSessionName() || fallbackTitle(ctx));
  };

  pi.on('agent_start', async (_event, ctx) => {
    running = true;
    setAgentState(ctx, 'working');
  });

  // Final: no retry, compaction or queued message will follow.
  pi.on('agent_settled', async (_event, ctx) => {
    running = false;
    setAgentState(ctx, 'idle');
  });

  // A question / confirmation dialog is waiting for you.
  pi.on('ui_prompt_start', async (_event, ctx) => {
    setAgentState(ctx, 'waiting');
  });

  pi.on('ui_prompt_end', async (_event, ctx) => {
    setAgentState(ctx, running ? 'working' : 'idle');
  });

  pi.on('session_start', async (_event, ctx) => {
    registerSession(ctx);
    running = false;
    agentState = 'idle';
    emitVibeDeckTitle(ctx, pi.getSessionName() || fallbackTitle(ctx));
  });

  pi.on('session_shutdown', async (event) => {
    // reload/new/resume/fork are followed by session_start, which re-registers.
    if (event.reason === 'quit') unregisterSession();
  });

  pi.on('session_info_changed', async (event, ctx) => {
    emitVibeDeckTitle(ctx, event.name || fallbackTitle(ctx));
  });

  pi.on('before_agent_start', async (event, ctx) => {
    registerSession(ctx); // cheap; keeps the registry right after /resume, /new, /fork
    if (generated) {
      emitVibeDeckTitle(ctx, pi.getSessionName() || fallbackTitle(ctx));
      return;
    }

    const title = toTitle(event.prompt);
    if (!title) {
      emitVibeDeckTitle(ctx, pi.getSessionName() || fallbackTitle(ctx));
      return;
    }

    generated = true;
    if (!pi.getSessionName()) pi.setSessionName(title);
    emitVibeDeckTitle(ctx, title);
  });
}
