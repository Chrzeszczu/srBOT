import { readFileSync, writeFileSync } from 'node:fs';

export interface PlaylistState {
  order: string[];
  cursor: number;
  shuffle: boolean;
  pageSize: number;
}

export class PlaylistStateStore {
  constructor(private readonly path: string) {}

  load(defaultShuffle: boolean, defaultPageSize: number): PlaylistState {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<PlaylistState>;
      return this.sanitize(raw, defaultShuffle, defaultPageSize);
    } catch {
      // Brak pliku albo uszkodzony JSON -> zaczynamy od nowa.
      return this.sanitize({}, defaultShuffle, defaultPageSize);
    }
  }

  save(state: PlaylistState): void {
    writeFileSync(this.path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  private sanitize(raw: Partial<PlaylistState>, defaultShuffle: boolean, defaultPageSize: number): PlaylistState {
    const order = Array.isArray(raw.order) ? raw.order.filter((x) => typeof x === 'string') : [];
    const cursor = Number.isInteger(raw.cursor) ? Math.max(0, (raw.cursor as number)) : 0;
    const shuffle = typeof raw.shuffle === 'boolean' ? raw.shuffle : defaultShuffle;
    const pageSize = Number.isInteger(raw.pageSize) && (raw.pageSize as number) > 0 ? (raw.pageSize as number) : defaultPageSize;
    return { order, cursor, shuffle, pageSize };
  }
}
