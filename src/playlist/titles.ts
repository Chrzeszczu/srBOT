import type { SongRequestApi } from '../se/api.js';
import type { PlaylistStore } from './store.js';

export class TitleFetcher {
  constructor(
    private readonly api: SongRequestApi,
    private readonly throttleMs: number,
  ) {}

  private async wait(): Promise<void> {
    if (this.throttleMs > 0) {
      await new Promise((r) => setTimeout(r, this.throttleMs));
    }
  }

  /** Dociąga brakujące tytuły (z throttlingiem) i zapisuje je do pliku. */
  async fillMissing(playlist: PlaylistStore, log: (line: string) => void): Promise<void> {
    const missing = playlist.list().filter((e) => !e.title);
    if (missing.length === 0) return;

    log(`Tytuły: dociągam ${missing.length} brakujących tytułów (throttle ${this.throttleMs}ms)...`);
    let ok = 0;
    let fail = 0;

    for (const entry of missing) {
      await this.wait();
      try {
        const info = await this.api.getYoutubeInfo(entry.id);
        if (info?.title) {
          playlist.setTitle(entry.line, info.title);
          ok++;
        } else {
          fail++;
        }
      } catch {
        fail++;
      }
      if ((ok + fail) % 10 === 0) {
        log(`Tytuły: ${ok + fail}/${missing.length}...`);
      }
    }

    if (fail > 0) {
      log(`Tytuły: gotowe. Uzupełniono ${ok}, nie udało się ${fail} (zostaną same linki - spróbuj "backup reload").`);
    } else {
      log(`Tytuły: gotowe. Uzupełniono ${ok}.`);
    }
  }
}
