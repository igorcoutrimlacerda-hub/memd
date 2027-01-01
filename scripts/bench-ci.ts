/**
 * Gate determinístico de benchmarks offline (E10).
 *
 * Executa a lista fixa de benchmarks determinísticos/sintéticos sem rede e sem
 * LLM, cada um em processo próprio (sem shell), preservando o exit code real.
 * Qualquer exit code != 0, sinal ou timeout é falha do gate e é propagado no
 * código de saída (nunca força exit 0 e não mascara falhas).
 *
 * Uso:
 *   bun scripts/bench-ci.ts [--json] [--timeout-ms=<ms>]
 *
 * `--json` imprime apenas o resultado estruturado
 * `{ ok, exitCode, results: [{ benchmark, command, exitCode, passed, ... }] }`,
 * sem saída bruta dos benchmarks (resumo sanitizado).
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BENCH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface BenchCommand {
  benchmark: string;
  script: string;
  args?: string[];
}

export interface BenchResult {
  benchmark: string;
  command: string;
  exitCode: number;
  passed: boolean;
  signal: string | null;
  timedOut: boolean;
  error?: string;
}

export interface SpawnOutcome {
  status: number | null;
  signal?: string | null;
  error?: { code?: string; message?: string } | null;
  timedOut?: boolean;
}

export interface BenchSpawnContext {
  timeoutMs: number;
  cwd: string;
  runtime: string;
}

export type BenchSpawner = (command: BenchCommand, context: BenchSpawnContext) => SpawnOutcome;

export interface RunBenchGateOptions {
  commands?: BenchCommand[];
  spawn?: BenchSpawner;
  timeoutMs?: number;
  runtime?: string;
  cwd?: string;
  log?: (line: string) => void;
}

export interface BenchGateResult {
  ok: boolean;
  exitCode: number;
  results: BenchResult[];
  failed: string[];
  summary: string;
}

/** Lista fixa/minimalista offline: `alias-recall` roda na fixture congelada (sem `--live`). */
export const DEFAULT_BENCHMARKS: BenchCommand[] = [
  { benchmark: "run", script: "bench/run.ts", args: ["--json"] },
  { benchmark: "strategies", script: "bench/strategies.ts", args: ["--json"] },
  { benchmark: "experience", script: "bench/experience.ts", args: ["--json"] },
  { benchmark: "attention", script: "bench/attention.ts", args: ["--json"] },
  { benchmark: "attention-sim", script: "bench/attention-sim.ts", args: ["--json"] },
  { benchmark: "coordination", script: "bench/coordination.ts", args: ["--json"] },
  { benchmark: "cognition", script: "bench/cognition.ts" },
  { benchmark: "continuity", script: "bench/continuity.ts", args: ["--json"] },
  { benchmark: "caaa", script: "bench/caaa.ts", args: ["--json"] },
  { benchmark: "snapshot", script: "bench/snapshot.ts", args: ["--json"] },
  { benchmark: "alias-recall", script: "bench/alias-recall.ts", args: ["--json"] },
];

export const DEFAULT_TIMEOUT_MS = 120_000;

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};

export function spawnExitCodeForSignal(signal: string | null | undefined): number {
  if (!signal) return 1;
  const num = SIGNAL_NUMBERS[signal] ?? 0;
  return num > 0 ? 128 + num : 1;
}

