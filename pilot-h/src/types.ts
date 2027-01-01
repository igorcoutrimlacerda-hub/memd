// Tipos de estado oficiais vivem em shared/uao.ts (puro). Reexport preserva a API do piloto.
export type {
  EpistemicStatus,
  CriterionStatus,
  Phase,
  Criterion,
  EvidenceItem,
  KnowledgeItem,
  ChecklistItem,
  NextStep,
  FocusState,
  OfficialState,
} from "../../shared/uao.ts";
