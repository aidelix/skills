#!/usr/bin/env node
// Reports what a Claude Code session used to Aidelix (AIT-1071).
//
// Run by the plugin's Stop hook. It reads the session's own transcript and
// its subagents' logs on this machine, finds each Aidelix work session the
// agent opened with claim_ticket, and gives every assistant turn after a
// claim to the work session claimed last in that log before the turn, falling
// back to the main log while a subagent has no claim. For each work session it
// sends only numbers to `POST /v1/sessions/:id/usage`: per model, the input,
// output, cache-read and cache-write token counts. Never a prompt, a reply,
// code, a path or the transcript. Aidelix prices them for estimates and
// never bills them.
//
// The report id is a hash of the Claude Code session and the Aidelix work
// session. Each stop updates the same row when all known logs can be read.
// A fork keeps the copied claims for attribution and reports only its own turns.
//
// It fails open and stays quiet: no key, an unreadable transcript, a refused
// or failed request, all end the hook with nothing said. Each request times
// out after a few seconds. AIDELIX_REPORT_USAGE=0 turns it off.
//
// No dependencies: it runs on Node 18 or later.

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './bridge.mjs';

const TIMEOUT_MS = 5_000;
/** The most models one report may name, as the API takes. */
const MAX_MODELS = 16;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parse(line) {
  try {
    const entry = JSON.parse(line);
    return typeof entry === 'object' && entry !== null ? entry : null;
  } catch {
    return null;
  }
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/** The text of a tool result block, whether a string or text parts. */
function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

/**
 * Each successful claim in transcript order, including repeat claims:
 * `{ sessionId, at }`, where `at` is when the claim_ticket answer came
 * back.
 */
export function claims(transcript) {
  const pending = new Set();
  const found = [];
  for (const line of transcript.split('\n')) {
    if (!line.includes('claim_ticket') && pending.size === 0) continue;
    const entry = parse(line);
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block?.type === 'tool_use' &&
        /(^|__)claim_ticket$/.test(String(block.name)) &&
        typeof block.id === 'string'
      ) {
        pending.add(block.id);
        continue;
      }
      if (block?.type !== 'tool_result' || !pending.has(block.tool_use_id)) {
        continue;
      }
      pending.delete(block.tool_use_id);
      if (block.is_error) continue;
      const session = parse(resultText(block.content));
      const at = Date.parse(String(entry.timestamp));
      const id = session?.id;
      if (typeof id !== 'string' || !UUID.test(id) || Number.isNaN(at)) {
        continue;
      }
      const sessionId = id.toLowerCase();
      found.push({ sessionId, at });
    }
  }
  return found;
}

/** One assistant turn of a log line, or null. */
function turnOf(line) {
  if (!line.includes('"assistant"')) return null;
  const entry = parse(line);
  if (entry?.type !== 'assistant' || entry.forkedFrom?.sessionId) return null;
  const message = entry.message;
  const model = message?.model;
  const usage = message?.usage;
  // `<synthetic>` marks a reply Claude Code wrote itself, with no model call.
  if (typeof model !== 'string' || !model || model.startsWith('<')) {
    return null;
  }
  if (typeof usage !== 'object' || usage === null) return null;
  const at = Date.parse(String(entry.timestamp));
  if (Number.isNaN(at)) return null;
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const oneHour = Math.min(
    count(usage.cache_creation?.ephemeral_1h_input_tokens),
    cacheWrite,
  );
  const id =
    typeof message.id === 'string'
      ? message.id
      : typeof entry.requestId === 'string'
        ? entry.requestId
        : null;
  return {
    id,
    model,
    at,
    tokens: {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: oneHour,
    },
  };
}

/**
 * Each work session's token totals by model, from the logs: a turn belongs
 * to the session claimed last before it in its own log, or the main log's
 * active session if there is no local claim. A reply Claude Code wrote over
 * several lines counts once, by its message id.
 */
