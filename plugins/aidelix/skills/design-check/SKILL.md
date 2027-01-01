---
name: design-check
description: Use when an Aidelix work session owes the design_check phase (Proof), or when a later ticket changes code that a check under verification/ covers. Walks you through writing a small PlusCal model of a rule about the order things happen in, checking it with `aidelix proof run`, recording the run with record_design_check_run, and keeping the check true to the code afterwards.
---

# Design check (Proof)

A Proof checks **a model of the design**, never the code itself. You write a
small PlusCal model of a rule about the order things happen in (locks,
leases, queues, retries, payments, state machines), and the TLC checker
tries every order of steps inside stated bounds. The Review shows the result
with its limits. The quality of the check is decided by how honestly you
write it: models written without care rarely get through the checker, and a
model that passes too easily shows nothing.

Adapted from pstack's `create-formal-verification-skill` and
`maintain-formal-verification-skill` (MIT, Copyright (c) 2026 Lauren Tan;
the licence is in `LICENSE-pstack` beside this file).

## Hard rules

Read these first. No step below overrides them.

- **Strong model only.** A design check is not work for a light or standard
  model. If you are not running as a strong model, stop and say so on the
  ticket.
- **Safety only.** No `PROPERTY` directive (liveness) in any `.cfg`:
  `aidelix proof run` refuses it. Write "something eventually happens" as an
  invariant over a bounded clock or at the end of a pass.
- **Every `CONSTRAINT` and `SYMMETRY` is named in `bounds`.** A narrowing the
  reader cannot see is a hidden bound.
- **Mind the words.** Never write that the code is correct, safe, free of
  bugs or guaranteed, and never use any form of the words "verify" or
  "prove" in a summary, comment or manifest: in Aidelix "verify" already
  means tested in the app. (An existing tool or field name that holds one is fine to name.) Say "held within these bounds", "checked every
  order of steps", or "the checker found a sequence that breaks it", and
  never drop the bounds from the sentence.
- **Never weaken a property to make it pass.** A property changes only when
  a person says the rule itself was written wrong.
- **The result is the checker's, not yours.** `aidelix proof run` and the server
  work out `held`, `failed`, `did_not_finish` or `weak` from the checker's
  output. Never state a result the run did not give.

## The four results

- `held`: every broken copy was caught, every witness was reached, and the
  full run finished with no violation. The model kept its properties for
  every order of steps inside the bounds.
- `failed`: the checker found a sequence of steps that breaks a property.
  The run carries the steps.
- `did_not_finish`: the run hit its time or memory cap. It carries the
  states explored. This is a normal result, not an error, and it lets the
  phase complete; say so plainly.
- `weak`: a broken copy passed or a witness was not reached, so a pass would
  mean nothing. Fix the model or the bounds.

## The ten steps

### 1. Decide whether there is a rule worth checking

A rule worth checking is about order: two callers, shared state, a step that
can interleave with another. Read the ticket and the code it changes. If
there is no such rule, say so on the ticket and ask for a waiver of
`design_check` with that reason (`waive_phase`; a person settles it). Do not
invent a rule to fill the phase.

### 2. Write the rule and each property in one plain sentence first

Before any TLA+, write the rule and each property as one sentence a product
person can read, with the harm if it breaks. A property that needs the
model to explain it is rewritten. Each sentence says the conditions it holds
under ("while a lease is live", "with two runs at once") rather than reading
as a general promise, and claims no more than its invariant checks: if the
invariant counts usage reports, the sentence says reports, not card
charges. These sentences become `rule` and
`properties[].plain` in `proof.json`, and a person accepts each one in the
Review.

### 3. Read the code and list the steps

List every step the rule depends on: one PlusCal label per database
statement or externally visible step, each named after the function it
stands for (`path#symbol` in a comment beside the label). What is one
indivisible step in the code is one label in the model, and never less. For
Postgres:

- `now()` is the transaction's start time, not the statement's.
- A row lock (`for update`, or an `update` of the row) makes a second writer
  wait and then re-evaluate its `where` against the committed row.
- A plain read sees committed rows only, never another transaction's
  uncommitted writes.

List in `sources` every file a label stands for, not only the files the
ticket names.

When a property allows an exception ("unless a person took it over"),
model the exception as a flag set only by the step in the code that grants
it, and say in the property's plain sentence what counts as the exception.

### 4. Give the callers more freedom than the API does, never less

