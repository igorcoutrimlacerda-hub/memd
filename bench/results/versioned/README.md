# Artefatos versionados de benchmark

Esta pasta guarda uma cópia compacta e verificável dos resultados experimentais de `bench/results/`, junto com o `manifest.json`. O restante de `bench/results/` continua ignorado pelo Git (datasets volumosos, `calls.jsonl`, `state.json`, logs e `*.err`/`*.exit`).

## O que é versionado

Allowlist aplicada por `scripts/versioned-results.ts --collect`:

- relatórios JSON compactos no topo de `bench/results/` (`attention-eval-smoke.json`, `continuity-opencode-*.json`, `p206-*.json`);
- `report.json`, `model.json` e `audit.json` de `bench/results/attention-synth-*/`;
- relatórios, modelos e avaliações de `bench/results/attention-experiment/`;
- relatório compacto do harness de ablações `bench/results/versioned/ablation/report.json` (fonte canônica `bench/results/ablation/report.json` quando presente);
- modelos pequenos `attention-nn*.json` de `~/.memd/models/` (copiados para `models/`, apenas se ≤ 256 KB).

Limites: nenhum arquivo acima de **256 KB** e total máximo de **2 MB** (atualmente 33 artefatos, ~361 KB). O `manifest.json` registra por artefato `path`, `sha256`, `bytes`, `kind`, `sourceKind`, `model`, `commit`, `command`, `args`, `date`, `budgetUsd`/`spentUsd` e `source`.

### O que NÃO é versionado

- `projects.jsonl` (datasets sintéticos, ~97 MB no total), `calls.jsonl`, `state.json`, `run.log`, `*.err`, `*.exit` e saídas de treino;
- qualquer arquivo fora da allowlist ou acima do limite.

Os datasets NÃO copiados aparecem na seção `datasets` do `manifest.json` com `path`, `bytes`, linhas aproximadas, `sha256` e o comando de regeneração (ex.: `bun bench/attention-data-gen.ts --suite=complex --dir=bench/results/attention-synth-complex`). O dataset combinado é a concatenação determinística de `attention-synth-full` + `attention-synth-rl`.

## Privacidade

Antes de copiar, o script escaneia cada candidato por padrões de segredo (`sk-`, `api_key=`, `Bearer`, `password=`, `DEEPSEEK_API_KEY`, atribuição de token e tokens longos). Se detectar algo, a coleta é **abortada** com aviso — nenhuma chave/segredo ou payload sensível deve ser versionado. Os relatórios atuais foram inspecionados e não contêm chaves; trazem apenas métricas, caminhos locais normalizados no manifesto e trechos de respostas sintéticas dos benchmarks. Ainda assim, revise o diff antes de commitar artefatos novos.

## Validação

```bash
npx --yes bun scripts/versioned-results.ts --check
# ou: bun run bench:artifacts:check
```

O `--check` valida existência, bytes e `sha256` de cada artefato listado, aplica os limites de tamanho e falha (exit 1) se houver divergência ou arquivo não listado em `bench/results/versioned/` (ignorando apenas `manifest.json` e este `README.md`). Ele não modifica arquivos.

Para atualizar a cópia versionada (idempotente):

```bash
npx --yes bun scripts/versioned-results.ts --collect
# ou: bun run bench:artifacts:collect
```

## Como regenerar localmente

- Datasets sintéticos (exige API DeepSeek configurada e respeita teto de custo): `bun bench/attention-data-gen.ts --suite=<default|complex|adversarial|trajectory|validation> --budget-usd=<n> --dir=bench/results/attention-synth-<variante>`.
- Treino/avaliação neural: `bun bench/attention-nn.ts --dir=bench/results/<dir> --epochs=20 --hidden=24` (ou `--dirs=...` para combinar suítes e `--eval-only` para avaliação externa).
- Benches determinísticos/offline (sem LLM): `bun bench/run.ts`, `bun bench/long-task.ts`, `bun bench/continuity.ts`, `bun bench/continuity-suite.ts`, `bun bench/attention-calibration.ts`, entre outros listados em `bench/README.md`.
- Relatórios live (`continuity-opencode.ts --live`, `p2-06-opencode.ts --live --out-report=...`): dependem de CLI/modelo configurados e custo; os comandos inferidos estão em `command`/`args` do `manifest.json`.
