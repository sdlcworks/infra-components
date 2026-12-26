# Packet RC1 — Reconcile PLAT-284 (convergence actors) into the acquisition estate

Single-packet bundle (no internal concurrency; index and sole sub-plan collapse into this file).

## Context

Two divergent lineages of default-composition, common ancestor `00bf44c`:

- **A (target, checked out)**: `2718f3e` = live designated carrier content — acquisition dialects (slack/gitlab/cloudflare/azure + unified github), six org-integrations, `_task-providers/` task-program cut, github-org enhancements, components 0.0.86 pin.
- **B (incoming)**: `7f6daa7` = PLAT-284 — `constructActor` on aws/gcloud/cloudflare/hetzner/mongodbatlas, realizations through injected `ctx.actor`, `_internal/*-provider.ts` helpers deleted.

Ratified verdict ledger: every A constituent transported; B's constituents transported except — B2 (SUBSYSTEM paragraph) re-homed via the pre-authored merged file below; B3 (task-program) deduplicated into `_task-providers/`; B10 (`memberAllocations` test line) re-homed into A's rewritten test; B4/B5/B6 retired (subsumed/stale); B7 retired subject to tsc proof.

## Classification

Non-destructive porting packet. Hazards: merge-resolution error silently dropping a constituent; eager `@pulumi/*` imports altering portable-account/build paths. Preconditions: worktree `/home/devbox/sw/default-composition-reconcile-pulumi` on branch `reconcile/pulumi-provider-worlds-20261210` at `2718f3e`. Down-path: delete the branch; nothing live is touched.

## Constraints

- Work ONLY in `/home/devbox/sw/default-composition-reconcile-pulumi`. Never touch any other worktree.
- This machine is not a build host: every install/test/tsc/bundle run goes through `/home/devbox/sw/oneoff-codebuild/run.sh` (`-s m`; step to `-s l` only after a resource failure). No local `bun install`, no local test runs.
- Do not push. Do not change `.js/package.json` pins (repin is a later gated task).

## Steps

### Step 1: Merge

`git merge --no-commit --no-ff 7f6daa7`. Expect conflicts in ~14 files. Resolve exactly:

| File | Resolution |
|---|---|
| `.js/package.json`, `.js/bun.lock` | take OURS (A, 0.0.86 pin) wholesale |
| `task-providers/task-program.ts` vs `_task-providers/task-program.ts` | keep only `_task-providers/task-program.ts`; first verify A's `_task-providers/task-program.ts` is byte-identical to B's `task-providers/task-program.ts` (`git show 7f6daa7:task-providers/task-program.ts | diff - _task-providers/task-program.ts`); if not identical, BLOCK |
| `_tests/github-organization/integration.test.ts` | take OURS (A), then apply B10 in Step 2 |
| `_tests/github-organization/provider.test.ts` | take OURS |
| add/add test conflicts: `provider-acquisition-instruction`, `provider-authoring-intent`, `redeemed-credential-material`, `world-capability-account` tests | take OURS |
| `providers/SUBSYSTEM.md` | replace entire file with `.ai/plans/reconcile-pulumi-provider-worlds-20261210/SUBSYSTEM.providers.merged.md` (byte-exact copy; pre-authored reconciled contract) |
| `providers/github/SUBSYSTEM.md`, `providers/github/index.ts` | take OURS |
| `artifact-registries/local-registry/index.ts`, `url-registers/local-ingress/index.ts` | take THEIRS (B — adds the `ProviderActor` type argument) |

Any conflicted file not in this table: BLOCK (name it; do not improvise).

If the merge resurrects `_tests/github-organization/test-preload.ts` or a `task-providers/` directory, remove them (retired constituents B6/B3). Confirm with `grep -rn "test-preload" _tests/ *.json .js/package.json 2>/dev/null` that nothing references the preload; a reference = BLOCK.

### Step 2: Re-home B10

In `_tests/github-organization/integration.test.ts` (A's rewritten test, provision context around what was `2718f3e`'s lines 307–322): add `memberAllocations: {}` to the provision context exactly as B did in `git show 7f6daa7 -- _tests/github-organization/integration.test.ts` (same field, A's surrounding shape). The components 0.0.88 provision context requires the field.

### Step 3: Extend the convergence-actor fixture (B2b)

In `_tests/providers/convergence-actor/fixture.ts`, the world-only list (B's line ~62) must also contain A's five new provider declarations. Derive the exact labels from the declarations added by `525cda8` (inspect `providers/` and `organization-integrations/` on the merged tree — expected: slack, gitlab, discord, google-workspace, tailscale; use the labels as the fixture's existing entries are spelled). Each expects no `constructActor` (undefined actor).

### Step 4: Commit the merge

One merge commit: `reconcile(PLAT-284): convergence actors join the acquisition estate`. Include the `.ai/plans/reconcile-pulumi-provider-worlds-20261210/` directory. End the message with:

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>

### Step 5: Verification (CodeBuild, local SDK tarballs)

Read `/home/devbox/sw/sdlcworks/worktrees/pulumi-provider-worlds/.ai/plans/pulumi-provider-worlds-20261210/02-composition.md` sections "SDK adoption and verification harness" (lines ~143–201) and "Task 0: Baseline", and reuse that harness verbatim: build the SDK tarballs from `/home/devbox/sw/sdlcworks/worktrees/pulumi-provider-worlds` (branch `feat/pulumi-provider-worlds` @ `9cd3bdb18`; read-only — build via CodeBuild with that worktree as source, never modify it), then run the merged tree's full `bun test` and `tsc --noEmit` in candidate mode (local tarballs override the 0.0.86 pin inside the build only; never commit a `file:` spec).

Acceptance:
- tsc exit 0; no diagnostic in any file neither lineage touched.
- Full test suite passes under the plan's baseline-comparison rule (02-composition.md defines it; A-tip baseline from Task 0 evidence or re-derive by also running the suite at `2718f3e` in the same build).
- `_tests/vm/gcloud-firewall-keeps-rules-apart.test.ts` (partial Pulumi mock) passes.
- The world-capability-account tests pass (portable account unchanged by eager `@pulumi/*` imports).
- `grep -rn "_internal/.*-provider" --include='*.ts' .` over estate sources returns no callers (helper retirement held through the merge).
- Convergence-actor fixture covers A's five world-only providers and passes.

If B7's retirement breaks tsc (missing `@sdlcworks/providers` path mapping in the github-organization tests), restore B's tsconfig `paths` hunk as a follow-up commit and note it.

### Step 6: Report

Return COMPLETE with: merged commit SHA, files resolved per table, fixture labels added, verification evidence (CodeBuild build ids, test/tsc exit codes, counts vs baseline), and observations. BLOCK on anything the table or acceptance criteria do not resolve.