Let callers arrive in any order, retry, run two requests at once and stop
half way, unless the code makes that impossible. A restriction the code does
not enforce hides the case that breaks the rule. Every simplification you do
make (a caller left out, a path not modelled, a bound on retries) goes in
`notCovered`, which is never empty. A case outside the ticket's rule that
breaks the property with no interleaving at all (say, two callers the code
never meant to keep apart) is left out of the model and named in
`notCovered`; if you think it is a real gap, say so on the ticket.

An outside service (Stripe, GitHub, a queue) is modelled by what its
documentation promises and no more: a webhook can arrive late, twice or
out of order; an idempotency key or event identifier is remembered only for
the window its documentation names. A time window you cannot count in
steps (a retry delay, a 24-hour dedupe window) becomes a nondeterministic
choice of when it has passed, which gives more freedom than the code. Name
each such choice in `bounds` or `notCovered`.

Choose bounds that let the cycle the rule is about run at least twice (a
refill, its end, and a new refill; a lease, its release, and a second
claim): many defects only show on the second round. Write a witness for
the second round too.

### 5. Write a broken copy for every safeguard the model relies on

For each safeguard (a lock, a `greatest(...)`, a re-check, a unique index),
add a `Bug` constant that takes it out, and one `.cfg` per broken copy that
sets it. In `proof.json` each broken copy names its `config`, what it
`removes` in plain words, and the property it should break (`expect`). A
check you have never seen fail shows nothing.

`aidelix proof run` counts a broken copy as caught only when the checker
reports exactly its `expect` invariant, so its `.cfg` lists that invariant
alone. A `.cfg` that lists every property can trip another one first and
be counted as missed.

### 6. Write a witness that the bounds reach the case

For the case each property is about (a real handoff, a refill during a
spend, a retry after a lapse), write an invariant that says it is never
reached, and a `.cfg` that checks it and lists that invariant alone (the
same exact-name rule applies). The checker must break it: that shows
the bounds reach the case. Name it under `witnesses` with what it `shows`.
Bounds that never reach the interesting case pass for nothing. A broken
copy caught or a witness reached means something only once the main run
holds: while the main run fails, they show nothing about the safeguards.

### 7. Start small, then the full run

Start with the smallest bounds that reach the witness. With `pluscal` true,
translate the algorithm after every edit of it, from
`verification/<slug>/` (`aidelix proof run` refuses a stale translation):

```sh
java -cp "${AIDELIX_TLA_JAR:-$HOME/.aidelix/tools/tla2tools-v1.7.4.jar}" pcal.trans -nocfg <Spec.tla>
rm -f <Spec>.old
```

The translator's and parser's usual refusals: a variable assigned twice in
one label (split the step with a new label, or assign once); a `define`
that reads a process's local variable (make it global or move the
operator); a statement right after a `goto`, or a `return` after assigning
in the same step, without a new label; your own `Init` or `Done`, which the
translation already defines; and procedures, which need
`CONSTANT defaultInitValue = defaultInitValue` in every `.cfg`.
Then, with `java` on your `PATH`, run `aidelix proof doctor` once, then `aidelix proof run <slug> --quick` (translation,
broken copies and witnesses only). Use the full run command from step 9
to capture the summary and log together. If the full run does not finish,
try these in order before raising any limit or cutting any bound you need
for the witness:

1. Reset inactive variables when a request ends, so leftover values do not
   multiply states.
2. Use one single-label `while (TRUE)` process per service or actor, so `pc`
   stays constant while traces still name the service.
3. Put witness-only latch variables behind a `TrackWitness` constant that is
   `FALSE` in the full run.
4. Derive what a caller knows from the rows, not from a growing set of ids,
   and drop counters other state already bounds.
5. Declare interchangeable processes and items as model values with a
   `SYMMETRY` set (and name it in `bounds`), and pick nondeterministic
   choices at the step that uses them, not earlier.

Only then raise `limits.minutes` or `limits.heapMb` in `proof.json`, or
accept `did_not_finish`.

### 8. On a failure, read the counterexample

Replay it step by step against the code. If every step can happen in the
code, the design or code is wrong: tell it as a short sequence of steps in
the code's words with the harm in one sentence, and fix the design or the
code (or file a bug ticket with `create_ticket` if the fix is out of scope).
If a step cannot happen in the code, the model is wrong: fix it from the
code, and say what was wrong. Never change a property so that it passes.

The checker stops at the first violation, so a failing run can hide a
second defect. To look further, copy the check to a temporary folder
outside `verification/`, switch the found path off there with a constant,
and run it again. Report what that finds the same way, but record only runs
of the committed check.

