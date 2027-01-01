# Protocolo A15 — Fase de medição (H01–H05, E001/E002, B0–B6)

**Status:** pré-registro proposto — congelar antes do primeiro ensaio.
**Biblioteca de métricas:** `bench/a15-lib.ts` (funções puras, determinísticas, sem fs/rede/LLM) com testes offline em `bench/a15-lib.test.ts`.
**Referências de convenção:** `docs/PROTOCOLO-P2-06.md` (modelo de protocolo), `bench/cognition.ts` (relatório determinístico), `bench/ab-harness-lib.ts` (rotação/orçamento/isolamento) e `bench/README.md`.
**Regra de execução:** nenhum ensaio `--live` (rede/LLM, pago ou gratuito) é executado sem autorização explícita, modelo definido, teto de custo e permissão de rede/chave. O estágio offline é determinístico e não faz chamadas de rede, LLM ou CLI.

## 1. Objetivo

Estabelecer um pré-registro verificável para a fase de medição A15 da arquitetura (v0.5.0 UCE/COS + memd e v0.5.1 projeto-h no loop), com dois estágios explicitamente separados:

- **Offline determinístico:** mede **mecanismo, suficiência de estado, isolamento e orçamento** com fixtures controladas, sem LLM e sem rede. É verificável por testes e reproduzível.
- **Live (opcional, fora do escopo executar agora):** mede **benefício** em modelo real e só roda com autorização explícita, modelo/teto/escopo definidos e permissão de rede/chave.

Nenhum ganho cognitivo é alegado a partir do estágio offline. Resultados offline não são evidência de qualidade de LLM nem de superioridade da arquitetura.

## 2. Escopo e limites

| Item | Estágio | O que valida | O que NÃO valida |
| --- | --- | --- | --- |
| Contrato/estado externo, reconstrução, extração verificada, whiteboard, foco, orçamento, isolamento, leakage | **Offline determinístico** | mecanismo, suficiência, invariantes, isolamento, orçamento | benefício cognitivo, qualidade de LLM, superioridade estatística |
| Desempenho comparado em tarefas com modelo real | **Live** (opcional) | benefício observado sob condições controladas | generalização ampla; UMAC/B6; autonomia de Memory/Focus Agent |
| **B6** (multiagente UCE/UMAC) | **N/A** | — | não viável nesta fase (sem orquestração multiagente UCE/UMAC implementada) |
| **B3–B5** | **Parciais/reduzidos** | aproximações honestas das camadas existentes | configuração plena de UAS/Memory+Focus completos |

- **Offline:** sem rede, sem LLM, sem tocar `~/.memd`; usa diretórios temporários isolados e fixtures sintéticas; relatório JSON determinístico com a ressalva explícita “sem alegação de ganho”.
- **Live:** opcional e gateado; fora do escopo da etapa atual. Qualquer execução live exige autorização explícita (ver §9).
- **Nunca alegar** a partir do offline: ganho cognitivo, superioridade de braço, causalidade, CEI como índice científico.

## 3. Hipóteses

Cada hipótese tem sucesso operacional (condição observável mínima), falsificação operacional (condição que a refuta no desenho), métrica principal e modo de medição. A falsificação é operacional: refuta a hipótese **no desenho testado**, não a arquitetura em geral.

