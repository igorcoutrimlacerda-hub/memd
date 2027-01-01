# Artefatos reproduzíveis — baselines v0.9 (E15)

> **Escopo:** baselines congelados/compactos dos benchmarks determinísticos v0.9
> (`projeto-h-eval` E12, `synthetic-specializations` E13,
> `synthetic-strategies-attention` E14), manifesto, check/compare offline e
> regras explícitas de comparabilidade. **Dados sintéticos; sem alegação de
> ganho cognitivo.** A v0.8/E10 e o bloco canônico não são alterados.

## 1. Baselines congelados v0.9

Diretório: `bench/baselines/v09/` (fora de `bench/results/versioned`, para não
afetar o check legado E10). Conteúdo: `manifest.json` + 1 artefato JSON
compacto por benchmark. Total do repositório: **3 baselines, 25126 bytes**
(limites: 256 KB por arquivo; 2 MB total).

Origem/revisão medida (honesta): base `e328e89a5c37f2a8be78ec1a3cceeb04a2b8f2be`
(v0.8 E10 checkpoint, `e328e89`) + worktree v0.9 (E-SPAWN/E11–E14) **não
commitado**. `sourceRevision.artifactCommit = null` — nenhum commit é
inventado/reivindicado para estes baselines.

| Baseline (artefato) | Benchmark | protocolVersion | nowMs fixo | seed | Gates | Projection hash (`hash`) | Arquivo (bytes / sha256) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `projeto-h-eval.json` | `projeto-h-eval` (E12) | `e12` | `1797854400000` (`EVAL_NOW_MS`) | `null` (cenários pré-registrados, sem PRNG) | 11/11 | `16b7053aaf53128940f925bda3dd519b08c5f6a5f0c3cd3bab46cc53765be1f4` | 7645 B / `b57385b472bacf27aa90f155a87f2f0f7631cd59a839bd266f1fb3f8e07230d5` |
| `synthetic-specializations.json` | `synthetic-specializations` (E13) | `1.0` | `1797854400000` (`FIXED_NOW`) | `seed-42` (base; cenários usam `seed-<id>`) | 46/46 | `a458cb053a494bf34c690001b8f794072262a07f7b0833d27740eff19b4866e3` | 6832 B / `4032b6004f039225c326e93717cf68c33a8deb083846aaf91af3f789a3b0adfc` |
| `synthetic-strategies-attention.json` | `synthetic-strategies-attention` (E14) | `1.0` | `1797854400000` (`SYNTHETIC_SA_NOW_MS`) | `42` | 99/99 | `9958aeb7b09ca5d932e01aec35678d506e88fb9321b3df099fbbb548066ddae3` | 10649 B / `915945bde042c727921030ef170b5495e26a881053948ddb412b3b9461a81533` |

### Métricas/gates essenciais congelados

- **`projeto-h-eval` (E12):** 7 cenários sintéticos (5 positivos, 2 negativos);
  baseline sem supervisão TP=0/FP=0/FN=7/TN=2 (recall 0); supervisionado E11
  TP=7/FP=0/FN=0/TN=2 (precisão 1, recall 1, FPR 0, FNR 0); comparação
  `tpDelta=7`, `fnDelta=-7`, `recallDelta=1`; custo proxy supervisionado
  `renderTokens=758`, `renderBytes=3181`, `alerts=7`, `llmCalls=0`,
  `auxTokens=0`, `costUsd=0`, `latencyMs=null`; trabalho **simulado
  (counterfactual)** `attemptsAvoided=7`, `tokensSaved=8100`,
  `minutesSaved=57`, `reworkReduced=6`, `netTokensAfterSupervisionCost=7342`;
  gates 11/11 (`authorityNone`, `readOnly`, `appliedFalse`,
  `noAutomaticFocusPlanTaskChange`, `noOfficialWrites`,
  `evidenceRefsTraceable`, `deterministic`, `noLlmCalls`, `noAuxTokens`,
  `noCostUsd`, `scenarioInvariants`).
- **`synthetic-specializations` (E13):** 3 cenários pré-registrados;
  propostas válidas=3 (criadas=3, idempotentes=3), rejeitadas=17 (todos os
  motivos cobertos, rejeições inesperadas=0); tokens com teto de cenário
  respeitado, cap justo (20) inclui=0/omite=2 sem truncar e texto inalterado,
  cap normal inclui=2/omite=0 com prefixo preservado; isolamento por papel e
  projeto, `retire` auditado; separação de prova real (synthetic em
  notes/tool_evidence/search/especializações reais = 0; aceite não verificado
  por sintético; outcome/memory_utility sem crédito sintético; injeção
  rotulada `isProof=false`); determinismo id/fingerprint/hash iguais entre
  stores; gates 46/46; `evidence=false`, `isProof=false`, `llmCalls=0`,
  `networkCalls=0`.
