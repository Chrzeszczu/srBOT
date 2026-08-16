import type { Config } from '../config.js';
import { SongRequestApi, SongRequestError } from '../se/api.js';
import type { PlaylistStore } from '../playlist/store.js';
import type { Song } from '../se/types.js';

export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.tail;
    this.tail = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface BackupLogEntry {
  at: Date;
  kind: 'add' | 'skip' | 'error' | 'check';
  message: string;
}

export class BackupService {
  private enabled: boolean;
  private pollMs: number;
  private minQueueSize: number;
  private mutex = new Mutex();
  private timer: NodeJS.Timeout | null = null;
  private lastAdded: string | null = null;
  private lastAddedAt: Date | null = null;

  constructor(
    private readonly config: Config,
    private readonly api: SongRequestApi,
    private readonly playlist: PlaylistStore,
    private readonly log: (line: string) => void,
  ) {
    this.enabled = config.backupEnabled;
    this.pollMs = config.backupPollIntervalMs;
    this.minQueueSize = config.backupMinQueueSize;
  }

  /** Zmiana interwału sprawdzania backupu na żywo (bez restartu bota). */
  setPollInterval(ms: number): void {
    this.pollMs = Math.max(1000, ms);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = setInterval(() => {
        void this.pollSafetyCheck();
      }, this.pollMs);
      this.log(`Backup: interwał sprawdzania = ${this.pollMs / 1000}s.`);
    }
  }

  /** Zmiana docelowej liczby utworów trzymanych w kolejce (na żywo). */
  setMinQueueSize(n: number): void {
    this.minQueueSize = Math.max(1, Math.floor(n));
    this.log(`Backup: minimalna kolejka = ${this.minQueueSize} utworów.`);
    void this.ensureMusicPlaying();
  }

  setEnabled(value: boolean): void {
    this.enabled = value;
    this.log(`Backup ${value ? 'włączony' : 'wyłączony'}`);
    if (value) {
      void this.ensureMusicPlaying();
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get state(): { enabled: boolean; minQueueSize: number; lastAdded: string | null; lastAddedAt: Date | null } {
    return { enabled: this.enabled, minQueueSize: this.minQueueSize, lastAdded: this.lastAdded, lastAddedAt: this.lastAddedAt };
  }

  start(): void {
    this.log(
      `Backup start: ${this.playlist.size} utworów w playliście (${this.config.backupShuffle ? 'shuffle' : 'kolejność pliku'}), min. kolejka ${this.minQueueSize}.`,
    );
    void this.ensureMusicPlaying();
    this.timer = setInterval(() => {
      void this.pollSafetyCheck();
    }, this.pollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Utwór ruszył (też po skipie z dashboardu) albo gracz nie ma czego zagrać -
   *  kolejka się zmniejszyła, dołóż do docelowego poziomu, żeby zawsze był bufor.
   *  `nextSong` wykluczamy wprost - getPlaying() bywa chwilowo pusty po zmianie. */
  onNextSong(nextSong: Song | undefined): void {
    if (!this.enabled) return;
    const exclude = nextSong?.videoId ? new Set([nextSong.videoId]) : new Set<string>();
    void this.ensureMusicPlaying(nextSong ? false : true, exclude);
  }

  onQueueChanged(): void {
    if (!this.enabled) return;
    void this.ensureMusicPlaying(false);
  }

  /** Wywoływane po skipie (realtime lub nasza komenda) - wymuś sprawdzenie backupu. */
  onSkip(): void {
    if (!this.enabled) return;
    void this.ensureMusicPlaying(true);
  }

  onPlay(): void {
    if (!this.enabled) return;
    void this.ensureMusicPlaying(false);
  }

  private async pollSafetyCheck(): Promise<void> {
    if (!this.enabled) return;
    await this.ensureMusicPlaying(false);
  }

  /**
   * Główna logika: utrzymuj w kolejce SR zawsze co najmniej `minQueueSize` utworów,
   * żeby naturalne zakończenie utworu lub skip z zewnątrz (nie przez bota) nigdy
   * nie zostawiły pustej kolejki i nie rozjechały stanu.
   * Po skipie getPlaying() potrafi zwracać przeskoczony utwór - nie blokuj,
   * tylko wyklucz go (i wszystko, co już jest w kolejce), żeby nie dodać drugi raz.
   */
  async ensureMusicPlaying(force = false, extraExcludeIds: ReadonlySet<string> = new Set()): Promise<void> {
    await this.mutex.run(async () => {
      if (!this.enabled) return;

      let queue: Song[];
      try {
        queue = await this.api.getQueue();
      } catch (err) {
        this.logError('Nie udało się pobrać kolejki', err);
        return;
      }

      if (queue.length >= this.minQueueSize) {
        return;
      }

      let playing: Song | null = null;
      try {
        playing = await this.api.getPlaying();
      } catch (err) {
        if (force) {
          playing = null;
        } else {
          this.logError('Nie udało się pobrać grającego utworu', err);
          return;
        }
      }

      const excludeIds = new Set<string>();
      if (playing?.videoId) excludeIds.add(playing.videoId);
      for (const song of queue) {
        if (song.videoId) excludeIds.add(song.videoId);
      }
      for (const id of extraExcludeIds) {
        if (id) excludeIds.add(id);
      }

      // Dołóż utwory, aż kolejka osiągnie docelowy poziom.
      // Przed każdym dodaniem odśwież kolejkę, żeby uniknąć duplikatów
      // (race: inny źródło mogło dodać utwór w międzyczasie).
      let added = 0;
      while (true) {
        let freshQueue: Song[];
        try {
          freshQueue = await this.api.getQueue();
        } catch {
          break;
        }
        if (freshQueue.length >= this.minQueueSize) break;
        // Odśwież excludeIds z aktualnej kolejki
        for (const song of freshQueue) {
          if (song.videoId) excludeIds.add(song.videoId);
        }
        if (playing?.videoId) excludeIds.add(playing.videoId);

        const entry = this.playlist.next(excludeIds);
        if (!entry) {
          this.log('Brak utworów w playliście backupu - dodaj je do playlist.txt');
          break;
        }

        try {
          const res = await this.api.addSong(entry.id);
          const rid = res.videoId || entry.id;
          excludeIds.add(rid);
          added++;
          this.lastAdded = rid;
          this.lastAddedAt = new Date();
          const title = entry.title || res.title || res.videoId;
          this.log(`Backup: dodano "${title}" (${rid}) do kolejki.`);
        } catch (err) {
          this.logError(`Nie udało się dodać utworu ${entry.id}`, err);
          break;
        }
      }
    });
  }

  private logError(prefix: string, err: unknown): void {
    if (err instanceof SongRequestError) {
      this.log(`${prefix}: ${err.message}`);
    } else if (err instanceof Error) {
      this.log(`${prefix}: ${err.message}`);
    } else {
      this.log(`${prefix}: ${String(err)}`);
    }
  }
}
