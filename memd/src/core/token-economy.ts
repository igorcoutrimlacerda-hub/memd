import { normalizeWs } from "../util.ts";

/**
 * Camada pura de economia de tokens do bloco dinâmico (N1.1).
 * Sem dependência de store/config: apenas transformações determinísticas de texto.
 */

/** Prefixo de tipo/status usado nas linhas de memória (`- [decisao] ...`, `- [hipótese|fato] ...`). */
const TYPE_PREFIX = /^\[[^\]]*\]\s*/;
/** Sufixo de arquivos anexado por `noteLine` (` (src/a.ts, src/b.ts +2)`). */
const FILE_SUFFIX = /\s*\(([^()]*)\)\s*$/;
/** Reticências finais (corte anterior ou suspensão). */
const TRAILING_ELLIPSIS = /(?:\s*(?:…|\.{3}))+\s*$/;

/**
 * Chave canônica de conteúdo para deduplicação: colapsa espaços, remove prefixo de status/tipo,
 * reticências finais e sufixo de arquivos, e normaliza para minúsculas.
 * Dois textos que dizem o mesmo conteúdo (com ou sem marcadores de apresentação) geram a mesma chave.
 */
export function normalizeContentKey(text: string): string {
  let key = normalizeWs(String(text ?? ""));
  if (!key) return "";
  key = key.replace(/^[-*•]\s+/, "");
  // Prefixos de tipo podem vir repetidos/encadeados (`- [hipótese|decisao] texto`).
  let previous: string;
  do {
    previous = key;
    key = key.replace(TYPE_PREFIX, "").trim();
  } while (key !== previous && TYPE_PREFIX.test(previous));
  key = key.replace(TRAILING_ELLIPSIS, "").trim();
  const suffix = FILE_SUFFIX.exec(key);
  if (suffix) {
    const inner = suffix[1]!.trim();
    // Só remove parênteses que parecem lista de arquivos/caminhos com contagem (`+N`).
    if (/[./\\]/.test(inner) || /\+\d+$/.test(inner)) key = key.slice(0, suffix.index).trim();
  }
  return normalizeWs(key).toLowerCase();
}

/**
 * Fim de frase dentro de `limit`: retorna o índice logo após a pontuação final
 * (`.` `!` `?` `;` seguida de espaço no texto original; nunca no meio de palavra/número).
 */
function lastSentenceEnd(text: string, limit: number): number {
  for (let i = Math.min(limit, text.length) - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch !== "." && ch !== "!" && ch !== "?" && ch !== ";") continue;
    const next = text[i + 1];
    if (next !== undefined && !/\s/.test(next)) continue;
    // Evita cortar em abreviação decimal do tipo `3.` (já coberto acima) e em reticências.
    if (ch === "." && i > 0 && text[i - 1] === ".") continue;
    if (i === 0) continue;
    return i + 1;
  }
  return 0;
}

/**
 * Corta `text` respeitando `max` caracteres e priorizando fronteiras naturais:
 * fim de frase > espaço em branco > reticência (só quando não há espaço algum).
 * Nunca devolve fragmento no meio de uma palavra (exceto token único maior que `max`).
 */
export function cutAtBoundary(text: string, max: number): string {
  const raw = String(text ?? "");
  const limit = Math.max(1, Math.floor(max));
  if (raw.length <= limit) return raw;

  const sentence = lastSentenceEnd(raw, limit);
  if (sentence > 0) return raw.slice(0, sentence).trimEnd();
  if (/\s/.test(raw[limit] ?? "")) return raw.slice(0, limit).trimEnd();

  const window = raw.slice(0, limit);
  const space = window.lastIndexOf(" ");
  if (space > 0) {
    const cut = window.slice(0, space).trimEnd();
    if (cut) return cut;
  }

  // Token único maior que o limite: único caso em que resta reticência.
  return `${window.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

export interface DedupeRegistry {
  /** `true` se a chave normalizada já foi registrada anteriormente. */
  seen(text: string): boolean;
  /** Registra o conteúdo; devolve `true` se é novo (não duplicado). */
  add(text: string): boolean;
  readonly size: number;
}

/**
 * Registro determinístico de conteúdos já emitidos (por chave normalizada).
 * `seen()` consulta e registra a chave: devolve `false` na primeira vez e `true` nas
 * seguintes (é o critério de duplicidade). `add()` registra e informa se é novo.
 */
export function createDedupeRegistry(): DedupeRegistry {
  const keys = new Set<string>();
  const keyOf = (text: string): string => normalizeContentKey(text);
  return {
    seen(text: string): boolean {
      const key = keyOf(text);
      if (!key) return false;
      if (keys.has(key)) return true;
      keys.add(key);
      return false;
    },
    add(text: string): boolean {
      const key = keyOf(text);
      if (!key) return false;
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    get size(): number {
      return keys.size;
    },
  };
}

/** Estimativa de tokens economizados a partir de caracteres (4 chars ≈ 1 token). */
export function estimateSaved(chars: number): number {
  const value = Number.isFinite(chars) ? Math.max(0, chars) : 0;
  return Math.ceil(value / 4);
}
