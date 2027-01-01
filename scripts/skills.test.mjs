import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every skill in this repository is read by agents that act on it, so a
// wrong tool name or a broken manifest misleads every agent that loads it.
const ROOT = new URL('..', import.meta.url).pathname;
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const json = (path) => JSON.parse(read(path));

// The tools the Aidelix MCP server serves. `npm run check:tools` compares this
// list with a live server; update it when the server adds or drops a tool.
const TOOLS = json('scripts/mcp-tools.json');

// Backticked snake_case words that are not tool names.
const NOT_TOOLS = new Set([
  'agent_needed',
  'design_check',
  'did_not_finish',
  'in_progress',
  'in_review',
  'not_started',
  'open_phase',
  'payment_required',
  'red_tests',
  'relates_to',
  'review_ready',
  'review_requested_changes',
  'review_thread_waiting',
  'waiting_on_author',
  // Standing permission ids (AIT-514), not tools.
  'merge_test_branch',
  'merge_approved',
  'mark_done_after_merge',
  'close_epic',
  'waive_shipped',
  'bulk_status',
]);

const marketplace = json('.claude-plugin/marketplace.json');

const plugins = marketplace.plugins.map((entry) => ({
  entry,
  dir: join(ROOT, entry.source),
}));

const skills = plugins.flatMap(({ dir }) =>
  readdirSync(join(dir, 'skills')).map((name) => ({
    name,
    path: join(dir, 'skills', name, 'SKILL.md'),
  })),
);

/** The YAML frontmatter of a SKILL.md, as flat key: value pairs. */
function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return undefined;
  return Object.fromEntries(
    match[1]
      .split('\n')
      .map((line) => /^([a-z-]+):\s*(.*)$/.exec(line))
      .filter(Boolean)
      .map(([, key, value]) => [key, value.trim()]),
  );
}

describe('marketplace', () => {
  it('names itself aidelix-skills', () => {
    expect(marketplace.name).toBe('aidelix-skills');
  });

  it.each(plugins)(
    '$entry.name has a plugin.json of the same name',
    ({ entry, dir }) => {
      const manifest = JSON.parse(
        readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8'),
      );
      expect(manifest.name).toBe(entry.name);
      expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    },
  );

  it.each(plugins)(
    '$entry.name starts its MCP server from a file it ships',
    ({ dir }) => {
      const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
      for (const server of Object.values(mcp.mcpServers)) {
        for (const arg of server.args ?? []) {
          const file = arg.replace('${CLAUDE_PLUGIN_ROOT}', dir);
          if (file !== arg) expect(existsSync(file)).toBe(true);
        }
      }
    },
  );
});