When the first full run of a new check fails on code the ticket does not
change, the finding is still the check's result: record the failed run
(step 9), file a `bug` ticket with the counterexample in the code's words
and link it, and tell the person on the ticket. The phase completes only on
`held` or `did_not_finish`, so either fix the code in this ticket when it is
in scope, or ask the person with `ask_question` whether to fix it here or
waive the phase until the bug ticket lands.

### 9. Record the run

`record_design_check_run` needs the raw log of the main run. Before starting
the full run, check that `aidelix proof run --help` lists `--log <file>`. If the
flag is missing, use a build that includes
[the CLI change](https://github.com/aidelix/aidelix/pull/1717). You can also
build from `aidelix/aidelix`'s `develop` branch with `pnpm install` and
`pnpm --filter '@aidelix/cli...' build`, then use the absolute path to that
checkout's `packages/cli/bin/ait.js` in place of `ait`.

Run the check from the repository that contains it. Set `proofDir` to the
absolute path of an existing temporary folder outside that repository.

```sh
aidelix proof run <slug> --json --log "$proofDir/main.log" > "$proofDir/run.json"
```

`--log <file>` writes the main run's raw TLC output, also when the run fails
or does not finish. It needs a slug and is refused with `--quick` (the quick
run skips the main run, so there is no log).

Then call `record_design_check_run` with the ticket, `manifest` (the
`proof.json` content), `summary` (the `--json` output of the full run, never
a `--quick` one) and `log` (the main log). The server works out the result
again from the log; if it disagrees with your summary, its result stands.
Commit `verification/<slug>/` in the ticket's branch: the model goes into
the pull request beside the code.

### 10. After green, compare the code with the model

Once the implementation is written and its tests pass, read the code as
written against each label of the model. If they differ, update the model
from the code (never from the result you want), rerun, and record that run
too. A check of a design the code no longer follows is a stale check.

## proof.json

One folder per check, `verification/<slug>/`, in the repository the code
lives in:

```json
{
  "version": 1,
  "rule": "One sentence a product person can read.",
  "tool": "tlc",
  "spec": "Model.tla",
  "pluscal": true,
  "properties": [{ "name": "InvariantName", "plain": "One plain sentence." }],
  "main": { "config": "Model.cfg" },
  "broken": [
    {
      "config": "broken-no-lock.cfg",
      "removes": "the for update lock in path#symbol",
      "expect": "InvariantName"
    }
  ],
  "witnesses": [
    {
      "config": "handoff.cfg",
      "invariant": "HandoffNotReached",
      "shows": "a complete handoff to the second caller"
    }
  ],
  "bounds": "Every bound in plain words, including each CONSTRAINT and SYMMETRY.",
  "notCovered": ["Every simplification, in plain words."],
  "sources": ["path/to/file.ts"]
}
```

`limits` (`minutes`, `heapMb`) is optional. The manifest is strict: an
unknown key is refused.

## Maintain: a later ticket touches covered code

When your change touches a file in a check's `sources`, or code that writes
the state a check guards, the check needs another look.

1. **Find where it was last in step.** That is the `codeCommit` of the
   check's newest recorded run (`get_ticket` lists `designChecks` with their
   latest run), or else the last commit that changed `verification/<slug>/`.
2. **Run it as it is**, before changing anything, and keep the result. A
   pass says only that the old model still holds; a failure is not judged
   yet: it may be drift or a defect.
3. **Read every change to the covered code** since that commit, including
   code that moved or new code that writes the guarded state, and update the
   model from the code. Add a broken copy for each new safeguard; the old
   broken copies must still be caught. When the change removed the
   safeguard a broken copy takes out, drop that copy and say why. When it
   added a second safeguard that covers the same case, so an old copy is no
   longer caught, make the copy take out both rather than drop it. Keep the
   broken copies and witnesses up to date even while the main run fails, so
   they are ready once it holds.
4. **Rerun, record the run** with `record_design_check_run`, and report the
   check as one of:

- **in sync**: nothing the model describes changed, and the check holds.
- **updated**: the code changed, the model now describes the new code, and
  the check holds with every broken copy caught.
- **real defect**: the model describes the current code and the code breaks
  the property. Tell the counterexample in the code's words. If an open bug
  ticket already names the same sequence, add to it; otherwise file one.
  Say whether the defect is older than this change. This is a finding, not
  drift.
- **blocked**: the check could not be brought back in line or could not
  run. Say exactly why.

A check can be both updated and a real defect. Edit only the model, its
`.cfg` files and `proof.json`: never edit product code to make a check
pass. Change what a property checks only when the promise changed on
purpose, and cite the evidence (the ticket, a doc comment, a test). Making
a plain sentence more exact without changing what its invariant checks is
not a property change, but give the old and new wording in your report: a
person accepts the new wording.