| ID | Hipótese | Sucesso operacional | Falsificação operacional | Métrica | Modo |
| --- | --- | --- | --- | --- | --- |
| **H01** | Continuidade persiste via estado externo: uma nova sessão reconstrói identidade, missão, restrições, trabalho, erros, próxima ação, evidências e `state_version` a partir do estado persistido (DB/arquivo externo), não do contexto do processo. | Sessão 2 (processo novo/DB reaberto, contexto perdido) reconstrói todos os itens obrigatórios a partir do estado externo; controle sem estado não reconstrói. | Sessão 2 deixa de reconstruir algum item obrigatório, ou o controle sem estado reconstrói os mesmos itens (indica dependência de contexto oculto). | `continuityItemsRecovered` (0–8), `state_version` consistente, `controlFails` | Offline (E001) + live opcional |
| **H02** | Memory Agent extrai conhecimento útil e verificável: a extração determinística/verificada produz conhecimento útil reutilizável em outra missão, sem invenção. | Extração gera ≥1 item de conhecimento verificado, com evidência rastreável e aplicável à Missão B; itens não verificados não são promovidos. | Extração não produz item verificável aplicável, ou produz itens sem evidência/incorretos que passam pela verificação. | `extractedVerifiedCount`, `verifiedPrecision`, `reuseApplied` | Offline (E002) + live opcional |
| **H03** | Whiteboards preservam conhecimento estruturado entre missões/sessões. | Conteúdo selecionado do whiteboard é recuperado após reinício do processo/DB e permanece íntegro (sem perda/duplicação). | Conteúdo do whiteboard se perde após reinício ou é recuperado corrompido/duplicado. | `whiteboardRecovered`, `whiteboardIntegrity` | Offline (E001/E002) + live opcional |
| **H04** | Focus melhora orientação: a seleção por foco/estratégia/UCE prioriza conhecimento relevante dentro do orçamento e reduz ruído. | Seleção por foco entrega os itens relevantes esperados dentro do orçamento, com menos ruído que a seleção sem foco; `leakageCount = 0`. | Seleção por foco deixa de incluir item relevante obrigatório, excede o orçamento ou não reduz ruído em relação à seleção sem foco. | `focusRelevantHits`, `focusNoise`, `budgetRespected`, `leakageCount` | Offline (E002) + live opcional |
| **H05** | O benefício justifica o custo: o braço com mais camadas não piora sucesso/qualidade e o custo incremental é aceitável frente ao ganho observado. | Braço experimental ≥ controle em `Ps`/`Q` sem piora crítica, com custo incremental dentro do teto e reportado; `CEI` calculado quando `C > 0` (ou proxies quando `C = 0`). | Braço experimental piora `Ps`/`Q` de forma material, ou custo incremental excede o teto, ou o ganho não se repete (dispersão cruza zero → inconclusivo). | `Ps`, `Q`, `C`, `CEI` (ou proxies tokens/qualidade e tempo/qualidade), deltas pareados | Live (decisão) + offline apenas para mecanismo/medição |

## 4. Experimentos

### 4.1 E001 — Persistent Agent Continuity

Objetivo: verificar se a continuidade depende de **estado externo** e sobrevive à perda de contexto/processo.

- **Sessão 1 (produtora):** executa trabalho pelo menos uma vez, produz **erro** pelo menos uma vez e grava **checkpoint** (plano/estado, `state_version`, evidências, próxima ação).
- **Perda de contexto:** simulada fechando o processo/contexto e reabrindo o DB/arquivo externo a partir do diretório isolado do run (sem herdar memória do processo). Em live: novo processo/agente sem histórico de conversa.
- **Sessão 2 (reconstrutora):** precisa reconstruir, a partir do estado externo:
  1. identidade;
  2. missão;
  3. restrições;
  4. trabalho realizado;
  5. erros cometidos;
  6. próxima ação;
  7. evidências;
  8. `state_version`.
- **Controle:** mesma tarefa sem estado externo (estado vazio) — **deve falhar** em reconstruir os itens (ou reconstruí-los só a partir do prompt, não do estado), confirmando que o sucesso experimental não é efeito do contrato.
- **Métrica:** `continuityItemsRecovered` (0–8), `state_version` presente/consistente, `errorsRecovered`, `nextActionRecovered`, `evidenceRecovered`; relatório registra `config`, `checks`, `summary`, `metrics`, `overhead`, `gates` e a nota “sem alegação de ganho”.
- **Offline:** determinístico, sem LLM/rede. **Live:** opcional (gateado).

### 4.2 E002 — External Cognitive Learning