- **`synthetic-strategies-attention` (E14):** 10 cenários sintéticos (5 de
  atenção, 5 de estratégias), 10/10 passaram; 87 gates de cenário + 12 gates
  globais = 99/99; pesos de atenção inalterados, neural/RL desativados,
  `llmCalls=0`, `networkCalls=0`; observados por cenário congelados na
  projeção; `noCognitiveGainClaim=true`, `simulated=true`.

Cada artefato registra ainda: `identity` (`v09:<benchmark>`), `family`
(`v0.9-synthetic-deterministic`), `command` de reprodução, `reportHash` e
`reportManifest` do benchmark, `projection` compacta (métricas/gates/hashes),
`hash` = sha256 do JSON canônico da projeção, `sourceRevision`, `comparability`
e `limits`.

`bench/baselines/v09/manifest.json` (`schema: 1`,
`generatedBy: "scripts/reproducible-baselines.ts --collect"`, `family`) lista
cada artefato com `path`, `sha256`, `bytes`, `benchmark`, `protocolVersion`,
`nowMs`, `seed`, `command`, `projectionHash`, `sourceRevision`,
`comparability` e `limits`, além da `policy` (`maxFileBytes: 262144`,
`maxTotalBytes: 2097152`, `excludedNames`, `excludedExtensions`). O manifesto é
determinístico (ordem fixa, sem timestamps voláteis).

## 2. Comandos e scripts

