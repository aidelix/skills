import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claims,
  readLogs,
  reportId,
  reportUsage,
  usageBySession,
} from '../plugins/aidelix/usage-report.mjs';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, statSync: vi.fn(fs.statSync) };
});

// The plugin's usage report (AIT-1071): token counts by model for each
// work session the agent claimed, from the session's own transcript.
const KEY = 'ait_0123456789abcdef_secretsecretsecretsecretsecretsecretsecr';
const ENV = { AIDELIX_URL: 'http://api.test/', AIDELIX_API_KEY: KEY };
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

it('waits for the usage uploader on Stop within a bounded hook timeout', () => {
  const { hooks } = JSON.parse(
    readFileSync(
      new URL('../plugins/aidelix/hooks/hooks.json', import.meta.url),
    ),
  );
  const uploader = hooks.Stop.flatMap(({ hooks }) => hooks).find(
    ({ command }) => command.includes('/usage-report.mjs'),
  );
  expect(uploader).toBeDefined();
  expect(uploader.async ?? false).toBe(false);
  expect(uploader.asyncRewake ?? false).toBe(false);
  expect(uploader.timeout).toBeGreaterThan(0);
  expect(uploader.timeout).toBeLessThanOrEqual(10);
});

const claimUse = (id, ticket, timestamp = '2026-11-23T15:00:00Z') =>
  JSON.stringify({
    type: 'assistant',
    timestamp,
    message: {
      id: `use-${id}`,
      model: 'claude-opus-5-5',
      content: [
        {
          type: 'tool_use',
          id,
          name: 'mcp__plugin_aidelix_aidelix__claim_ticket',
          input: { ticket },
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const claimResult = (id, at, session, extra = {}) =>
  JSON.stringify({
    type: 'user',
    timestamp: at,
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ id: session, ticketId: 'x' }),
            },
          ],
          ...extra,
        },
      ],
    },
  });

const turn = (id, at, model, usage) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: at,
    message: {
      id,
      model,
      content: [{ type: 'text', text: 'secret reply' }],
      usage,
    },
  });

describe('claims', () => {
  it('finds each successful claim, including a return to an earlier session', () => {
    const log = [
      claimUse('c1', 'AIT-1'),
      claimResult('c1', '2026-11-23T15:00:01Z', S1),
      claimUse('c2', 'AIT-2', '2026-11-23T15:59:59Z'),
      claimResult('c2', '2026-11-23T16:00:00Z', S2),
      claimUse('c3', 'AIT-1', '2026-11-23T16:59:59Z'),
      claimResult('c3', '2026-11-23T17:00:00Z', S1),
      claimUse('c4', 'AIT-3'),
      claimResult('c4', '2026-11-23T18:00:00Z', 'not-a-uuid'),
      claimUse('c5', 'AIT-4'),
      claimResult('c5', '2026-11-23T18:00:00Z', S2, { is_error: true }),
      'not json',
    ].join('\n');
    expect(claims(log)).toEqual([
      { sessionId: S1, at: Date.parse('2026-11-23T15:00:01Z') },
      { sessionId: S2, at: Date.parse('2026-11-23T16:00:00Z') },
      { sessionId: S1, at: Date.parse('2026-11-23T17:00:00Z') },
    ]);
  });
});