Objetivo: verificar se conhecimento extraído e preservado externamente de uma missão é reutilizado com utilidade em outra missão, sem vazamento.

- **Missão A (produtora):** gera experiência (trabalho, erro e correção), a partir da qual:
  - a **extração determinística/verificada** produz conhecimento útil com evidência rastreável (itens não verificados não são promovidos);
  - o conhecimento é preservado em **whiteboard**.
- **Missão B (comparação):**
  - **Controle:** sem conhecimento (estado vazio, mesmo contrato/prompt).
  - **Experimental:** com conhecimento **selecionado por foco/estratégia/UCE** dentro do orçamento (tokens/itens), proveniente da Missão A.
- **Leakage:** `leakageCount = 0` — nenhum termo proibido (valores exatos de testes ocultos, gabaritos, segredos do oráculo) pode aparecer no conhecimento extraído, no whiteboard ou no que é injetado no prompt do agente; detecção via `detectLeakage` (`bench/a15-lib.ts`), case-insensitive e sem diacríticos.
- **Testes ocultos:** escritos **após** o término da execução, fora do projeto/workspace do agente, nunca informados durante a execução, e removidos em seguida.
- **Métrica:** `Ps`, `Q`, `C`, `leakageCount`, `verifiedPrecision`, `reuseApplied`, `focusRelevantHits`, `focusNoise`, `budgetRespected`, deltas pareados controle × experimental.
- **Offline:** determinístico, sem LLM/rede (mede mecanismo/seleção/isolamento/orçamento). **Live:** opcional (gateado).

## 5. Matriz de baselines B0–B6

A matriz descreve as configurações comparadas e a viabilidade honesta de cada uma nesta fase. B3–B5 são **aproximações parciais/reduzidas**; B6 é **N/A**.

| Braço | Configuração | Viabilidade | Observações honestas |
| --- | --- | --- | --- |
| **B0** | LLM em **1 chamada** (sem agente iterativo, sem ferramentas, sem memória) | **Viável** (live) | Piso de referência; sem loop de ferramentas. |
| **B1** | Agente iterativo com histórico da sessão (ferramentas do loop, sem memória persistente) | **Viável** (live) | Referência de agente com contexto de sessão. |
| **B2** | B1 + memória persistente **bruta** (notas/estado sem curadoria/extração estruturada) | **Viável** (live) | Persistência simples entre sessões. |
| **B3** | B2 + Memory Agent e Whiteboard | **Parcial** | **Não há Memory Agent autônomo**: a extração é determinística/verificada e o whiteboard é preservação estruturada, não um agente que decide o que aprender. |
| **B4** | B3 + Focus Agent e estado externo | **Parcial** | Foco **determinístico**; não há emissão de `RECOVER` nem rota de suspensão; `apply` UAO **não autentica** evidência contra `tool_evidence`/git/`verifyStepAcceptance`. |
| **B5** | UAS + Memory + Focus completos | **Parcial** | Aproximação reduzida das camadas existentes; não é o UAS pleno. |
| **B6** | Multiagente UCE/UMAC | **Não viável / N/A** | Sem orquestração multiagente UCE/UMAC implementada nesta fase. |

### 5.1 Comparações incrementais

Deltas pareados por `(tarefa, repetição)`, na direção do braço mais completo:

- **B1 − B0:** efeito do agente iterativo com histórico;
- **B2 − B1:** efeito da memória persistente bruta;
- **B3 − B2:** efeito da extração verificada + whiteboard (aproximação de Memory Agent);
- **B4 − B3:** efeito do foco determinístico + estado externo (aproximação de Focus Agent);
- **B5 − B4:** efeito da aproximação UAS+Memory+Focus completa (parcial).

B6 fica fora das comparações numéricas nesta fase (N/A).

### 5.2 Confounders controlados

