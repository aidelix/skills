---
name: design-check
description: Use when an Aidelix work session owes the design_check phase (Proof), or when a later ticket changes code that a check under verification/ covers. Walks you through writing a small PlusCal model of a rule about the order things happen in, checking it with `ait proof run`, recording the run with record_design_check_run, and keeping the check true to the code afterwards.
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
  `ait proof run` refuses it. Write "something eventually happens" as an
  invariant over a bounded clock or at the end of a pass.
- **Every `CONSTRAINT` and `SYMMETRY` is named in `bounds`.** A narrowing the
  reader cannot see is a hidden bound.
- **Mind the words.** Never write that the code is correct, safe, free of
  bugs or guaranteed, and never use any form of the words "verify" or
  "prove" in a summary, comment or manifest: in Aidelix "verify" already
  means tested in the app. Say "held within these bounds", "checked every
  order of steps", or "the checker found a sequence that breaks it", and
  never drop the bounds from the sentence.
- **Never weaken a property to make it pass.** A property changes only when
  a person says the rule itself was written wrong.
- **The result is the checker's, not yours.** `ait proof run` and the server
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
model to explain it is rewritten. These sentences become `rule` and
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

List the source files in `sources`.

### 4. Give the callers more freedom than the API does, never less

Let callers arrive in any order, retry, run two requests at once and stop
half way, unless the code makes that impossible. A restriction the code does
not enforce hides the case that breaks the rule. Every simplification you do
make (a caller left out, a path not modelled, a bound on retries) goes in
`notCovered`, which is never empty.

### 5. Write a broken copy for every safeguard the model relies on

For each safeguard (a lock, a `greatest(...)`, a re-check, a unique index),
add a `Bug` constant that takes it out, and one `.cfg` per broken copy that
sets it. In `proof.json` each broken copy names its `config`, what it
`removes` in plain words, and the property it should break (`expect`). A
check you have never seen fail shows nothing.

### 6. Write a witness that the bounds reach the case

For the case each property is about (a real handoff, a refill during a
spend, a retry after a lapse), write an invariant that says it is never
reached, and a `.cfg` that checks it. The checker must break it: that shows
the bounds reach the case. Name it under `witnesses` with what it `shows`.
Bounds that never reach the interesting case pass for nothing.

### 7. Start small, then the full run

Start with the smallest bounds that reach the witness. Run
`ait proof doctor` once, then `ait proof run <slug> --quick` (translation,
broken copies and witnesses only), then the full `ait proof run <slug>
--json`. If the full run does not finish, try these in order before raising
any limit, and before cutting any bound you need for the witness:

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

### 9. Record the run

`ait proof run` prints the summary but keeps no raw checker log, and
`record_design_check_run` needs the log of the main run. Capture it with the
same jar and flags, from `verification/<slug>/`:

```sh
java -XX:+UseParallelGC -cp "${AIDELIX_TLA_JAR:-$HOME/.aidelix/tools/tla2tools-v1.7.4.jar}" \
  tlc2.TLC -deadlock -workers auto -config <main.cfg> <Spec.tla> > main.log 2>&1
```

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
the state a check guards, the check needs another look. Run it as it is,
read every change to the covered code since the check was last recorded,
update the model from the code, and rerun. Report each check as one of:

- **in sync**: nothing the model describes changed, and the check holds.
- **updated**: the code changed, the model now describes the new code, and
  the check holds. Show that a broken copy of the new code is still caught.
- **real defect**: the model describes the current code and the code breaks
  the property. Tell the counterexample in the code's words and file a bug
  ticket. This is a finding, not drift.
- **blocked**: the check could not be brought back in line or could not
  run. Say exactly why.

A check can be both updated and a real defect. Edit only the model, its
`.cfg` files and `proof.json`: never edit product code to make a check
pass. Change a property only when the promise changed on purpose, and cite
the evidence (the ticket, a doc comment, a test). Record every rerun with
`record_design_check_run`.