export function usageBySession(logs, forkStartedAt = 0) {
  const claimsByLog = logs.map((log) =>
    claims(log).sort((a, b) => a.at - b.at),
  );
  const mainClaims = claimsByLog[0] ?? [];
  const firstClaimAt = new Map();
  for (const logClaims of claimsByLog) {
    for (const { sessionId, at } of logClaims) {
      firstClaimAt.set(
        sessionId,
        Math.min(at, firstClaimAt.get(sessionId) ?? at),
      );
    }
  }
  const byId = new Map();
  const anonymous = [];
  for (const [index, log] of logs.entries()) {
    const logClaims = claimsByLog[index];
    // A helper falls back to the main claim active when it was launched, so a
    // later switch of ticket in the main conversation does not move its work.
    let launchedAt = Infinity;
    if (index > 0) {
      for (const line of log.split('\n')) {
        const at = Date.parse(String(parse(line)?.timestamp));
        if (!Number.isNaN(at)) {
          launchedAt = at;
          break;
        }
      }
    }
    for (const line of log.split('\n')) {
      const turn = turnOf(line);
      if (!turn || turn.at < forkStartedAt) continue;
      const precedesTurn = (claim) => claim.at <= turn.at;
      const claim =
        logClaims.findLast(precedesTurn) ??
        mainClaims.findLast(
          (c) => c.at <= turn.at && (index === 0 || c.at <= launchedAt),
        );
      if (!claim) continue;
      turn.sessionId = claim.sessionId;
      if (turn.id === null) {
        anonymous.push(turn);
        continue;
      }
      const seen = byId.get(turn.id);
      if (!seen || turn.tokens.outputTokens >= seen.tokens.outputTokens) {
        byId.set(turn.id, turn);
      }
    }
  }
  const reports = new Map();
  for (const turn of [...byId.values(), ...anonymous]) {
    const { sessionId } = turn;
    let report = reports.get(sessionId);
    if (!report) {
      report = {
        sessionId,
        at: firstClaimAt.get(sessionId),
        models: {},
        lastTurnAt: turn.at,
      };
      reports.set(sessionId, report);
    }
    const sum = (report.models[turn.model] ??= {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    sum.inputTokens += turn.tokens.inputTokens;
    sum.outputTokens += turn.tokens.outputTokens;
    sum.cacheReadTokens += turn.tokens.cacheReadTokens;
    sum.cacheWriteTokens += turn.tokens.cacheWriteTokens;
    if (turn.tokens.cacheWrite1hTokens > 0) {
      sum.cacheWrite1hTokens =
        (sum.cacheWrite1hTokens ?? 0) + turn.tokens.cacheWrite1hTokens;
    }
    report.lastTurnAt = Math.max(report.lastTurnAt, turn.at);
  }
  return [...reports.values()];
}

/** The same id for the same Claude Code session and Aidelix work session. */
export function reportId(claudeSession, sessionId) {
  const digest = createHash('sha256')
    .update(`${claudeSession}\n${sessionId}`)
    .digest('hex');
  return `claude:${digest.slice(0, 40)}`;
}

function logNames(folder) {
  try {
    return readdirSync(folder).filter((name) => name.endsWith('.jsonl'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

/** The transcript and its subagents' logs, or an error if one is missing. */
export function readLogs(transcriptPath, read = readFileSync) {
  const logs = [read(transcriptPath, 'utf8')];
  const folder = join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
  // Remember filenames only, beside the transcript so they survive removal
  // of the entire subagent folder. Never submit a partial cumulative total.
  const ledger = `${transcriptPath}.aidelix-usage-logs`;
  const names = logNames(folder);
  const known = new Set(logNames(ledger));
  const allNames = [...new Set([...names, ...known])].sort();
  for (const name of allNames) {
    try {
      logs.push(read(join(folder, name), 'utf8'));
    } catch (error) {
      if (names.includes(name)) throw error;
      // A helper log that was deleted for good: keep reporting, but not the
      // sessions that could include it (those claimed before it was noticed).
      logs.push('');
      let seen = Date.now();
      try {
        seen = statSync(join(ledger, name)).birthtimeMs || seen;
      } catch {
        // The ledger entry is gone too: treat the helper as noticed now.
      }
      logs.missingSince = Math.max(logs.missingSince ?? 0, seen);
    }
  }
  if (names.length > 0) {
    mkdirSync(ledger, { recursive: true, mode: 0o700 });
    for (const name of names) {
      if (!known.has(name)) {
        mkdirSync(join(ledger, name), { recursive: true, mode: 0o700 });
      }
    }
  }
  return logs;
}

function forkStartPath(transcriptPath) {
  return `${transcriptPath}.aidelix-fork-start`;
}

function readForkStart(transcriptPath) {
  try {
    const at = Number(readFileSync(forkStartPath(transcriptPath), 'utf8'));
    return Number.isSafeInteger(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

function recordForkStart(path, at) {
  try {
    writeFileSync(forkStartPath(path), String(at), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch {
    // An existing boundary or an unavailable transcript directory is harmless.
  }
}

// Older Claude Code versions can copy history without marking the turns
// or notifying SessionStart for the new transcript. Only a turn that
// predates this file and also exists in an older transcript proves a copy.
function inferForkStart(path, transcript) {
  try {
    const birth = statSync(path).birthtimeMs;
    if (birth <= 0) return 0;
    const turnKey = ({ id, at }) => JSON.stringify([id, at]);
    const candidates = new Set();
    for (const line of transcript.split('\n')) {
      const turn = turnOf(line);
      if (turn?.id && turn.at < birth) candidates.add(turnKey(turn));
    }
    if (candidates.size === 0) return 0;

    const dir = dirname(path);
    let boundary = 0;
    for (const name of logNames(dir)) {
      if (name === basename(path)) continue;
      const other = join(dir, name);
      try {
        const stat = statSync(other);
        if (!stat.isFile() || stat.birthtimeMs >= birth) continue;
        for (const line of readFileSync(other, 'utf8').split('\n')) {
          const turn = turnOf(line);
          if (turn?.id && candidates.has(turnKey(turn))) {
            boundary = Math.max(boundary, turn.at + 1);
          }
        }
      } catch {
        // A neighboring transcript might have been removed or be unreadable.
      }
    }
    // The original may already be gone: copied turns that predate this file
    // are still a copy, so the newest of them bounds the inherited history.
    if (boundary === 0) {
      for (const key of candidates) {
        boundary = Math.max(boundary, JSON.parse(key)[1] + 1);
      }
    }
    if (boundary > 0) recordForkStart(path, boundary);
    return boundary;
  } catch {
    return 0;
  }
}

/**
 * Sends each work session's report. Returns how many were sent; never
 * throws for a request that fails.
 */
export async function reportUsage({
  input,
  env,
  fetch,
  readLogs: read = readLogs,
}) {
  if (env.AIDELIX_REPORT_USAGE?.trim() === '0') return 0;
  const { endpoint, key } = config(env);
  if (!key || !input?.transcript_path) return 0;
  const base = endpoint.replace(/\/v1\/mcp$/, '');
  let logs;
  try {
    logs = read(input.transcript_path);
  } catch {
    return 0;
  }
  const claudeSession = basename(String(input.transcript_path), '.jsonl');
  const forkStartedAt =
    readForkStart(input.transcript_path) ||
    inferForkStart(input.transcript_path, logs[0]);
  // Start each request before waiting so timeouts overlap within the hook budget.
  const results = await Promise.all(
    usageBySession(logs, forkStartedAt).map(async (report) => {
      // A deleted helper log makes totals for older sessions incomplete.
      if (logs.missingSince && report.at <= logs.missingSince) return false;
      const names = Object.keys(report.models);
      if (names.length === 0 || names.length > MAX_MODELS) return false;
      try {
        const res = await fetch(
          `${base}/v1/sessions/${report.sessionId}/usage`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              reportId: reportId(claudeSession, report.sessionId),
              source: 'claude_hook',
              models: report.models,
              durationMs: Math.min(
                2_147_483_647,
                Math.max(
                  0,
                  report.lastTurnAt - Math.max(report.at, forkStartedAt),
                ),
              ),
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
        return res.ok;
      } catch {
        // Fail open: the next stop sends the same totals again.
        return false;
      }
    }),
  );
  return results.filter(Boolean).length;
}

// Run as a program with the hook event's JSON on stdin.
const main = process.argv[1] && pathToFileURL(realpathSync(process.argv[1]));
if (main && import.meta.url === main.href) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (raw += chunk));
  process.stdin.on('end', async () => {
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return;
    }
    if (input?.hook_event_name === 'SessionStart') {
      const path = input.transcript_path;
      if (input.source === 'fork' && typeof path === 'string' && path) {
        recordForkStart(path, Date.now());
      }
      return;
    }
    await reportUsage({
      input,
      env: process.env,
      fetch: globalThis.fetch,
    });
  });
}