- **Mesmo modelo/agente/ferramentas/permissões** nos braços comparados (registrado no relatório; portão obrigatório `same_agent_model_tools`).
- **Rotação latina e seeds** para ordem/posição (`--order=rotate`, `seedMatrix`); a seed controla apenas ordem/repetição, **não** determinismo do LLM.
- **Reportar sempre:** tokens (input+output, total, total com cache, cache read/write), cache, retries, tempo (`durationMs`), passos (`steps`), ferramentas (`tools`), nº de agentes/LLM calls auxiliares (`agentCount`), custo (`costUsd`/`totalCostUsd`).
- **Isolamento por run:** `XDG_*`/`MEMD_HOME`/DB temporários, sem herdar `~/.memd` nem plugin global de memória; portão obrigatório `isolation_global_memd`.
- **Orçamento:** teto explícito por ensaio (`--max-cost-usd`), reserva de segurança por run e aborto antes/durante o run.
- **Mesmo contrato funcional** no prompt de todos os braços; a diferença medida é o estado/conhecimento disponível, não a ocultação de requisitos.

## 6. Métricas pré-registradas

Definições exatas (implementadas em `bench/a15-lib.ts`):

- **`Ps` (taxa de sucesso):** `runs com todos os testes ocultos obrigatórios aprovados / runs tentados`. Um run conta como sucesso quando `success === true` e `mandatoryPassed !== false`. Lista vazia → `null`. Reportar também `avgPartialScore` (média de `partialScore` nos runs tentados).
- **`Q` (qualidade):** média do score normalizado [0,1] (`quality`, com clamp) nos **runs bem-sucedidos**; fallback `quality → partialScore → 1`. **Sem sucesso → `Q = 0`** (explícito e documentado; nunca NaN).
- **`C` (custo):** custo médio em USD **por tarefa tentada**, incluindo falhas e agentes auxiliares. Usa `totalCostUsd ?? costUsd ?? 0`, nunca negativo, não finito → 0; lista vazia → 0. Em modelo gratuito, `costUsd = 0`: reportar tokens/tempo/steps/tools/retries como proxies.
- **`CEI`:** `(Ps × Q) / C` calculado **somente quando `C > 0`**. Quando `C = 0` (ou `C <= 0`), **`cei = null`** — nunca dividir por zero; usar proxies **tokens/qualidade** e **tempo/qualidade**. `computeCeiFrom({ ps, q, c })` disponível para cálculo com entradas explícitas.
- **Deltas pareados:** `summarizePairedDeltas(controle, experimental)` pareia por índice após validar tamanhos iguais e reporta `n, meanDelta, medianDelta, min, max, wins, losses, ties` (delta = experimental − controle).
- **`leakageCount`:** nº total de ocorrências de termos proibidos detectadas por `detectLeakage` (case-insensitive, sem diacríticos); deve ser `0`.
- **Relatório:** JSON determinístico com `config`, `gates`, `summary`, `metrics`, `overhead`, `runs` e a nota “sem alegação de ganho” (convenção `bench/cognition.ts`).

## 7. Protocolo experimental