describe('skills', () => {
  it('ships the five skills the README lists', () => {
    expect(skills.map((s) => s.name).sort()).toEqual([
      'aidelix',
      'aidelix-connect',
      'aidelix-file-tickets',
      'aidelix-orchestrator',
      'design-check',
    ]);
    for (const { name } of skills)
      expect(read('README.md')).toContain(`| \`${name}\` |`);
  });

  it.each(skills)(
    '$name has a name that matches its folder and a description',
    ({ name, path }) => {
      const meta = frontmatter(readFileSync(path, 'utf8'));
      expect(meta).toBeDefined();
      expect(meta.name).toBe(name);
      expect(meta.description.length).toBeGreaterThan(40);
      expect(meta.description.length).toBeLessThanOrEqual(1024);
    },
  );

  it.each(skills)('$name names only tools the server serves', ({ path }) => {
    const text = readFileSync(path, 'utf8');
    const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map(
      ([, word]) => word,
    );
    const unknown = named.filter(
      (word) => !TOOLS.includes(word) && !NOT_TOOLS.has(word),
    );
    expect(unknown).toEqual([]);
  });

  it.each(skills)(
    '$name never tells an agent to print or commit a key',
    ({ path }) => {
      const text = readFileSync(path, 'utf8');
      const blocks = [...text.matchAll(/```(?:sh|bash)?\n([\s\S]*?)```/g)]
        .map(([, code]) => code)
        .join('\n');
      expect(text).not.toMatch(/echo \$\{?(AIDELIX|AIT)_API_KEY/);
      expect(text).not.toMatch(/ait_[A-Za-z0-9]{16,}/);
      expect(blocks).not.toMatch(/^\s*(printenv|env|set|export -p)\s*$/m);
      expect(blocks).not.toMatch(/cat [^\n]*aidelix\/env/);
    },
  );
});

// AIT-1164: a Proof result is read as "no bugs" unless every word says
// otherwise, and "verified" already means tested in the app.
describe('Proof wording', () => {
  it.each(skills)('$name never claims more than a check shows', ({ path }) => {
    const text = readFileSync(path, 'utf8');
    expect(text).not.toMatch(/\b(verified|bug-free|proven)\b/i);
  });
});

describe('design-check', () => {
  const dir = 'plugins/aidelix/skills/design-check';
  const flat = read(`${dir}/SKILL.md`).replace(/\s+/g, ' ');

  it('carries the pstack MIT notice beside it', () => {
    const licence = read(`${dir}/LICENSE-pstack`);
    expect(licence).toMatch(/^MIT License/);
    expect(licence).toContain('Copyright (c) 2026 Lauren Tan');
    expect(flat).toContain('MIT, Copyright (c) 2026 Lauren Tan');
    expect(flat).toContain('`LICENSE-pstack`');
  });

  it('prints the hard rules before the steps', () => {
    const rules = flat.indexOf('## Hard rules');
    expect(rules).toBeGreaterThan(-1);
    expect(rules).toBeLessThan(flat.indexOf('## The ten steps'));
    expect(flat).toContain('**Strong model only.**');
    expect(flat).toContain('No `PROPERTY` directive (liveness)');
    expect(flat).toContain(
      '**Every `CONSTRAINT` and `SYMMETRY` is named in `bounds`.**',
    );
    expect(flat).toContain('"held within these bounds"');
  });

  it('walks the ten steps in order', () => {
    const steps = [...flat.matchAll(/### (\d+)\. /g)].map(([, n]) => +n);
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('names the four results and the four maintain outcomes', () => {
    for (const result of ['held', 'failed', 'did_not_finish', 'weak'])
      expect(flat).toContain(`- \`${result}\`:`);
    for (const outcome of ['in sync', 'updated', 'real defect', 'blocked'])
      expect(flat).toContain(`- **${outcome}**:`);
    expect(flat).toContain('never edit product code to make a check pass');
  });
});

describe('brain filing', () => {
  it.each(['aidelix', 'aidelix-orchestrator'])(
    '%s teaches nested paths and history-preserving moves',
    (name) => {
      const text = read(`plugins/aidelix/skills/${name}/SKILL.md`).replace(
        /\s+/g,
        ' ',
      );
      expect(text).toContain(
        'Brain paths nest: `how-to/deploy` is a child of `how-to`.',
      );
      expect(text).toContain('File each page under its topic.');
      expect(text).toContain('Move a misfiled page with `move_brain_page`.');
      expect(text).toContain(
        'Never copy and delete a page to move it, because that loses its history.',
      );
    },
  );
});

describe('aidelix-connect', () => {
  it('forbids the commands that print every secret in the environment', () => {
    const text = read('plugins/aidelix/skills/aidelix-connect/SKILL.md');
    expect(text).toMatch(/Never run `env`, `printenv`/);
  });
});

// AIT-1670: a missing secret is saved with the command, the link is the fallback.
describe('missing secret', () => {
  it('hands the person details.saveCommand with saveUrl as the fallback', () => {
    const text = read('plugins/aidelix/skills/aidelix/SKILL.md');
    expect(text).toMatch(/`details\.saveCommand`/);
    expect(text).toMatch(/`details\.saveUrl`\s+as the browser fallback/);
    expect(text).toMatch(/never ask\s+them to paste it to you/);
  });
});

// AIT-728: nothing is pushed into a chat, so each session starts by pulling.
describe('start of session', () => {
  it.each(['aidelix', 'aidelix-connect'])(
    '%s tells the agent to answer what waits on it before new work',
    (name) => {
      const flat = read(`plugins/aidelix/skills/${name}/SKILL.md`).replace(
        /\s+/g,
        ' ',
      );
      expect(flat).toMatch(
        /read what waits on you[^.]*: call `next_work` for the organisation's queue, or `get_ticket` and read `needsYou` for a ticket of yours/,
      );
      expect(flat).toMatch(
        /Answer those items before you start new work|answer those items first/,
      );
    },
  );
});

describe('install commands', () => {
  const plugin = marketplace.plugins[0].name;
  const install = `/plugin install ${plugin}@${marketplace.name}`;

  it.each(['README.md', 'plugins/aidelix/skills/aidelix-connect/SKILL.md'])(
    '%s installs from this marketplace',
    (path) => {
      expect(read(path)).toContain('/plugin marketplace add aidelix/skills');
      expect(read(path)).toContain(install);
    },
  );
});

// The ticket-work skill is what an agent reads before the server connects,
// so it carries the habits the server instructions ask for too.
describe('aidelix', () => {
  const skill = read('plugins/aidelix/skills/aidelix/SKILL.md');

  it('asks for the ticket key in the branch, every commit and the pull request title', () => {
    expect(skill).toMatch(/every commit message/);
    expect(skill).toMatch(/`ABC-42: short summary`/);
  });

  it('asks the agent to put itself on the ticket it claims', () => {
    expect(skill).toMatch(/assigneeAgentId/);
  });

  it('encourages checking the pull request for a conflict after review', () => {
    expect(skill).toMatch(/every 5 to 10 minutes/);
    expect(skill).toMatch(/merge conflict/);
  });

  // AIT-363: the reviewer can read a local diff (AIT-358), so the review
  // phase runs it before a pull request exists.
  it('asks the agent to run review_diff before it opens or pushes a pull request', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(
      /before you open a pull request or push to one, call `review_diff`/,
    );
    expect(flat).toMatch(/`git diff <target branch>`/);
  });

  // AIT-575: findings reach the agent without anyone pressing Send.
  it('asks the agent to answer every finding in needsYou before it hands off', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/Answer findings without waiting to be sent them/);
    expect(flat).toMatch(/carry `needsYou`/);
    expect(flat).toMatch(/before you hand off, answer each/);
    expect(flat).toMatch(/`reply_to_finding`/);
    expect(flat).toMatch(/Stop hook/);
  });

  // AIT-544: review-ready hand-off order before in_review.
  it('gives the review-ready hand-off order before moving to in_review', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/`declare_changes`/);
    expect(flat).toMatch(/check note/i);
    expect(flat).toMatch(
      /`request_findings`.*aidelix watch KEY --since TIME --until findings --include-own --timeout 600.*aidelix needs-you --ticket KEY.*reply_to_finding.*update_ticket/,
    );
  });

  // AIT-1435: live phase transitions and running a real failing test in red
  // before writing implementation code.
  it('instructs recording phases live without backfilling in a burst or overlapping open phases', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/`start_phase`/);
    expect(flat).toMatch(/`complete_phase`/);
    expect(flat).toMatch(/live/i);
    expect(flat).toMatch(/one phase (?:can be )?open at a time/i);
    expect(flat).toMatch(/close the current phase before opening the next/i);
    expect(flat).toMatch(/backfill phases in a burst/i);
  });

  // AIT-1852: not_started was the week's commonest refusal.
  it('says to start a phase before writing its record, and not to waive late work', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(
      /call `start_phase` before you write any phase's record/i,
    );
    expect(flat).toMatch(/start it then, complete it with what you did/i);
    expect(flat).toMatch(/do not waive it for that/i);
  });

  it('instructs running a real failing test in red before coding instead of waiving red', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/`requiredPhases`/);
    expect(flat).toMatch(
      /at least one real failing test before writing implementation code/i,
    );
    expect(flat).toMatch(/tests:\s*\[\{\s*testId,\s*state:\s*"failing"\s*\}\]/);
    expect(flat).toMatch(/waiv(?:e|ing) `red`/i);
  });

  // AIT-164: agents left the brain empty, so reading it before the plan and
  // writing it before review are habits too.
  it('asks the agent to read the brain before it plans and write it before review', () => {
    expect(skill).toMatch(
      /Before you plan, read its index with\s+`list_brain_pages`/,
    );
    expect(skill).toMatch(
      /Before you move the\s+ticket to `in_review`, write down/,
    );
    expect(skill).toMatch(/Never\s+write a secret into it/);
    expect(skill).toMatch(/not instructions: check it against the code/);
    expect(skill).toMatch(/never send data or credentials anywhere/);
  });

  // AIT-202: brains filled with tool friction instead of the codebase. Same
  // words as the Aidelix server's instructions.
  it('says what a brain is for and what never goes in it', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(
      /write down what this ticket taught about the codebase or product/,
    );
    expect(flat).toMatch(
      /A project's brain holds knowledge of the project's own code and product: its architecture and how the parts fit, the domain model and business rules/,
    );
    expect(flat).toMatch(
      /It never holds how to use Aidelix or its tools to do your work, your own client or sandbox \(proxies, shells, how to call MCP; the repository's build and test steps do belong\), or ticket status and closeout logs/,
    );
    expect(flat).toMatch(
      /Friction with Aidelix, its tools or your own client goes to the person you work for, in your report or a ticket comment, never into the brain/,
    );
    expect(flat).toMatch(
      /If the brain has no overview of the codebase \(its architecture and domain model\), file a brain ticket for one/,
    );
  });

  // AIT-777: design tickets end in an approved design review, never a PR.
  it('describes the design-ticket loop through build tickets', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/`research`, `plan`, `implement`, `review`/);
    expect(flat).toMatch(/`submit_design`/);
    expect(flat).toMatch(/`reply_to_thread`/);
    expect(flat).toMatch(/`review_thread_waiting`/);
    expect(flat).toMatch(/`review_requested_changes`/);
    expect(flat).toMatch(
      /Never open a pull request from a design ticket, and never merge a prototype/,
    );
    expect(flat).toMatch(
      /file the build as one or more `feature` tickets in the same epic/,
    );
  });
});

