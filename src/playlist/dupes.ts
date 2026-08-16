import type { PlaylistEntry } from './store.js';

export interface ExactDuplicate {
  id: string;
  title?: string;
  originalLine: number;
  duplicateLines: number[];
}

export interface FuzzyDuplicate {
  title: string;
  lines: number[];
}

export interface DupesReport {
  exact: ExactDuplicate[];
  fuzzy: FuzzyDuplicate[];
}

const FILLER_WORDS = new Set([
  'official', 'music', 'video', 'lyrics', 'lyric', 'hd', '4k', 'audio', 'remaster',
  'remastered', 'live', 'acoustic', 'ft', 'feat', 'featuring', 'vevo', 'vevoofficial',
  'album', 'version', 'the', 'and', 'with', 'lyricvideo', 'officialmusicvideo',
  'officialaudio', 'mv', 'clip', 'videoclip', 'videooficial', 'letra', 'song', 'original',
]);

function normalizeTitle(title: string): string[] {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length > 1 && !FILLER_WORDS.has(t));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return inter / union;
}

function isSimilar(aTokens: string[], bTokens: string[]): boolean {
  if (aTokens.length === 0 || bTokens.length === 0) return false;
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  const j = jaccard(a, b);
  if (j >= 0.75) return true;
  // jedno zawiera drugie (wystarczająco długie tokeny)
  if (Math.min(aTokens.length, bTokens.length) >= 3) {
    const longer = aTokens.length >= bTokens.length ? aTokens : bTokens;
    const shorter = aTokens.length >= bTokens.length ? bTokens : aTokens;
    const shorterSet = new Set(shorter);
    const contained = longer.filter((t) => shorterSet.has(t)).length;
    if (contained === shorter.length && j >= 0.4) return true;
  }
  return false;
}

/** Analiza duplikatów: pewne (ten sam link) + możliwe (podobne tytuły). */
export function analyzeDupes(entries: PlaylistEntry[]): DupesReport {
  const byId = new Map<string, PlaylistEntry[]>();
  for (const e of entries) {
    const list = byId.get(e.id) ?? [];
    list.push(e);
    byId.set(e.id, list);
  }

  const exact: ExactDuplicate[] = [];
  for (const [id, list] of byId) {
    if (list.length > 1) {
      exact.push({
        id,
        title: list[0].title,
        originalLine: list[0].line,
        duplicateLines: list.slice(1).map((e) => e.line),
      });
    }
  }

  const withTitle = entries.filter((e) => e.title);
  const n = withTitle.length;
  const normalized = withTitle.map((e) => normalizeTitle(e.title ?? ''));

  // union-find do grupowania podobnych
  const parent = withTitle.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (isSimilar(normalized[i], normalized[j])) union(i, j);
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = groups.get(root) ?? [];
    list.push(i);
    groups.set(root, list);
  }

  const fuzzy: FuzzyDuplicate[] = [];
  for (const idxs of groups.values()) {
    if (idxs.length < 2) continue;
    // pomiń grupy, które są tylko duplikatami dokładnymi
    const lines = idxs.map((i) => withTitle[i].line);
    const allSameId = idxs.every((i) => withTitle[i].id === withTitle[idxs[0]].id);
    if (allSameId) continue;
    fuzzy.push({ title: withTitle[idxs[0]].title ?? '', lines });
  }

  return { exact, fuzzy };
}

/** Linie do usunięcia dla "usuń pewne duplikaty" (zostaw oryginał = pierwszą linię). */
export function exactDuplicateLines(report: DupesReport): number[] {
  return report.exact.flatMap((d) => d.duplicateLines);
}