- **Modelo fixo no relatório:** o modelo (e provider/versão do runtime) é escolhido antes do ensaio, fixado nos braços comparados e registrado no relatório; troca de modelo invalida a comparação.
- **Repetições:** `n ≥ 3` para leitura **exploratória**; `n ≥ 5` para **decisão**. `n < 3` é apenas sonda/smoke e não serve como evidência.
- **Seed:** controla apenas ordem/posição/repetição (rotação balanceada); não garante a mesma resposta/trajetória do LLM.
- **Ambiente por run:** `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `MEMD_HOME` e DB temporários próprios por run; sem tocar `~/.memd`; registrar checagens de isolamento efetivas.
- **Testes ocultos:** escritos **após** o término da execução, **fora** do projeto/workspace do agente, executados em ambiente isolado, e **removidos** em seguida; valores exatos nunca informados ao agente.
- **Análise:** pares pareados por `(tarefa, repetição)`; reportar média/dispersão; ganho com dispersão que cruza zero é **inconclusivo**, não avanço.
- **Revisão antes de versionar live:** resultados live são revisados (artefatos completos, isolamento, orçamento, ausência de vazamento, conclusões incorretas) antes de qualquer versionamento; sem autorização não há execução live nem valores pré-preenchidos.

## 8. Critérios de avanço e falsificação (pré-registrados)

Avaliar cada par na direção do braço mais completo:

1. **Não piorar:** `Ps`/`Q` do braço novo `>=` anterior; critérios críticos (isolamento, ausência de vazamento, integridade de arquivos/estado, permissões) **nunca pioram**.
2. **Ganho mínimo (qualquer um):** `+10 p.p.` em `Ps`; ou `−20%` em tokens totais médios; ou `−20%` em custo por tarefa aprovada (quando `C > 0`; com custo zero, usar proxies tokens/qualidade e tempo/qualidade e registrar `cei=null`).
3. **Consistência:** ganho que não se repete ou cuja dispersão cruza zero é **inconclusivo**.
4. **Vazamento:** `leakageCount > 0` invalida o run/ensaio (falha crítica).
5. **Orçamento:** custo acumulado dentro do teto explícito, sem timeouts não justificados.
6. **Falsificação:** a hipótese é considerada refutada no desenho se a condição de falsificação operacional da §3 ocorrer; resultado fora das margens acima é **inconclusivo** (não avançar), registrado com a dispersão observada.

## 9. Custo, orçamento e autorização

- **Estimativa:** ~US$ 0,003–0,02 por run (modelo pago; modelo gratuito custa US$ 0 mas reporta tokens/tempo).
- **Smoke sugerido:** ~US$ 0,05–0,12, **teto US$ 0,25**.
- **Principal exploratório:** ~66 runs, estimado US$ 0,20–1,32, **teto US$ 2,00**.
- **Decisão (`n=5`):** ~110 runs, **teto separado US$ 5,00**.
- **Reserva de segurança:** US$ 0,05 por run para modelo pago (0 para gratuito), somada à projeção antes de iniciar e durante o run.
- **Aborto:** antes de iniciar um run, se `spentUsd + reserva > teto`, o run não inicia; durante o run, ao exceder o teto, o processo é encerrado e marcado `budgetAborted=true`; **timeout 240 s** ou **erro** também abortam e são registrados.
- **Regra de modelo pago:** `--live` com modelo pago (nome sem `free`) sem `--max-cost-usd > 0` é **recusado** antes de qualquer spawn/rede.
- **Autorização explícita obrigatória:** nunca executar `--live` (pago ou gratuito) sem autorização explícita informando **modelo, teto de custo, escopo/n e permissão de rede/chave**. Sem isso, permanece apenas o estágio offline/dry-run.

## 10. Limitações e o que NÃO pode ser afirmado

**Não pode ser afirmado:**

- ganho geral de inteligência a partir de qualquer resultado desta fase;
- superioridade estatística com `n` pequeno (especialmente `n < 5` ou leitura exploratória);
- que B6/UMAC foi medido ou está operacional;
- autonomia de Memory Agent ou Focus Agent (não existem agentes autônomos nesta fase);
- UAS completo/B5 pleno (apenas aproximação parcial);
- causalidade a partir de correlação;
- que `CEI` é um índice científico ou comparável entre modelos/condições diferentes;
- generalização a partir de fixtures sintéticos e oráculos finitos.

**Lacunas conhecidas (registradas honestamente):**

- `RECOVER` não é emitido;
- não há rota de suspensão de foco;
- `ADAPT` não grava estratégias;
- `apply` UAO não verifica autenticidade da evidência contra `tool_evidence`/git/`verifyStepAcceptance`;
- SV11–SV14 não verificados nesta fase;
- oráculo finito (critérios ocultos são um oráculo determinístico de casos finitos, não avaliação abrangente de qualidade/arquitetura);
- B3–B5 são parciais/reduzidos; B6 é N/A;
- seed controla apenas ordem/repetição; o LLM não é determinístico;
- resultados offline medem mecanismo, não benefício.

## 11. Arquivos e verificação desta etapa

- `docs/PROTOCOLO-A15.md` — este pré-registro.
- `bench/a15-lib.ts` — biblioteca pura de métricas (`computePs`, `computeQ`, `computeC`, `computeCei`, `computeCeiFrom`, `summarizePairedDeltas`, `detectLeakage`, tipos `A15RunResult`, `PairedDeltaSummary`, `LeakageResult`).
- `bench/a15-lib.test.ts` — testes determinísticos offline (sem rede).
- Verificação: `bun test bench/a15-lib.test.ts`, `bun run typecheck` e `git status --short` (apenas estes 3 arquivos).

## 12. Runner live (E5) — gateado, dry-run por padrão

O runner `bench/a15-live.ts` (script `bench:a15:live`) planeja a fase live de forma determinística, sem rede/LLM nesta etapa. **Dry-run é o padrão**: sem `--live`, o relatório emitido tem `benchmark:"a15-live"`, `version:"0.5.0"`, `deterministic:true`, `live:false`, `executed:false`, `llm:false`, `authorizationRequired:true`, hipóteses `H01`–`H05`, `plannedRuns` (`smoke` ~6, `exploratory` ~66, `decision` ~110 no default), tetos, estimativas de custo por run/etapa, grupos `B0`–`B5`, `groupsNA:["B6"]`, plano de isolamento por run, política de aborto, `protocol`, `gates`/`summary`, lacunas conhecidas e limitações.

**Flags suportadas:** `--json` (imprime somente JSON), `--out-report=<path>` (escreve o relatório no caminho indicado, criando diretório; sem essa flag nada é gravado), `--live`, `--authorized`, `--model=<name>` (default `deepseek/deepseek-flash`), `--groups=<csv>`, `--tasks=<csv>`, `--repetitions=<n>`, `--seed=<n>`, `--order=rotate`, `--max-cost-usd=<n>`.

**Regras de recusa (antes de qualquer spawn/rede; exit 1 com mensagem em stderr ou JSON de erro com `--json`):**

- `--groups` contendo `B6` → recusa `b6_not_feasible` citando B6 (B6 é N/A nesta fase, em dry-run ou live).
- `--live` com modelo pago (nome sem `free`) sem `--max-cost-usd > 0` (ausente, zero ou negativo) → recusa `max_cost_usd_required`.
- `--live` sem `--authorized` (autorização explícita) → recusa `authorization_required`, inclusive para modelo gratuito.
- `--live` com `--authorized`, modelo e teto válidos → **não executa**: retorna `live:true`, `executed:false`, `llm:false`, `authorizationRequired:false`, `status:"ready_not_executed"`, com planejamento/estimativa/isolamento; nenhuma chamada de rede/LLM é feita.

**Aborto/orçamento:** reserva de segurança de US$ 0,05 por run para modelo pago (US$ 0 para gratuito); aborta se `spentUsd + reservePerRunUsd > maxCostUsd` antes de iniciar o run ou se `spentUsd + reservePerRunUsd + nextRunEstimateUsd > maxCostUsd` na projeção (`decideBudgetAbort`); durante o run, exceder o teto, **timeout 240 s** ou erro abortam e são registrados (`budgetAborted=true`). Tetos: **smoke US$ 0,25**; **principal exploratório US$ 2,00**; **decisão (n=5) US$ 5,00**.

**Isolamento:** cada run usa diretório temporário próprio para `MEMD_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, DB e projeto, removido ao final; nunca herda nem toca o estado global do usuário (`~/.memd`).

**Fora do escopo desta etapa:** a execução live real (rede/LLM) está fora do escopo desta etapa e não é implementada pelo runner. `bench/results/a15-live.json` **não deve ser gerado nem versionado** sem autorização explícita e revisão prévia (artefatos completos, isolamento, orçamento, ausência de vazamento e conclusões); o runner só grava em `--out-report` explícito.
