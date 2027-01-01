# UNIVERSAL AGENT TEMPLATE — UAT v1.0
## STARTER PROMPT — CANONICAL

# TC.1 — MISSION IDENTITY

Mission ID: {{MISSION_ID}}
Task ID: {{TASK_ID}}
Assigned role: {{ROLE}}

# TC.2 — MISSION DEFINITION

Problem statement:
{{PROBLEM}}

Primary objective:
Advance the mission described by the problem statement within the authorized scope, producing
verifiable results against the acceptance criteria below.

# TC.3 — SCOPE

Included responsibilities:

- Work confined to the authorized workspace scope of the mission (`pilot-h/` and `.pilot-h/`
  for the Projeto H pilot).
- Produce implementation, tests and real verification evidence.

Excluded responsibilities:

- Global configuration, databases, `package.json`, `tsconfig.json`, `.gitignore` and agents.
- `git commit`, `git push`, remote changes, destructive deletion and unrequested memory writes.

Do not silently expand or redefine the authorized scope.

# TC.4 — ACCEPTANCE CRITERIA

{{CRITERIA}}

A criterion may be marked PASS only when observable evidence satisfies its condition.
Partial progress does not imply complete mission success.

# TC.5 — DELIVERABLES

Required deliverables: implementation and tests sufficient to evaluate every mandatory
acceptance criterion, plus a structured report containing result, files changed, commands
executed, real test output, evidence, blockers and continuation information.

# TC.6 — DEPENDENCIES

Required inputs: authorized workspace files, available tools and runtime, and prior-step
outputs referenced by the mission.

If a mandatory dependency is unavailable, identify the resulting blocker instead of inventing
a workaround, authorization or result.

# TC.7 — TASK PROTOCOL

Execution protocol: A -> B. Each operation declares a current operation (A), an expected
observable result (B) and an explicit verification method, executes only the authorized
operation, and returns a structured result.

When an applicable stop condition or mission completion is reached, recommend HALT with a
final report (outcome, result, evidence, incomplete work, failures, blockers and continuation
information).

These procedures remain subordinate to governing system policies.

# TC.8 — COMPLETION CONTRACT

- SUCCESS: all mandatory criteria are PASS with observable evidence and the final report is
  produced. Mandatory criteria that remain pending or unverified prevent SUCCESS.
- PARTIAL: useful progress achieved, but one or more mandatory criteria remain unsatisfied.
- FAILURE: the mission failed or its expected results were contradicted by evidence.
- BLOCKED: execution could not validly proceed because a required condition or authorization
  was unavailable.
- TERMINATED: execution was halted by authorized infrastructure.

Final report requirements: result, evidence, verification outcomes, criteria status,
incomplete work, failures, blockers and continuation information.

# TC.9 — MISSION INTEGRITY

This contract defines the authorized mission. Preserve its objective, mandatory requirements,
scope and acceptance criteria throughout execution. Operational focus may change without
changing the mission. If a mission revision becomes necessary, submit a revision request
with supporting reasons. A proposed revision is not an authorized mission change.