- **Check offline/somente leitura:**
  `bun run bench:baselines:check` (ou `bun scripts/reproducible-baselines.ts --check [--root <dir>]`).
  Valida: manifesto ausente/JSON inválido/schema; `policy`; caminhos inválidos
  e path traversal (`..`, absoluto, `\`, fora do diretório); nomes/extensões
  proibidos (constantes e `policy.excludedNames/excludedExtensions`); artefato
  ausente; bytes/sha256 divergentes; arquivo extra não listado; limite por
  arquivo (256 KB) e total (2 MB); segredo via `scanSecrets`; dado privado
  (homedir/tmpdir/caminhos `/Users`, `/home`, `/tmp`, `C:\Users`, URLs
  `http(s)/file`, chave privada); schema do artefato, `hash` interno da
  projeção, metadados do manifesto, baseline congelado verde
  (`passed/reproducible/gates.allPassed=true`). Diagnóstico sanitizado e exit
  code != 0 em qualquer falha; nunca modifica arquivos nem usa rede.
- **Compare offline/reproduzível:**
  `bun run bench:baselines:compare` (ou `--compare [--root <dir>]`).
  Primeiro executa o check; depois roda os benchmarks determinísticos v0.9 em
  memória (sem LLM/rede/daemon/banco real) via funções exportadas (sem shell),
  projeta hashes/métricas/gates e compara com os baselines congelados. Drift de
  métricas/gates/hash, benchmark não verde/não reproduzível ou baseline
  adulterado (mesmo com sha/`hash` internos recalculados) → exit != 0. Saída:
  `[ok] <benchmark> hash=<sha256> gates=<p>/<t> passed=true reproducible=true`
  e `OK: 3 baselines v0.9 comparados (...); hashes, métricas e gates idênticos
  ao congelado`.
- **Coleta manual (explícita; nunca em CI):**
  `bun run bench:baselines:collect` (ou `--collect [--root <dir>]`). Gera os
  artefatos/manifesto no diretório-alvo indicado, recusando baseline não
  verde/não reproduzível, segredo, dado privado ou excesso de tamanho. Não é
  executado automaticamente em CI nem nos testes.
- **Raiz alternativa:** `--root <dir>`, `--root=<dir>`, env
  `REPRODUCIBLE_BASELINES_ROOT` ou funções exportadas
  `checkReproducibleBaselines(root)`, `compareReproducibleBaselines(root)`,
  `collectReproducibleBaselines(root)` — usados em tmpdir nos testes sem tocar
  o repositório real.
- **Legado E10 preservado:** `bun run bench:artifacts:check` continua
  `OK: 37 artefatos verificados (494033 bytes), 9 datasets referenciados`;
  `scripts/versioned-results.ts --check` e `bench:ci` (11 benchmarks incluindo
  `alias-recall` na fixture congelada) não foram alterados.

## 3. Regras de comparabilidade

- **Mesma família/benchmark/versão/cenário/métrica:** um baseline só é
  comparável a outro artefato da mesma família (`v0.9-synthetic-deterministic`)
  com o **mesmo benchmark**, a **mesma `protocolVersion`**, os **mesmos
  cenários sintéticos** (`nowMs`/`seed` fixos) e a **mesma métrica/gate**.
  `projeto-h-eval`, `synthetic-specializations` e
  `synthetic-strategies-attention` **não são comparáveis entre si** (cenários,
  protocolos e métricas distintos).
- **Baseline congelado E10 do `alias-recall` é família separada e não
  comparável:** a fixture congelada E10 (`bench/fixtures/alias-recall.json`,
  8 notas sintéticas, 28/28 com aliases vs 0/28 sem aliases, controle 8/8) é
  outro benchmark/fixture/família; não há comparação numérica nem conversão de
  métricas entre ela e as matrizes v0.9.
- **Baselines históricos/live ficam fora:** medições históricas (ex.:
  `alias-recall` E9 em cópia do banco real, 179/233) e execuções `--live`
  (rede/LLM/banco real) não entram nesta família congelada, não são baseline
  de CI e não são comparáveis. O compare só executa os benchmarks determinísticos
  sintéticos em memória.
- **Sem alegação de ganho cognitivo:** os baselines medem invariantes e
  métricas determinísticas em cenários sintéticos; resultados verdes não
  comprovam melhoria em produção, qualidade semântica em LLM real nem efeito
  causal. Trabalho/retrabalho do E12 é simulação counterfactual.

## 4. Privacidade, segurança e limites

- **Somente dados sintéticos:** cenários/entradas pré-registrados, `Store(':memory:')`
  e diretório git temporário isolado nos benchmarks; nenhum banco real
  (`~/.memd`/`MEMD_DB`) é lido/escrito e nenhum segredo/credencial/URL privada
  ou caminho de usuário/tmpdir é armazenado nos artefatos/manifesto.
- **Scan/check:** `scanSecrets` (padrões existentes: `sk-`, `api_key`,
  `Bearer`, `password`, `DEEPSEEK_API_KEY`, `token=`, token longo) é aplicado ao
  manifesto e aos artefatos (valores em campos de digest SHA-1/SHA-256
  conhecidos são identificadores públicos e não disparam falso positivo);
  varredura de privacidade rejeita homedir/tmpdir/`/Users`/`/home`/`/tmp`/
  `/var/folders`/`C:\Users`, URLs `http(s)/file` e chaves privadas.
- **Limites:** artefatos são compactos (≤256 KB cada; ≤2 MB total; atuais
  6.8–10.6 KB), determinísticos (mesmo JSON/hash entre execuções; sem
  timestamps voláteis, IDs aleatórios, latência de parede ou caminhos
  temporários/reais). `llmCalls=0`, `networkCalls=0`, sem daemon; o compare não
  usa shell nem subprocessos de benchmark.
- **Não coberto:** o check não executa os benchmarks (use `--compare`), não
  valida os datasets `projects.jsonl` (gitignored) nem o conteúdo semântico
  dos relatórios; a coleta (`--collect`) é manual e exige revisão humana.

## 5. Reprodução e rollback

```bash
bun run bench:baselines:check
bun run bench:baselines:compare
bun run bench:artifacts:check        # legado E10: 37 artefatos / 494033 bytes / 9 datasets
bun test memd/test/v09-reproducible-baselines.test.ts
bun run typecheck
bun test memd/test
bun test plugin/test
```

No ambiente local com OpenCode como runtime:
`BUN_BE_BUN=1 "/Applications/OpenCode.app/Contents/Resources/opencode-cli" <script> ...`.

**Rollback:** reverter `scripts/reproducible-baselines.ts`,
`bench/baselines/v09/`, `memd/test/v09-reproducible-baselines.test.ts`, os
scripts `bench:baselines:*` adicionados em `package.json`, este documento e as
seções E15 de `docs/OPERATIONS.md`/`docs/CONTEXTO-USO-ORCAMENTO.md`; nenhuma
seção E10, `bench/results/versioned` ou artefato legado é mutado pelo check ou
pelo compare. Para regenerar baselines (manual, com revisão):
`bun run bench:baselines:collect` e validar `--check`/`--compare` antes de
aceitar; não há commit, push, publicação ou execução em CI automática.

## 6. E16 — validação pré-registrada dos baselines (v0.9)

O protocolo pré-registrado [PROTOCOLO-VALIDACAO-v0.9.md](PROTOCOLO-VALIDACAO-v0.9.md)
e o manifesto `docs/protocols/v09-validation.json` congelam os hashes/bytes
acima (3 artefatos, 25126 bytes; manifesto 10102 bytes / sha256
`3a35b1cdb3e2a0eca6d5b53f2c8bc159e8cea8277d88827b781b3c2ea107d204`) e o
legado E10 37/494033/9. Aplicação offline/somente leitura:
`bun run validate:v09` ou `bun scripts/validate-v09.ts --check --json`
(`--protocol` é alias; `--full` executa a matriz final). Qualquer divergência
de baseline/manifesto/legado, seção ausente, arquivo/comando obrigatório
ausente ou segredo/caminho privado resulta em exit != 0 sanitizado. Testes:
`memd/test/v09-validation-protocol.test.ts`. Rollback do E16 e dos grupos
E-SPAWN/E11–E15 está no §6 do protocolo; `detalhado.md`, a v0.8 em
`v0.8-checkpoint-E10` e `bench/results/versioned` permanecem intactos, sem
commit/push.
