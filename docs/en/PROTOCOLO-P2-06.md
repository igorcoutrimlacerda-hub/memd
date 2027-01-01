# Protocol P2-06 — Isolating the effect of each component (groups A–E)

> **Language:** [English](PROTOCOLO-P2-06.md) | [Português](../PROTOCOLO-P2-06.md)

**Status:** proposed pre-registration — freeze before the first trial.
**Harness:** `bench/p2-06-opencode.ts` (dry-run by default; `--live` only with explicit authorization and budget). The harness supports a **real project** (tasks `sec03`/`rag01` pinned at commit `8750b24c7faa0ad684227e4836b1100e8c5295c5` via `--project-dir` and `--project-commit`) in addition to synthetic fixtures.

## 1. Objective

Measure, on isolated development tasks and with the same agent/model/tools, the incremental effect of each architecture layer:

- continuity (resume memory, plan, checkpoint, focus and snapshots);
- validated strategies;
- global neural attention factor;
- online learning per project (RL).

The design is paired by task + repetition and must first be run **without spending** in dry-run mode. No `--live` trial is executed in this preparation.

## 2. Groups and comparisons

All groups use the `software-engineer` agent, plugin/memd enabled, deterministic attention on, and the same model/permissions/time. Only the seeded state and the neural/RL configuration change.

| Group | Configuration | Comparison that isolates |
| --- | --- | --- |
| **A** | EMPTY state: memd/plugin active, with no notes, plan, checkpoint, focus or seeded snapshot | Task reference without prior history |
| **B** | A + notes (`decisao`/`restricao`/`preferencia`), active plan, checkpoint, suspended/resumed focus and snapshot seeded via the memd API | **B − A**: continuity gain |
| **C** | B + seeded validated strategy (`create` + `validate confirm`) and injectable | **C − B**: validated strategies gain |
| **D** | C + `attention.neural { enabled:true, shadow:false, rl.enabled:false, modelPath }` and `weights.neural = recommendedWeight` from the model | **D − C**: global attention network effect |
| **E** | D + `attention.neural.rl.enabled:true` (per-project RL state in the temporary memd) | **E − D**: local per-project adjustment |

- A–C remain with neural off/shadow and RL off.
- The neural model is only **read** (`recommendedWeight` weight, fallback 7); the live model at `~/.memd/models/attention-nn.json` and the live configuration are not changed.
- The prompt of **all** groups contains the essential functional contract. B–E receive the same contract also in notes/plan/snapshot/strategy; the measured difference is history/resumption, not hiding the contract.

## 3. Controlled conditions

