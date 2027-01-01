# Backlog de propostas — versões futuras (E11/E12/E13+; E10 é o plano oficial atual)

Documento informal de propostas futuras. **Não altera o plano oficial da v0.8** (`docs/PLANO.md`/plano de execução), não cria etapas oficiais e não representa compromisso de implementação. E10 é a etapa oficial atual (não é backlog). E9 está concluída; E11/E12/E13+ permanecem propostas/backlog, sem implementação nesta rodada.

## Mapa de versões autorizado (proposta; não altera o plano oficial)

- **v0.8** — Confiabilidade e integridade (E8/E9 concluídas; **E10 oficial concluída/em fechamento**: Rodada A = autenticidade de evidência, entrega/ack, uso observável e política AFM; Rodada B = CI/workflow, `bench:ci`, manifesto/artifacts check offline e fixture congelada do alias-recall).
- **v0.9** — Supervisão e metacognição pelo Projeto H (E11/E12 propostas/backlog; monitor consultivo em modo observação, sem alterar estado oficial; não implementado).
- **v0.10** — Experiências sintéticas e especialização (E13–E16 propostas/backlog; dados/protocolos controlados, sem rede paga automática; não implementado).
- **v1.0** — Consolidação e validação do sistema completo (proposta/backlog; critérios pré-registrados, validação/reprodutibilidade; não iniciar sem aprovação).



## E11 — Projeto H como monitor independente e consultivo dos processos dos agentes

- **Status**: proposta / backlog (não iniciado; sem autoridade para alterar estado oficial).
- **Objetivo**: usar o Projeto H como observador independente e consultivo do trabalho dos agentes, produzindo avaliação e recomendações fundamentadas em evidências, inicialmente em **modo de observação** (sem escrita de estado oficial, sem trocar foco/plano/tarefas, sem permissões de execução).
- **Requisitos futuros propostos**:
  * monitoramento de foco e atenção (estado oficial do AFM, decisões, sinais periféricos, checkpoints/snapshots);
  * detecção de estagnação real (sem progresso verificável por ciclos, não apenas tempo/inatividade);
  * reconhecimento de progresso investigativo, progresso operacional e progresso verificável, distinguindo-os (sinais de exploração/descoberta vs. edições/execuções vs. critérios de aceite/evidências verificadas);
  * detecção de repetição improdutiva (alternância/thrash, retrabalho, ciclos de tentativa sem avanço);
  * monitoramento de consumo de recursos (tokens/custo/tempo/ferramentas, orçamento auxiliar);
  * detecção de desvios de objetivo e escopo (plano/goal/aceite vs. ações observadas);
  * avaliação dos motivos de continuidade e parada (por que continuar, por que parar/suspender/reavaliar) com justificativa auditável;
  * recomendações fundamentadas em evidências (referências a evidências/critérios/tentativas, sem auto-declaração);
  * operação inicial em modo de observação, sem autoridade para alterar estado oficial; qualquer atuação futura exigiria capability/escopo próprio e aprovação explícita.
- **Dependências identificadas**: usará sinais/métricas da E8 (`attention_decisions`, `attention_states`, `task_snapshots`, `attention_signals`, `getAttentionMetrics`, `getAttentionCalibration`, sinais de periferia/TTL/frescor) e exigirá **resultados de tentativas + referências de evidências** (lacuna de progresso identificada na revisão A49: progresso precisa de evidência verificável referenciada, não apenas contadores). Requer também definição de protocolo consultivo, limites de privacidade/sanitização e avaliação experimental antes de qualquer ação.

## E12 — Avaliação experimental da eficácia da supervisão

- **Status**: proposta / backlog (não iniciado).
- **Objetivo**: medir experimentalmente (determinístico e/ou controlado) se a supervisão consultiva do Projeto H/E11 agrega valor real, sem declarar ganho cognitivo sem evidência.
- **Métricas propostas**:
  * alertas úteis vs. falsos positivos/negativos (precisão/recall por tipo de sinal/recomendação);
  * trabalho economizado (tentativas evitadas, tempo/tokens poupados, retrabalho reduzido, conclusão de etapas);
  * custo da supervisão (tokens, latência, chamadas auxiliares, overhead operacional);
  * impacto em invariantes (nenhuma troca automática indevida, nenhuma alteração não autorizada de estado oficial em modo observação);
  * comparação antes/depois em cenários sintéticos e/ou conjuntos controlados, com critérios pré-registrados e análise honesta de resultados nulos/negativos.
- **Não iniciar implementação** antes de E11 definida/aprovada e sem decisão explícita de escopo/plano.

## E13–E16 — Propostas de experiências sintéticas e especialização (v0.10; NÃO implementadas)

> Propostas/backlog; nenhuma etapa abaixo foi implementada nesta rodada. Não alteram `docs/PLANO.md`/plano oficial nem os gates atuais.

- **E13 — Especialização sintética controlada** (proposta): protocolo determinístico para propor/validar especializações por papel com tetos de tokens preservados; avaliação em cenários sintéticos pré-registrados, sem rede paga automática.
- **E14 — Estratégias e atenção em cenários sintéticos** (proposta): matriz reprodutível de cenários sintéticos para medir estratégias/atenção sobre invariantes conhecidos; sem alegação de ganho cognitivo sem evidência.
- **E15 — Calibração e artefatos reproduzíveis** (proposta): estender o manifesto/check offline e os benchmarks determinísticos para novos artefatos compactos; comparabilidade explícita entre baselines congelados (como o baseline congelado E10 do `alias-recall`).
- **E16 — Protocolo de validação pré-registrado** (proposta): critérios de aceite e métricas registrados antes da execução, com análise honesta de resultados nulos/negativos e rollback documentado.

## Notas futuras derivadas do estudo 2 do Dot (E9 — apenas registro, NÃO implementar)

- **E11 — Supervisão da qualidade da memória**: monitor independente/consultivo (Projeto H) para detectar repetição improdutiva, evidência desatualizada, contradições, contexto excessivo, memória relevante ignorada, hipótese refutada repetida, escopo de projeto incorreto e conclusão sem evidência atual. Modo inicial somente observação, sem escrita oficial nem permissões de execução; recomendações devem citar evidências/critérios e respeitar privacidade/sanitização.
- **E12 — Medição dos benefícios e custos**: medir experimentalmente (determinístico/controlado e, só com autorização, live) precisão/recall de alertas, trabalho economizado (tentativas/retrabalho/tokens), custo de supervisão e impacto em invariantes; comparar antes/depois com critérios pré-registrados e relatar resultados nulos/negativos honestamente.

## Notas

- Este backlog existe apenas como registro de propostas; não modifica `docs/PLANO.md`, etapas oficiais, memória ou código. Nada de E11/E12/E13+ foi implementado nesta rodada; E10 é a etapa oficial atual (Rodadas A e B implementadas/em fechamento) e não deve ser tratada como backlog. Roadmap: v0.8 (E10 oficial/em fechamento), v0.9 (E11/E12 propostas), v0.10 (E13–E16 propostas), v1.0 (consolidação/validação proposta).
- Privacidade: qualquer proposta futura deve respeitar retenção mínima, supressão hash-only/fingerprint, `legacy_orphans` redigidos, diagnóstico sanitizado e limites documentados de cópias externas.