export function defaultBenchSpawner(command: BenchCommand, context: BenchSpawnContext): SpawnOutcome {
  const args = [command.script, ...(command.args ?? [])];
  const result = spawnSync(context.runtime, args, {
    cwd: context.cwd,
    env: process.env,
    encoding: "utf8",
    timeout: context.timeoutMs,
    killSignal: "SIGTERM",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = error?.code === "ETIMEDOUT";
  return {
    status: result.status,
    signal: result.signal ?? null,
    error: error ? { code: error.code ?? "spawn_error", message: error.message } : null,
    timedOut,
  };
}

function normalizeOutcome(
  command: BenchCommand,
  outcome: SpawnOutcome,
): { result: BenchResult; raw?: string } {
  const base = {
    benchmark: command.benchmark,
    command: [command.script, ...(command.args ?? [])].join(" "),
  };
  if (outcome.timedOut || outcome.error?.code === "ETIMEDOUT") {
    return {
      result: {
        ...base,
        exitCode: 124,
        passed: false,
        signal: outcome.signal ?? null,
        timedOut: true,
        error: "timeout",
      },
    };
  }
  if (outcome.error) {
    return {
      result: {
        ...base,
        exitCode: 127,
        passed: false,
        signal: outcome.signal ?? null,
        timedOut: false,
        error: outcome.error.code ?? "spawn_error",
      },
    };
  }
  const signal = outcome.signal ?? null;
  if (outcome.status === null || typeof outcome.status !== "number") {
    return {
      result: {
        ...base,
        exitCode: spawnExitCodeForSignal(signal),
        passed: false,
        signal,
        timedOut: false,
        error: signal ? `signal:${signal}` : "exit_code_ausente",
      },
    };
  }
  const exitCode = Math.max(0, Math.min(255, Math.trunc(outcome.status)));
  return {
    result: {
      ...base,
      exitCode,
      passed: exitCode === 0,
      signal,
      timedOut: false,
    },
  };
}

export function runBenchGate(options: RunBenchGateOptions = {}): BenchGateResult {
  const commands = options.commands ?? DEFAULT_BENCHMARKS;
  const spawner = options.spawn ?? defaultBenchSpawner;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const runtime = options.runtime ?? process.execPath;
  const cwd = options.cwd ?? BENCH_ROOT;
  const log = options.log ?? (() => {});

  const results: BenchResult[] = [];
  for (const command of commands) {
    const outcome = spawner(command, { timeoutMs, cwd, runtime });
    const { result } = normalizeOutcome(command, outcome);
    results.push(result);
    if (result.passed) {
      log(`[ok] ${result.benchmark} (exit 0)`);
    } else {
      const extra = [
        result.exitCode !== 0 ? `exitCode=${result.exitCode}` : null,
        result.signal ? `signal=${result.signal}` : null,
        result.timedOut ? "timedOut" : null,
        result.error && result.error !== "timeout" ? `error=${result.error}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(" ");
      log(`[falha] ${result.benchmark} (${extra})`);
    }
  }

  const failed = results.filter((result) => !result.passed).map((result) => result.benchmark);
  const firstFailure = results.find((result) => !result.passed);
  const exitCode = firstFailure
    ? Math.max(1, Math.min(255, firstFailure.exitCode || 1))
    : 0;
  const ok = exitCode === 0 && failed.length === 0;
  const summary = `bench:ci ${ok ? "OK" : "FALHOU"}: ${results.length - failed.length}/${results.length} benchmarks`;
  return { ok, exitCode, results, failed, summary };
}

function parseTimeout(argv: string[]): number {
  const raw =
    argv.find((arg) => arg.startsWith("--timeout-ms="))?.slice("--timeout-ms=".length) ??
    (() => {
      const index = argv.indexOf("--timeout-ms");
      return index >= 0 ? argv[index + 1] : undefined;
    })();
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(parsed, 600_000);
}

function main(): void {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const timeoutMs = parseTimeout(argv);
  const gate = runBenchGate({
    timeoutMs,
    log: json ? undefined : (line) => console.log(line),
  });
  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: gate.ok,
          exitCode: gate.exitCode,
          results: gate.results,
          failed: gate.failed,
          summary: gate.summary,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(gate.summary);
    if (!gate.ok) {
      console.log(`Falha em: ${gate.failed.join(", ")}`);
    }
  }
  process.exit(gate.exitCode);
}

if (import.meta.main) {
  main();
}
