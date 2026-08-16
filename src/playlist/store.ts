import { readFileSync, writeFileSync } from 'node:fs';
import { extractVideoId } from '../se/api.js';
import { PlaylistStateStore, type PlaylistState } from './state.js';

export interface PlaylistEntry {
  id: string;
  raw: string;
  title?: string;
  line: number;
}

export interface Result<T = void> {
  ok: boolean;
  value?: T;
  error?: string;
}

export interface Page<T> {
  items: T[];
  page: number;
  pages: number;
  total: number;
  from: number;
  to: number;
}

function shuffle<T>(arr: readonly T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export class PlaylistStore {
  private lines: string[] = [];
  private entries: PlaylistEntry[] = [];
  private state: PlaylistState = { order: [], cursor: 0, shuffle: true, pageSize: 20 };
  private duplicateWarnings: string[] = [];
  currentPage = 1;

  constructor(
    private filePath: string,
    private readonly stateStore: PlaylistStateStore,
  ) {}

  /** Wczytuje plik i zakładkę, scala kolejkę grania. Zwraca ostrzeżenia o duplikatach. */
  load(defaultShuffle: boolean, defaultPageSize: number): string[] {
    this.readFile();
    this.parse();
    this.state = this.stateStore.load(defaultShuffle, defaultPageSize);
    this.mergeOrder();
    this.stateStore.save(this.state);
    return this.duplicateWarnings;
  }

  get size(): number {
    return this.uniqueIds().length;
  }

  get totalLines(): number {
    return this.entries.length;
  }

  get pageSize(): number {
    return this.state.pageSize;
  }

  get shuffle(): boolean {
    return this.state.shuffle;
  }

  get cursor(): number {
    return this.state.cursor;
  }

  get cycleLength(): number {
    return this.state.order.length;
  }

  get warnings(): string[] {
    return this.duplicateWarnings;
  }

  /** Przełącza playlistę na inny plik i przeładowuje. Zwraca ostrzeżenia o duplikatach. */
  setFile(filePath: string): string[] {
    this.filePath = filePath;
    return this.load(this.state.shuffle, this.state.pageSize);
  }

  list(): PlaylistEntry[] {
    return this.entries;
  }

  /** Unikalne ID w kolejności pliku (pierwsze wystąpienie = oryginał). */
  uniqueIds(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const e of this.entries) {
      if (!seen.has(e.id)) {
        seen.add(e.id);
        out.push(e.id);
      }
    }
    return out;
  }

  /**
   * Oznacza utwory już obecne na SE (kolejka / grający) jako pominięte w tym cyklu,
   * żeby nie zostały dodane ponownie (np. po restarcie bota, gdy SE ma resztki z poprzedniej sesji).
   * Zwraca liczbę pominiętych utworów.
   */
  consumeActive(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const active = new Set(ids);
    const played = this.state.order.slice(0, this.state.cursor);
    const remaining = this.state.order.slice(this.state.cursor);

    let front = 0;
    while (front < remaining.length && active.has(remaining[front])) front++;
    const kept = remaining.filter((id) => !active.has(id));
    const removed = remaining.length - kept.length;
    if (removed === 0) return 0;

    this.state.order = played.concat(kept);
    this.state.cursor = this.state.cursor + front;
    this.stateStore.save(this.state);
    return removed;
  }

  findById(id: string): PlaylistEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  findByLine(line: number): PlaylistEntry | undefined {
    return this.entries.find((e) => e.line === line);
  }

  /**
   * Następny utwór do odegrania (cyklicznie przez całą playlistę, bez powtórek w cyklu).
   * `excludeIds` - pomiń utwory już obecne na SE (np. aktualnie grający po skipie).
   */
  next(excludeIds: ReadonlySet<string> = new Set()): PlaylistEntry | null {
    if (this.entries.length === 0) return null;
    if (this.state.order.length === 0) this.mergeOrder();

    const order = this.state.order;
    const traversal = order.slice(this.state.cursor).concat(order.slice(0, this.state.cursor));
    let chosen: PlaylistEntry | null = null;
    let fallback: PlaylistEntry | null = null;

    for (const id of traversal) {
      const entry = this.entries.find((e) => e.id === id) ?? null;
      if (!entry) continue;
      if (!fallback) fallback = entry;
      if (!excludeIds.has(id)) {
        chosen = entry;
        break;
      }
    }

    const entry = chosen ?? fallback;
    if (!entry) return null;

    this.state.cursor = order.indexOf(entry.id) + 1;
    if (this.state.cursor >= order.length) {
      this.startNewCycle(entry.id);
    }
    this.stateStore.save(this.state);
    return entry;
  }

  peek(): PlaylistEntry | null {
    if (this.state.order.length === 0) return null;
    const id = this.state.order[this.state.cursor];
    return this.entries.find((e) => e.id === id) ?? null;
  }

  add(raw: string, title?: string): Result<PlaylistEntry> {
    const id = extractVideoId(raw);
    if (!id) return { ok: false, error: `Nie rozpoznano YouTube ID w: "${raw}"` };

    const existing = this.findById(id);
    if (existing) {
      return { ok: false, error: `Utwór ${id} już jest w pliku (linia ${existing.line}).` };
    }

    this.lines.push(title ? `${raw} | ${title}` : raw);
    this.writeFile();
    this.parse();

    const played = this.state.order.slice(0, this.state.cursor);
    const remaining = this.state.order.slice(this.state.cursor).filter((x) => x !== id);
    if (this.state.shuffle) {
      const pos = Math.floor(Math.random() * (remaining.length + 1));
      remaining.splice(pos, 0, id);
    } else {
      remaining.push(id);
    }
    this.state.order = played.concat(remaining);
    this.stateStore.save(this.state);

    const entry = this.findById(id);
    return entry ? { ok: true, value: entry } : { ok: false, error: 'Wewnętrzny błąd po dodaniu utworu.' };
  }

  remove(line: number): Result<PlaylistEntry> {
    const entry = this.findByLine(line);
    if (!entry) return { ok: false, error: `Linia ${line} nie jest utworem w playliście.` };
    const idx = line - 1;
    this.lines.splice(idx, 1);
    this.writeFile();
    this.rebuildAfterChange();
    return { ok: true, value: entry };
  }

  /** Usuwa wiele linii naraz (numery linii z pliku). */
  removeLines(lines: number[]): Result<number> {
    const unique = [...new Set(lines)].sort((a, b) => b - a);
    let removed = 0;
    for (const line of unique) {
      const idx = line - 1;
      if (idx >= 0 && idx < this.lines.length) {
        this.lines.splice(idx, 1);
        removed++;
      }
    }
    if (removed === 0) return { ok: false, error: 'Brak wskazanych linii do usunięcia.' };
    this.writeFile();
    this.rebuildAfterChange();
    return { ok: true, value: removed };
  }

  setTitle(line: number, title: string): void {
    const entry = this.findByLine(line);
    if (!entry || !title) return;
    this.lines[line - 1] = `${entry.raw} | ${title}`;
    this.writeFile();
    entry.title = title;
  }

  setShuffle(on: boolean): void {
    this.state.shuffle = on;
    if (this.state.order.length > 0) {
      const played = this.state.order.slice(0, this.state.cursor);
      let remaining = this.state.order.slice(this.state.cursor);
      if (on) {
        remaining = shuffle(remaining);
      } else {
        const fileOrder = this.uniqueIds();
        const remainSet = new Set(remaining);
        remaining = fileOrder.filter((id) => remainSet.has(id));
      }
      this.state.order = played.concat(remaining);
    }
    this.stateStore.save(this.state);
  }

  setPageSize(n: number): void {
    this.state.pageSize = Math.max(1, Math.floor(n));
    this.stateStore.save(this.state);
  }

  /** Ręczny restart cyklu (nowa permutacja od zera). */
  reset(): void {
    this.startNewCycle(undefined);
    this.stateStore.save(this.state);
  }

  getPage(page: number, size: number): Page<PlaylistEntry> {
    const total = this.entries.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const p = Math.min(Math.max(1, Math.floor(page)), pages);
    const from = (p - 1) * size;
    const items = this.entries.slice(from, from + size);
    this.currentPage = p;
    return { items, page: p, pages, total, from: from + 1, to: from + items.length };
  }

  search(query: string): PlaylistEntry[] {
    const q = query.toLowerCase();
    return this.entries.filter(
      (e) =>
        e.title?.toLowerCase().includes(q) ||
        e.raw.toLowerCase().includes(q) ||
        e.id.toLowerCase().includes(q),
    );
  }

  status(): { total: number; unique: number; cursor: number; cycleLength: number; shuffle: boolean; pageSize: number; dupes: number } {
    return {
      total: this.entries.length,
      unique: this.uniqueIds().length,
      cursor: this.state.cursor,
      cycleLength: this.state.order.length,
      shuffle: this.state.shuffle,
      pageSize: this.state.pageSize,
      dupes: this.duplicateWarnings.length,
    };
  }

  private readFile(): void {
    let text: string;
    try {
      text = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.lines = [];
        writeFileSync(this.filePath, '', 'utf8');
        return;
      }
      throw err;
    }
    this.lines = text.split(/\r?\n/);
  }

  private writeFile(): void {
    writeFileSync(this.filePath, this.lines.join('\n') + (this.lines.length ? '\n' : ''), 'utf8');
  }

  private parse(): void {
    this.entries = [];
    this.duplicateWarnings = [];
    const firstLine = new Map<string, number>();
    this.lines.forEach((rawLine, i) => {
      const line = i + 1;
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const [urlPart, ...rest] = trimmed.split('|').map((p) => p.trim());
      const id = extractVideoId(urlPart);
      if (!id) return;
      const title = rest.join('|').trim() || undefined;
      const first = firstLine.get(id);
      if (first !== undefined) {
        this.duplicateWarnings.push(`Linia ${line} = duplikat linii ${first} (${id})`);
      } else {
        firstLine.set(id, line);
      }
      this.entries.push({ id, raw: urlPart, title, line });
    });
  }

  private rebuildAfterChange(): void {
    this.parse();
    const ids = new Set(this.uniqueIds());
    this.state.order = this.state.order.filter((id) => ids.has(id));
    this.state.cursor = Math.min(this.state.cursor, this.state.order.length);
    this.stateStore.save(this.state);
  }

  /** Scala kolejkę `order` z aktualną zawartością pliku: usuwa skasowane, wstrzykuje nowe w niewygraną część. */
  private mergeOrder(): void {
    const currentIds = this.uniqueIds();
    const currentSet = new Set(currentIds);

    let order = this.state.order.filter((id) => currentSet.has(id));
    let cursor = Math.min(this.state.cursor, order.length);

    const preservedSet = new Set(order);
    const missing = currentIds.filter((id) => !preservedSet.has(id));

    if (missing.length > 0 || order.length !== currentIds.length) {
      const played = order.slice(0, cursor);
      let remaining = order.slice(cursor).filter((id) => !played.includes(id));
      remaining = remaining.concat(missing);
      if (this.state.shuffle) remaining = shuffle(remaining);
      order = played.concat(remaining);
      cursor = played.length;
    }

    this.state.order = order;
    this.state.cursor = cursor;
  }

  /** Nowa permutacja po przejściu całego cyklu (lub ręczny reset). */
  private startNewCycle(lastPlayedId?: string): void {
    const ids = this.uniqueIds();
    if (ids.length === 0) {
      this.state.order = [];
      this.state.cursor = 0;
      return;
    }
    let order: string[];
    if (this.state.shuffle) {
      order = shuffle(ids);
      if (order.length > 1 && order[0] === lastPlayedId) {
        [order[0], order[1]] = [order[1], order[0]];
      }
    } else {
      order = ids;
      if (order.length > 1 && order[0] === lastPlayedId) {
        order = order.slice(1).concat(order[0]);
      }
    }
    this.state.order = order;
    this.state.cursor = 0;
  }
}