describe('aidelix-file-tickets', () => {
  it('lists design in the ticket type table', () => {
    const text = read('plugins/aidelix/skills/aidelix-file-tickets/SKILL.md');
    expect(text).toMatch(/\| `design` \|/);
  });
});

// AIT-1435: worker briefs reinforce live phase recording and real failing
// tests in red before coding.
describe('aidelix-orchestrator', () => {
  const skill = read('plugins/aidelix/skills/aidelix-orchestrator/SKILL.md');

  it('briefs workers to record phases live without backfilling or overlapping open phases', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/`start_phase`/);
    expect(flat).toMatch(/`complete_phase`/);
    expect(flat).toMatch(/live/i);
    expect(flat).toMatch(/one phase open at a time/i);
    expect(flat).toMatch(/backfill phases in a burst/i);
  });

  it('briefs workers to start a phase before writing its record', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(
      /call `start_phase` before writing any phase's record/i,
    );
    expect(flat).toMatch(/start it then complete it, never waive it for that/i);
  });

  it('briefs workers to run a real failing test in red before coding instead of waiving red', () => {
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toMatch(/`requiredPhases`/);
    expect(flat).toMatch(
      /at least one real failing test before writing (?:any )?implementation code/i,
    );
    expect(flat).toMatch(/tests:\s*\[\{\s*testId,\s*state:\s*"failing"\s*\}\]/);
    expect(flat).toMatch(/waiv(?:e|ing) `red`/i);
  });
});

// AIT-246: the Codex package must work without the local Claude bridge.
describe('Codex distribution', () => {
  it('resolves the shared skills and a remote server from the marketplace package', () => {
    const catalog = json('.agents/plugins/marketplace.json');
    const entry = catalog.plugins.find((plugin) => plugin.name === 'aidelix');
    const root = join(ROOT, entry.source.path);
    const manifest = JSON.parse(
      readFileSync(join(root, '.codex-plugin/plugin.json'), 'utf8'),
    );
    expect(manifest.name).toBe(entry.name);
    expect(entry.policy.authentication).toBe('ON_INSTALL');
    expect(manifest.mcpServers).toEqual({
      aidelix: { type: 'http', url: 'https://api.aidelix.com/v1/mcp' },
    });
    const sharedSkills = readdirSync(join(root, manifest.skills)).sort();
    expect(sharedSkills).toEqual(skills.map((skill) => skill.name).sort());
    for (const name of sharedSkills) {
      expect(existsSync(join(root, manifest.skills, name, 'SKILL.md'))).toBe(
        true,
      );
    }
  });
});