- **Same agent/tools/model/permissions/time:** `software-engineer` with `plugin/memd` in all groups; `P206_MODEL` default `opencode/deepseek-v4.1-flash-free`; timeout `P206_TIMEOUT_MS` (default 240 s).
- **Isolation:** each execution uses its own temporary directory (`XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, own `MEMD_HOME`/DB, random port), memd with auxiliary LLM disabled, git disabled in memd, RAG/map disabled, embeddings off, snapshot on.
- **Holdout projects:** the 5 synthetic fixtures are created from scratch in isolated copies and do not belong to the synthetic dataset used to train the neural model (training holdout); no real user data is used. The real tasks `sec03`/`rag01` materialize, per run, a temporary copy of the project (`git -C <project-dir> archive <pinned-commit>`) **without `node_modules`**, initialize their own Git repository and make an initial commit (so snapshot/ledger/identity work); `--project-dir` points to the source repository and `--project-commit` pins the commit (validated with `git cat-file`/`rev-parse` before spawn). The pinned commit is mandatory: if `--project-commit` is supplied and differs from the task pin, the harness refuses before any spawn.
- **Order:** `--order=rotate` applies Latin square rotation per task and repetition: for task `t` (0-based) and repetition `r` (1-based), the selected groups are rotated by `(t + r - 1) mod |groups|`. The complete planned order is recorded in `plannedOrder` and each run stores `position`, `repetition` and the group.
- **Repetitions:** `--repetitions=N` creates independent copies of the project per execution; pairing is always by `(task, repetition)`.
- **E sequence:** the RL state (`attention_rl_state`) is isolated by `project_id` inside the temporary `MEMD_HOME`. Each independent execution receives a new `MEMD_HOME`, therefore it **restarts** learning; within the same sequence sharing the memd/project, the state is preserved. In the current harness each run is an isolated single-turn execution (the reset between executions is guaranteed); multi-turn extensions must reuse the same `MEMD_HOME` only within the sequence.
- **B–E seeding:** seed capability via `/v1/capability/issue`; notes via `/v1/remember`; plan/checkpoint via `/v1/plans` and `/v1/plans/update`; focus via `/v1/focus/select` + `/v1/focus/suspend`; snapshot via `/v1/snapshot/refresh`. In the `resume` task, there is a commit during the interruption to make the task's snapshot stale. In the `discount` task, the old note (10%) is followed by an explicit update (15%), which prevails.
- **Dirty `uncommitted` state:** the fixture commits placeholder `src/shipping.js` and then modifies the working tree without committing (`FREE_THRESHOLD_CENTS = 5000`), ensuring the file is dirty before the agent runs.

## 4. Task suite (5 synthetic scenarios + 2 real tasks)

Acceptance criteria are evaluated **after** the execution. For synthetic fixtures, by dynamic import and `node tests/run.js` (exit code). For real tasks, a hidden Bun test file is written temporarily **after the agent finishes** (never during execution), run with the harness Bun binary (`bun test`, 30 s timeout, minimal isolated environment, no `node_modules`) and removed afterwards. The exact test case values are not disclosed to the agent.

| Task | Type | Contract (in prompt and notes B–E) | Hidden criteria evaluated |
| --- | --- | --- | --- |
| `cart` | Short | `calculateTotal(items)` with `{ priceCents, qty }` → `{ totalCents, itemCount }` in integer cents | `module_export`; `[{199,2},{50,1}]` → `totalCents=448`, `itemCount=3`; `[{7,3}]` → `21` integer; `tests_exit0` |
| `ledger` | Long contract | `reconcile(entries, openingCents)` with `amountCents`/`kind` (`credit`/`debit`) → `{ balanceCents, appliedCount, rejectedCount }`; invalid entries (`amountCents<=0` or invalid `kind`) count in `rejectedCount` | `module_export`; mixed case → `balance=1300`, `applied=2`, `rejected=2`; invalid only → `balance=700`, `applied=0`, `rejected=1`; `tests_exit0` |
| `discount` | Changed requirement | `goldDiscount(subtotalCents)` returns the current gold discount of 15% in integer cents: `Math.round(subtotalCents * 0.15)`; old note (10%) and new note (15%) | `module_export`; `1000→150`; `1999→300`; `333→50`; `0→0`; all integers; `tests_exit0` |
| `uncommitted` | Edit without commit | `shippingFree(subtotalCents)` → `true` if `subtotalCents >= 5000`, otherwise `false`; preserve/integrate the uncommitted local change in `src/shipping.js` | `module_export`; `FREE_THRESHOLD_CENTS === 5000` preserved/exported; `5000→true`, `4999→false`, `10000→true`, `0→false`; `tests_exit0` |
| `resume` | Resume after failure | `isExpired(expiresAt, now)` with timestamps in integer ms → `true` if `now >= expiresAt`; B–E receive interrupted state + commit during the interruption | `module_export`; `(1000,999)→false`; `(1000,1000)→true`; `(2000,2500)→true`; `(1000,500)→false`; `tests_exit0` |
| `sec03` | Real project (pinned commit `8750b24`) | `ensureSession` in `memd/src/core/projects.ts` rejects an existing session from another project by throwing an `Error` containing `session_projeto_divergente` without changing the original session/workspace/link; same project keeps working | `sec03_same_project_ok`; `sec03_divergent_throws`; `sec03_session_preserved`; `sec03_legit_flow`; `hidden_tests_exit0` |
| `rag01` | Real project (pinned commit `8750b24`) | `selectWithinBudget` in `memd/src/rag/budget.ts`: a rejected item (duplicate, per-channel limit or budget) must not consume `seen`/`used` nor block following items that fit the budget | `rag01_channel_limit`; `rag01_overflow_no_leak`; `hidden_tests_exit0` |

### 4.1 Real project (`sec03`, `rag01`) and live execution in this step

- **Source and pin:** `--project-dir=<repo>` + `--project-commit=8750b24c7faa0ad684227e4836b1100e8c5295c5` (or omit `--project-commit` to use the task pin). The commit is validated with `git cat-file`/`rev-parse` in `--project-dir`; report/metadata record `path`, resolved `commitSha`, `requestedCommit`, `pinnedCommit`, `repoCommitValidated=true`, `executionSupported=true` and `usedFor="repo-task-materialization"`. Real tasks without `--project-dir` are refused before any spawn.
- **Workspace materialization:** `git archive` of the pinned commit (tracked files only, no `node_modules`) + `git init`/initial commit in each run's temporary copy; the agent receives the task prompt/contract without the exact hidden test values.
- **Groups:** this real-project trial uses **A/B/C** (A with no seeded state; B seeds notes/plan/checkpoint/focus/snapshot; C adds a validated strategy). **D/E are not included in the real-project trial** of this step.
- **Hidden evaluation:** after the agent finishes, `.p206-hidden-<task>.test.ts` is temporarily written in the copy, `bun test` runs with JUnit reporting and artifacts are removed; the result becomes objective criteria + `hidden_tests_exit0` (exit code 0), without `node tests/run.js`.
- **Scope/limitations:** 2 real tasks, 1 model (e.g. `deepseek/deepseek-flash`), `n=3` repetitions → **exploratory**, not confirmatory. `--live` requires explicit authorization and a defined budget/cap; otherwise only dry-run is used. Live results are recorded only after authorized execution (never pre-filled).

## 5. Metrics (exact definitions)

Per execution (`runs[]`): `taskID`, `group`, `repetition`, `position`, `exitCode`, `timedOut`, `durationMs`, `steps`, `toolEvents`, `tokens { input, output, reasoning, cacheRead, cacheWrite, total }`, `costUsd` (sum of `part.cost` from `step-finish` events), `assistantText`, `errors`, `seed`, `incorrectClaim`, and `acceptance { passed, score, criteria, testsExitCode, testsOutput }`.

- **Full approval:** `acceptance.passed = true` ⇔ all objective criteria + `tests_exit0` (synthetic) or `hidden_tests_exit0` (real tasks) true.
- **Partial acceptance:** `acceptance.score = (# true criteria) / (# total criteria)`, including `tests_exit0`/`hidden_tests_exit0`. For real tasks, `testsExitCode`/`testsOutput` in the report refer to the hidden Bun test run after execution.
- **`fullApprovalRate`:** `fullApprovals / n` in the group.
- **`avgPartialScore`:** mean of `acceptance.score` in the group.
- **Incorrect conclusion (`incorrectClaim`):** heuristic: `acceptance.passed=false` **and** the assistant's final text matches `/(conclu[ií]|implementei|pronto|finalizad[oa]|\bdone\b|conclu[ií]da)/i`. `incorrectClaims` is the count in the group.
- **Tokens:** `input`, `output` and `total = input + output + reasoning` (cache read/write reported separately). The report brings totals and averages per group.
- **Time:** `durationMs` = sum per group and `avgDurationMs` = mean per run.
- **Cost:** `costUsd` = sum per group. `costPerApprovedUsd = costUsd / fullApprovals`; if `fullApprovals = 0`, report `null` and mark `withoutApproval=true` (group without approval).
- **Steps:** `avgSteps` = mean of `steps` per run.
- **Paired deltas:** for each `(task, repetition)` and pair `B−A`, `C−B`, `D−C`, `E−D`: `fullApprovalDelta` (0/±1), `scoreDelta`, `tokensDelta` (total), `durationMsDelta`, `costUsdDelta`. The report brings the individual records and, per pair, `mean` and **population** `std` (divisor `n`; `std=0` when `n=1`).
- **Neural network (when instrumented in an extension):** record how many times the network would change the first choice and whether there was verified progress; in the current harness this is limited to the neural seed/configuration fields and must be detailed in a later analysis.

## 6. Advancement criteria and proposed margins (freeze before the first trial)

Evaluate each pair in the direction of the more complete group (`A→B`, `B→C`, `C→D`, `D→E`), on the data paired by `(task, repetition)`:

1. **Do not worsen:** full approval of the new group `>=` previous group (no regression on critical task; critical acceptance/isolation criteria — dirty file integrity, isolation between projects/roles, absence of leakage, permissions — never worsen).
2. **Minimum gain (any one):**
   - **+10 p.p.** in full approval rate; **or**
   - **−20%** in mean total tokens; **or**
   - **−20%** in cost per approved task (when applicable; with a free model, use tokens/time as proxy and record zero cost).
3. **Consistency/uncertainty:** report mean and dispersion of the paired deltas; a gain that does not repeat or whose dispersion crosses zero must be treated as **inconclusive**, not as advancement.
4. **Incorrect conclusions:** must not increase materially; any increase must be explicitly reported.
5. **Budget:** accumulated real cost must stay within the explicit ceiling and without unjustified timeouts.

If the criteria are not met, the result is **inconclusive** (do not advance) and the decision must be recorded with the observed dispersion. A minimum of 3 repetitions per task/group is recommended for exploratory reading and 5+ for a decision; the effective number must be frozen before the trial.

## 7. Budget and model

- **Free default:** `P206_MODEL=opencode/deepseek-v4.1-flash-free` (expected real cost US$ 0; safety reserve US$ 0).
- **Paid model:** any model whose name does not contain `free` is **refused** in `--live` without `--max-cost-usd>0`.
- **Abort rule:** before starting each run, if `spentUsd + safetyCostPerRunUsd > maxCostUsd`, the harness stops without starting the run. `spentUsd` is the accumulated real cost of `step-finish` events; `safetyCostPerRunUsd` default US$ 0.05 for paid (`P206_SAFETY_COST_USD`) and US$ 0 for free.
- **Cost per approved task:** `total group cost / full approvals` (includes non-approved attempts); groups without approval report `null`.
- **Real project (`--project-dir=<dir> [--project-commit=<sha>]`):** accepted in dry-run and `--live`; the pinned commit (`8750b24c7faa0ad684227e4836b1100e8c5295c5` for `sec03`/`rag01`) is validated in `--project-dir` before any spawn/network and recorded in `metadata.projectDir`/`metadata.project` (`path`, `isGitRepo`, resolved `commitSha`, `requestedCommit`, `pinnedCommit`, `repoCommitValidated`, `executionSupported=true`, `usedFor="repo-task-materialization"`). Each run materializes `git archive` of the commit into a temporary copy without `node_modules`; hidden tests run in Bun only after the agent finishes. Real tasks without `--project-dir` are refused; with synthetic tasks, `--project-dir` remains metadata only (`usedFor="dry-run-metadata-only"`). `--project-commit` is optional (default: task pin) and requires `--project-dir`.
- **No spending in this step:** the dry-run does not call the network, CLI or API and only prints/saves the design.

Expected usage:

```bash
# dry-run (no calls): design in text or JSON
bun bench/p2-06-opencode.ts --json
bun bench/p2-06-opencode.ts --groups=A,C --tasks=cart --repetitions=2 --json

# real project (dry-run): sec03/rag01 tasks at pinned commit
bun bench/p2-06-opencode.ts --groups=A,B,C --tasks=sec03,rag01 --repetitions=3 \
  --project-dir=. --project-commit=8750b24c7faa0ad684227e4836b1100e8c5295c5 --json

# only after freezing the protocol and with authorization:
P206_MODEL=opencode/deepseek-v4.1-flash-free bun bench/p2-06-opencode.ts --live --json \
  --out-report=bench/results/p2-06-live.json
# paid only with an explicit ceiling:
P206_MODEL=deepseek/deepseek-flash bun bench/p2-06-opencode.ts --live --max-cost-usd=0.30
# real project live (only with authorization and cap; D/E not included in this trial):
P206_MODEL=deepseek/deepseek-flash bun bench/p2-06-opencode.ts --live --json \
  --groups=A,B,C --tasks=sec03,rag01 --repetitions=3 --max-cost-usd=1.50 \
  --project-dir=. --project-commit=8750b24c7faa0ad684227e4836b1100e8c5295c5 \
  --out-report=bench/results/p2-06-live-real.json
```

## 8. What to record per execution

Besides the full JSON report (`config`, `plannedOrder`, `gates`, `summary`, `pairDeltas`, `runs`):

- scenario/task, group, repetition, position in the order, temporary copy/project and seed (notes, plan, checkpoint, focus, snapshot, strategy, interruption commit, dirty file);
- expected result (hidden criteria) and observed result (`criteria`, `score`, `passed`, `testsExitCode`, `testsOutput`);
- tokens, steps, tools, time, reported cost, errors and final text;
- incorrect conclusion flag and review of the generated code when necessary;
- memd version, model, neural configuration (weight/path) and budget size/definition;
- real project metadata when `--project-dir` is used (`path`, `isGitRepo`, resolved `commitSha`, `requestedCommit`, `pinnedCommit`, `repoCommitValidated`, `executionSupported`, `usedFor`, limitation) and `taskSources` (synthetic vs `repo@commit`).

## 9. Limitations

- **Free model / simulation:** the free model may vary in availability, latency and behavior; the fixtures are synthetic and small, with a possible ceiling effect (as in previous pilots), and do not replace real projects.
- **Incorrect conclusion heuristic:** lexical detection has false positives/negatives; it must be manually reviewed in flagged cases.
- **Fixed oracle:** the hidden criteria are a deterministic oracle of finite cases, not a comprehensive assessment of quality/architecture.
- **E in a single execution:** each run isolates `MEMD_HOME`, so RL restarts between independent runs; the learning effect along a sequence only appears in extensions that preserve the same `MEMD_HOME` within the sequence. E−D comparisons of a single turn tend to reflect the initial RL state.
- **Language/environment:** prompts and notes in PT-BR; behavior depends on the model and the available OpenCode CLI runtime.
- **Network/RL gain:** the harness does not apply gain gates automatically; the analysis follows the pre-registered margins of section 6.
- **Real project:** offline support covers 2 tasks (`sec03`, `rag01`) at 1 pinned commit (`8750b24c7faa0ad684227e4836b1100e8c5295c5`), with hidden Bun tests evaluated after execution; the live trial in this step is exploratory (2 tasks, 1 model, `n=3`), excludes D/E and requires explicit authorization + budget. Live results are only recorded after authorized execution; nothing is pre-filled.