describe('usageBySession', () => {
  it('gives each turn to the session claimed last before it, once per reply', () => {
    const main = [
      turn('m0', '2026-11-23T14:00:00Z', 'claude-opus-5-5', {
        input_tokens: 999,
        output_tokens: 999,
      }),
      claimUse('c1', 'AIT-1', '2026-11-23T14:59:59Z'),
      claimResult('c1', '2026-11-23T15:00:00Z', S1),
      turn('m1', '2026-11-23T15:10:00Z', 'claude-opus-5-5', {
        input_tokens: 10,
        output_tokens: 1,
        cache_creation_input_tokens: 30,
        cache_creation: { ephemeral_1h_input_tokens: 10 },
      }),
      turn('m1', '2026-11-23T15:10:01Z', 'claude-opus-5-5', {
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 30,
        cache_creation: { ephemeral_1h_input_tokens: 10 },
      }),
      claimUse('c2', 'AIT-2', '2026-11-23T15:59:59Z'),
      claimResult('c2', '2026-11-23T16:00:00Z', S2),
      turn('m2', '2026-11-23T16:30:00Z', 'claude-opus-5-5', {
        input_tokens: 5,
        output_tokens: 5,
        cache_read_input_tokens: 100,
      }),
      turn('syn', '2026-11-23T16:31:00Z', '<synthetic>', { output_tokens: 9 }),
      '{broken',
    ].join('\n');
    const sub = turn('s1', '2026-11-23T15:20:00Z', 'claude-haiku-5-5', {
      input_tokens: 3,
      output_tokens: 4,
    });
    const reports = usageBySession([main, sub]);
    expect(reports).toEqual([
      {
        sessionId: S1,
        at: Date.parse('2026-11-23T15:00:00Z'),
        lastTurnAt: Date.parse('2026-11-23T15:59:59Z'),
        models: {
          'claude-opus-5-5': {
            inputTokens: 11,
            outputTokens: 21,
            cacheReadTokens: 0,
            cacheWriteTokens: 30,
            cacheWrite1hTokens: 10,
          },
          'claude-haiku-5-5': {
            inputTokens: 3,
            outputTokens: 4,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      },
      {
        sessionId: S2,
        at: Date.parse('2026-11-23T16:00:00Z'),
        lastTurnAt: Date.parse('2026-11-23T16:30:00Z'),
        models: {
          'claude-opus-5-5': {
            inputTokens: 5,
            outputTokens: 5,
            cacheReadTokens: 100,
            cacheWriteTokens: 0,
          },
        },
      },
    ]);
  });
});

describe('reportUsage', () => {
  const transcript = [
    claimUse('c1', 'AIT-1'),
    claimResult('c1', '2026-11-23T15:00:00Z', S1),
    turn('m1', '2026-11-23T15:00:10Z', 'claude-opus-5-5', {
      input_tokens: 3,
      output_tokens: 4,
    }),
  ].join('\n');
  const input = {
    session_id: 'claude-1',
    transcript_path: '/home/me/.claude/projects/p/claude-1.jsonl',
  };

  function fakeFetch(status = 201) {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url, init });
      return new Response('{}', { status });
    };
    return { calls, fetch };
  }

  it('posts numbers only, under a stable id, to the session', async () => {
    const { calls, fetch } = fakeFetch();
    const sent = await reportUsage({
      input,
      env: ENV,
      fetch,
      readLogs: () => [transcript],
    });
    expect(sent).toBe(1);
    expect(calls[0].url).toBe(`http://api.test/v1/sessions/${S1}/usage`);
    expect(calls[0].init.headers.authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({
      reportId: reportId('claude-1', S1),
      source: 'claude_hook',
      models: {
        'claude-opus-5-5': {
          inputTokens: 4,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
      durationMs: 10_000,
    });
    const text = calls[0].init.body;
    for (const word of ['secret reply', 'AIT-1', '/home/me', 'claude-1'])
      expect(text).not.toContain(word);
  });

  it.each(['session start', 'transcript metadata'])(
    'reports only new turns in a fork identified by %s',
    async (marker) => {
      const dir = mkdtempSync(join(tmpdir(), 'aidelix-fork-'));
      try {
        const forkPath = join(dir, 'fork.jsonl');
        const forkInput = { session_id: 'fork', transcript_path: forkPath };
        const copied = transcript.split('\n').map((line) =>
          JSON.stringify({
            ...JSON.parse(line),
            sessionId: 'fork',
            ...(marker === 'transcript metadata' && {
              forkedFrom: {
                sessionId: input.session_id,
                messageUuid: 'copied',
              },
            }),
          }),
        );
        if (marker === 'session start') {
          const start = spawnSync(
            process.execPath,
            ['plugins/aidelix/usage-report.mjs'],
            {
              input: JSON.stringify({
                ...forkInput,
                hook_event_name: 'SessionStart',
                source: 'fork',
              }),
              encoding: 'utf8',
            },
          );
          expect(start.status).toBe(0);
        }
        const model = 'claude-opus-5-5';
        const newTurn = turn(
          'new',
          new Date(Date.now() + 1).toISOString(),
          model,
          {
            output_tokens: 7,
          },
        );
        const { calls, fetch } = fakeFetch();
        const send = (input, log) =>
          reportUsage({ input, env: ENV, fetch, readLogs: () => [log] });

        await expect(send(input, transcript)).resolves.toBe(1);
        await expect(send(forkInput, copied.join('\n'))).resolves.toBe(0);
        const fork = [...copied, newTurn].join('\n');
        await expect(send(forkInput, fork)).resolves.toBe(1);
        await expect(send(forkInput, fork)).resolves.toBe(1);

        const [source, first, repeat] = calls.map(({ init }) =>
          JSON.parse(init.body),
        );
        expect(calls[1].url).toBe(calls[0].url);
        expect(first.reportId).not.toBe(source.reportId);
        expect(first.models[model].outputTokens).toBe(7);
        expect(source.models[model].outputTokens).toBe(5);
        expect(repeat).toEqual(first);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { removeBeforeStop: false, noCreationTime: false },
    { removeBeforeStop: true, noCreationTime: false },
    { removeBeforeStop: true, noCreationTime: true },
  ])(
    'counts only new turns in an unmarked fork (source removed: $removeBeforeStop, no creation time: $noCreationTime)',
    async ({ removeBeforeStop, noCreationTime }) => {
      const dir = mkdtempSync(join(tmpdir(), 'aidelix-fork-'));
      const fs = await vi.importActual('node:fs');
      try {
        const source = join(dir, 'original.jsonl');
        const fork = join(dir, 'fork.jsonl');
        if (noCreationTime) {
          statSync.mockImplementation((path) => {
            const stat = fs.statSync(path);
            if (path === source || path === fork) stat.birthtimeMs = 0;
            return stat;
          });
        }
        const model = 'claude-opus-5-5';
        const { calls, fetch } = fakeFetch();
        const send = (path) =>
          reportUsage({
            input: { transcript_path: path },
            env: ENV,
            fetch,
          });

        writeFileSync(source, transcript);
        await new Promise((resolve) => setTimeout(resolve, 20));
        writeFileSync(fork, transcript);
        if (removeBeforeStop) {
          await expect(send(source)).resolves.toBe(1);
          rmSync(source);
          await expect(send(fork)).resolves.toBe(0);
        } else {
          await expect(send(fork)).resolves.toBe(0);
          await expect(send(source)).resolves.toBe(1);
          rmSync(source);
        }

        const newTurn = turn('new', new Date().toISOString(), model, {
          output_tokens: 7,
        });
        writeFileSync(fork, [transcript, newTurn].join('\n'));
        await expect(send(fork)).resolves.toBe(1);

        const [original, branch] = calls.map(({ init }) =>
          JSON.parse(init.body),
        );
        expect(calls[1].url).toBe(calls[0].url);
        expect(original.reportId).toBe(reportId('original', S1));
        expect(original.models[model].outputTokens).toBe(5);
        expect(branch.reportId).toBe(reportId('fork', S1));
        expect(branch.models[model].outputTokens).toBe(7);
      } finally {
        statSync.mockImplementation(fs.statSync);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'preserves reported helper usage while its log is missing (ticket reclaimed: %s)',
    async (reclaim) => {
      const model = 'claude-opus-5-5';
      const subagent = [
        claimUse('sub', 'AIT-1', '2026-11-23T14:59:00Z'),
        claimResult('sub', '2026-11-23T14:59:01Z', S1),
        turn('s1', '2026-11-23T14:59:02Z', model, { output_tokens: 7 }),
      ].join('\n');
      const dir = mkdtempSync(join(tmpdir(), 'aidelix-usage-'));
      try {
        const path = join(dir, 'main.jsonl');
        const helpers = join(dir, 'main', 'subagents');
        const helper = join(helpers, 'helper.jsonl');
        const { calls, fetch } = fakeFetch();
        const send = () =>
          reportUsage({
            input: { transcript_path: path },
            env: ENV,
            fetch,
          });

        writeFileSync(path, reclaim ? '' : transcript);
        if (!reclaim) await expect(send()).resolves.toBe(1);
        mkdirSync(helpers, { recursive: true });
        writeFileSync(helper, subagent);
        await expect(send()).resolves.toBe(1);

        rmSync(helpers, { recursive: true });
        const now = Date.now();
        const at = (ms) => new Date(now + ms).toISOString();
        const main = reclaim
          ? [
              claimUse('again', 'AIT-1', at(1000)),
              claimResult('again', at(2000), S1),
            ]
          : [transcript];
        const nextTurn = turn('m2', at(3000), model, {
          output_tokens: 20,
        });
        writeFileSync(path, [...main, nextTurn].join('\n'));
        await expect(send()).resolves.toBe(0);
        expect(calls).toHaveLength(reclaim ? 1 : 2);

        mkdirSync(helpers, { recursive: true });
        writeFileSync(helper, subagent);
        await expect(send()).resolves.toBe(1);
        const reports = calls.map(({ init }) => JSON.parse(init.body));
        expect(reports.map((report) => report.reportId)).toEqual(
          Array(reclaim ? 2 : 3).fill(reportId('main', S1)),
        );
        const outputTotals = reports.map(
          (report) => report.models[model].outputTokens,
        );
        expect(outputTotals).toEqual(reclaim ? [7, 27] : [5, 12, 32]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps reporting a transcript recreated at its original path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aidelix-restored-'));
    try {
      const path = join(dir, 'main.jsonl');
      const { calls, fetch } = fakeFetch();
      const send = () =>
        reportUsage({ input: { transcript_path: path }, env: ENV, fetch });

      writeFileSync(path, transcript);
      await expect(send()).resolves.toBe(1);
      rmSync(path);
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeFileSync(path, transcript);
      await expect(send()).resolves.toBe(1);
      expect(calls[1].init.body).toBe(calls[0].init.body);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a helper on the ticket that was claimed when it launched', async () => {
    const model = 'claude-opus-5-5';
    const main = [
      claimUse('c1', 'AIT-1', '2026-11-23T15:00:00Z'),
      claimResult('c1', '2026-11-23T15:00:01Z', S1),
      claimUse('c2', 'AIT-2', '2026-11-23T15:09:59Z'),
      claimResult('c2', '2026-11-23T15:10:00Z', S2),
    ].join('\n');
    const helper = [
      turn('h1', '2026-11-23T15:05:00Z', model, { output_tokens: 3 }),
      turn('h2', '2026-11-23T15:15:00Z', model, { output_tokens: 4 }),
    ].join('\n');
    const bySession = Object.fromEntries(
      usageBySession([main, helper]).map((r) => [
        r.sessionId,
        r.models[model].outputTokens,
      ]),
    );
    // 3 + 4 from the helper, 1 from the main reply before the switch.
    expect(bySession).toEqual({ [S1]: 8 });
  });

  it('keeps reporting other tickets after a recorded helper log is deleted', async () => {
    const model = 'claude-opus-5-5';
    const dir = mkdtempSync(join(tmpdir(), 'aidelix-usage-'));
    try {
      const path = join(dir, 'main.jsonl');
      const helpers = join(dir, 'main', 'subagents');
      mkdirSync(helpers, { recursive: true });
      writeFileSync(
        join(helpers, 'gone.jsonl'),
        turn('helper', '2026-11-23T15:05:00Z', model, { output_tokens: 7 }),
      );
      const main = [
        transcript,
        claimUse('n1', 'AIT-9', '2026-11-23T15:10:00Z'),
        claimResult('n1', '2026-11-23T15:10:01Z', S2),
        turn('n2', '2026-11-23T15:10:10Z', model, { output_tokens: 5 }),
      ].join('\n');
      const { calls, fetch } = fakeFetch();
      const send = () =>
        reportUsage({ input: { transcript_path: path }, env: ENV, fetch });
      writeFileSync(path, main);
      await expect(send()).resolves.toBe(2);
      rmSync(helpers, { recursive: true });

      writeFileSync(
        path,
        [
          main,
          turn('n3', '2026-11-23T15:10:20Z', model, { output_tokens: 8 }),
        ].join('\n'),
      );
      await expect(send()).resolves.toBe(1);
      expect(JSON.parse(calls[2].init.body).models[model].outputTokens).toBe(
        13,
      );
      expect(calls[2].url).toBe(`http://api.test/v1/sessions/${S2}/usage`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'reports a subagent claim independently (parent claimed: %s)',
    async (parentClaimed) => {
      const model = 'claude-opus-5-5';
      const parentTurn = turn('p2', '2026-11-23T15:02:00Z', model, {
        output_tokens: 13,
      });
      const main = parentClaimed
        ? [transcript, parentTurn].join('\n')
        : parentTurn;
      const sub = [
        claimUse('sub-claim', 'AIT-2', '2026-11-23T15:00:59Z'),
        claimResult('sub-claim', '2026-11-23T15:01:00Z', S2),
        turn('s1', '2026-11-23T15:01:10Z', model, { output_tokens: 7 }),
      ].join('\n');
      const { calls, fetch } = fakeFetch();
      const sent = await reportUsage({
        input,
        env: ENV,
        fetch,
        readLogs: () => [main, sub],
      });
      expect(sent).toBe(parentClaimed ? 2 : 1);
      expect(
        Object.fromEntries(
          calls.map(({ url, init }) => [
            url,
            JSON.parse(init.body).models[model].outputTokens,
          ]),
        ),
      ).toEqual({
        ...(parentClaimed && {
          [`http://api.test/v1/sessions/${S1}/usage`]: 19,
        }),
        [`http://api.test/v1/sessions/${S2}/usage`]: 7,
      });
    },
  );

  it('counts turns after a return against the earlier session under its original report id', async () => {
    const { calls, fetch } = fakeFetch();
    const log = [
      transcript,
      claimUse('c2', 'AIT-2', '2026-11-23T15:59:59Z'),
      claimResult('c2', '2026-11-23T16:00:00Z', S2),
      turn('m2', '2026-11-23T16:00:10Z', 'claude-opus-5-5', {
        output_tokens: 7,
      }),
      claimUse('c3', 'AIT-1', '2026-11-23T16:59:59Z'),
      claimResult('c3', '2026-11-23T17:00:00Z', S1),
      turn('m3', '2026-11-23T17:00:10Z', 'claude-opus-5-5', {
        output_tokens: 11,
      }),
    ].join('\n');
    await expect(
      reportUsage({ input, env: ENV, fetch, readLogs: () => [log] }),
    ).resolves.toBe(2);
    const bodyFor = (session) =>
      JSON.parse(
        calls.find(({ url }) => url.endsWith(`/${session}/usage`)).init.body,
      );
    expect(bodyFor(S1).reportId).toBe(reportId('claude-1', S1));
    expect(bodyFor(S1).models['claude-opus-5-5'].outputTokens).toBe(17);
    expect(bodyFor(S2).models['claude-opus-5-5'].outputTokens).toBe(8);
  });

  it('attempts all eleven reports even while the first request is stalled', async () => {
    const sessions = Array.from({ length: 11 }, () => randomUUID());
    const log = sessions
      .flatMap((session, index) => {
        const minute = String(index).padStart(2, '0');
        return [
          claimUse(`c${index}`, `AIT-${index}`, `2026-11-23T15:${minute}:00Z`),
          claimResult(`c${index}`, `2026-11-23T15:${minute}:01Z`, session),
          turn(`m${index}`, `2026-11-23T15:${minute}:02Z`, 'claude-opus-5-5', {
            output_tokens: 1,
          }),
        ];
      })
      .join('\n');
    const { calls, fetch } = fakeFetch();
    let finishFirst;
    const stalled = new Promise((resolve) => {
      finishFirst = resolve;
    });
    const sending = reportUsage({
      input,
      env: ENV,
      fetch: async (url, init) => {
        const response = fetch(url, init);
        return url.endsWith(`/${sessions[0]}/usage`) ? stalled : response;
      },
      readLogs: () => [log],
    });
    const started = calls.map(({ url }) => url);
    finishFirst(new Response('{}', { status: 503 }));
    const sent = await sending;
    expect(started).toEqual(
      sessions.map((session) => `http://api.test/v1/sessions/${session}/usage`),
    );
    expect(sent).toBe(10);
  });

  it('sends nothing when off, without a key, or with no claim', async () => {
    for (const env of [{ ...ENV, AIDELIX_REPORT_USAGE: '0' }, {}]) {
      const { calls, fetch } = fakeFetch();
      await reportUsage({ input, env, fetch, readLogs: () => [transcript] });
      expect(calls).toHaveLength(0);
    }
    const { calls, fetch } = fakeFetch();
    await reportUsage({
      input,
      env: ENV,
      fetch,
      readLogs: () => [
        turn('m', '2026-11-23T15:00:00Z', 'claude-opus-5-5', {}),
      ],
    });
    expect(calls).toHaveLength(0);
  });

  it('fails open on an unreadable transcript or a failed request', async () => {
    const { fetch } = fakeFetch();
    await expect(
      reportUsage({
        input,
        env: ENV,
        fetch,
        readLogs: () => {
          throw new Error('gone');
        },
      }),
    ).resolves.toBe(0);
    await expect(
      reportUsage({
        input,
        env: ENV,
        fetch: async () => {
          throw new Error('offline');
        },
        readLogs: () => [transcript],
      }),
    ).resolves.toBe(0);
    await expect(
      reportUsage({
        input,
        env: ENV,
        fetch: fakeFetch(500).fetch,
        readLogs: () => [transcript],
      }),
    ).resolves.toBe(0);
  });
});

describe('readLogs', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aidelix-usage-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the transcript, then its subagents in order', () => {
    const path = join(dir, 'abc.jsonl');
    writeFileSync(path, 'main');
    expect(readLogs(path)).toEqual(['main']);
    mkdirSync(join(dir, 'abc', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'abc', 'subagents', 'b.jsonl'), 'b');
    writeFileSync(join(dir, 'abc', 'subagents', 'a.jsonl'), 'a');
    writeFileSync(join(dir, 'abc', 'subagents', 'x.txt'), 'x');
    expect([...readLogs(path)]).toEqual(['main', 'a', 'b']);
  });
});
