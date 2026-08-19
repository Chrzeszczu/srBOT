import { EventEmitter } from 'node:events';
import type { Config } from '../config.js';
import { SongRequestApi, SongRequestError } from '../se/api.js';
import { RealtimeClient } from '../se/realtime.js';
import { PlaylistStore } from '../playlist/store.js';
import { PlaylistStateStore } from '../playlist/state.js';
import { TitleFetcher } from '../playlist/titles.js';
import { BackupService, Mutex } from '../service/backup.js';
import { StreamHistory } from '../service/history.js';
import type { Song } from '../se/types.js';

export interface RuntimeSettings {
  backupEnabled: boolean;
  backupShuffle: boolean;
  backupPollIntervalMs: number;
  backupMinQueueSize: number;
  autoAcceptEnabled: boolean;
  autoAcceptIntervalMin: number;
  titleThrottleMs: number;
  pageSizeDefault: number;
  historyEnabled: boolean;
  historyDir: string;
}

/**
 * Wspólne jądro: API StreamElements, realtime, backup, playlista.
 * Emituje "log" (linie tekstu) - konsumenci: CLI (konsola), GUI (SSE), ewentualnie Discord.
 * Runtime zawiera ustawienia możliwe do zmiany na żywo (web UI) bez restartu bota.
 */
export class Controller extends EventEmitter {
  readonly config: Config;
  readonly api: SongRequestApi;
  readonly realtime: RealtimeClient;
  readonly playlist: PlaylistStore;
  readonly backup: BackupService;
  readonly history: StreamHistory;
  readonly runtime: RuntimeSettings;
  /** Persystencja zmian na żywo do config.json (podpinana w index.ts). */
  persistRuntime?: (patch: Record<string, unknown>) => void;
  /** Hook do sprawdzania aktualizacji (podpinana w server.ts). */
  onUpdateCheck?: () => Promise<string>;
  /** Hook do nakładania aktualizacji (podpinana w server.ts). */
  onUpdateApply?: () => Promise<string>;
  private readonly titles: TitleFetcher;
  private readonly pendingLock = new Mutex();
  private pendingTimer: NodeJS.Timeout | null = null;
  private acceptBatchTimer: NodeJS.Timeout | null = null;
  private realtimeConnected = false;
  private started = false;

  constructor(config: Config) {
    super();
    this.config = config;
    this.runtime = {
      backupEnabled: config.backupEnabled,
      backupShuffle: config.backupShuffle,
      backupPollIntervalMs: config.backupPollIntervalMs,
      backupMinQueueSize: config.backupMinQueueSize,
      autoAcceptEnabled: config.autoAcceptEnabled,
      autoAcceptIntervalMin: config.autoAcceptIntervalMin,
      titleThrottleMs: config.titleThrottleMs,
      pageSizeDefault: config.pageSizeDefault,
      historyEnabled: config.historyEnabled,
      historyDir: config.historyDir,
    };

    this.api = new SongRequestApi(config);
    const stateStore = new PlaylistStateStore(config.statePath);
    this.playlist = new PlaylistStore(config.playlistPath, stateStore);
    this.backup = new BackupService(config, this.api, this.playlist, (line) => this.emit('log', line));
    this.history = new StreamHistory(config.historyDir, config.historyEnabled);
    this.titles = new TitleFetcher(this.api, config.titleThrottleMs);

    this.realtime = new RealtimeClient(config, {
      onNext: (nextSong) => {
        if (nextSong) {
          this.emit('log', `Realtime: gra następny utwór "${nextSong.title ?? nextSong.videoId}".`);
        } else {
          this.emit('log', 'Realtime: brak następnego utworu - sprawdzam backup...');
        }
        // Każdy "song:next" (także skip z dashboardu) zmniejsza kolejkę o jeden -
        // od razu dołóż, żeby zawsze był bufor.
        this.backup.onNextSong(nextSong);
      },
      onQueueAdd: (song, queue) => {
        if (queue === 'queue') {
          this.emit('log', `Realtime: dodano "${song.title}" (${song.user?.username ?? '?'}).`);
          this.history.append(song);
        } else {
          this.emit('log', `Realtime: nowy utwór do moderacji: "${song.title}" (${song.user?.username ?? '?'}).`);
          if (this.runtime.autoAcceptEnabled && this.runtime.autoAcceptIntervalMin === 0) {
            void this.api
              .approvePending(song._id)
              .then(() => {
                this.emit('log', `Auto-akceptacja: zaakceptowano "${song.title}" (${song.user?.username ?? '?'}).`);
              })
              .catch(() => {
                // Mógł już zostać zaakceptowany przez sweep - ignoruj.
              });
          }
        }
        this.emit('panel-changed');
      },
      onQueueRemove: (songId, queue) => {
        this.emit('log', `Realtime: usunięto z kolejki ${queue}: ${songId}.`);
        this.backup.onQueueChanged();
        this.emit('panel-changed');
      },
      onQueueClear: (queue) => {
        this.emit('log', `Realtime: wyczyszczono kolejkę ${queue}.`);
        this.backup.onQueueChanged();
        this.emit('panel-changed');
      },
      onSkip: () => {
        this.emit('log', 'Realtime: pominięto utwór.');
        this.backup.onSkip();
        this.emit('panel-changed');
      },
      onPlay: () => {
        this.backup.onPlay();
        this.emit('panel-changed');
      },
      onVolume: (v) => this.emit('log', `Realtime: głośność ustawiona na ${v}.`),
      onConnected: () => {
        this.realtimeConnected = true;
        this.emit('log', 'Połączono z realtime StreamElements.');
      },
      onDisconnected: (reason) => {
        this.realtimeConnected = false;
        this.emit('log', `Realtime rozłączony: ${reason}.`);
      },
      onError: (msg) => this.emit('log', `REALTIME: ${msg}`),
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    const warnings = this.reloadPlaylist();
    for (const w of warnings) this.emit('log', `UWAGA: ${w}`);

    void this.initialize();

    void this.titles
      .fillMissing(this.playlist, (line) => this.emit('log', line))
      .catch((err: unknown) => this.emit('log', `Tytuły: błąd: ${err instanceof Error ? err.message : String(err)}`));

    this.restartAutoAccept();
  }

  /**
   * Po restarcie StreamElements może mieć resztki z poprzedniej sesji (grający + kolejka).
   * Oznacz je jako zużyte w playliście, żeby nie zostały dodane ponownie, potem rusz backup.
   */
  private async initialize(): Promise<void> {
    try {
      const [queue, playing] = await Promise.all([
        this.api.getQueue().catch(() => [] as Song[]),
        this.api.getPlaying().catch(() => null),
      ]);
      const ids = new Set<string>();
      for (const song of queue) {
        if (song.videoId) ids.add(song.videoId);
      }
      if (playing?.videoId) ids.add(playing.videoId);

      if (ids.size > 0) {
        const removed = this.playlist.consumeActive([...ids]);
        if (removed > 0) {
          this.emit(
            'log',
            `Synchronizacja SE: pominięto ${removed} utworów już obecnych na StreamElements w tym cyklu.`,
          );
        }
      }
    } catch (err) {
      this.emit('log', `Synchronizacja SE: błąd: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.backup.start();
    this.realtime.connect();
  }

  stop(): void {
    this.backup.stop();
    this.realtime.disconnect();
    if (this.pendingTimer) {
      clearInterval(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.acceptBatchTimer) {
      clearInterval(this.acceptBatchTimer);
      this.acceptBatchTimer = null;
    }
  }

  restart(): void {
    this.stop();
    this.started = false;
    this.start();
  }

  /** Liczba utworów oczekujących na moderację (do statusu). */
  async pendingCount(): Promise<number> {
    try {
      return (await this.api.getPending()).length;
    } catch {
      return 0;
    }
  }

  acceptPending(songId: string): Promise<string> {
    return this.pendingLock.run(async () => {
      try {
        await this.api.approvePending(songId);
        this.emit('panel-changed');
        return `Zaakceptowano z moderacji: ${songId}.`;
      } catch (err) {
        return `Nie udało się zaakceptować ${songId}: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }

  declinePending(songId: string): Promise<string> {
    return this.pendingLock.run(async () => {
      try {
        await this.api.declinePending(songId);
        this.emit('panel-changed');
        return `Odrzucono z moderacji: ${songId}.`;
      } catch (err) {
        return `Nie udało się odrzucić ${songId}: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }

  acceptAllPending(): Promise<string> {
    return this.pendingLock.run(async () => {
      try {
        const pending = await this.api.getPending();
        if (pending.length === 0) return 'Brak utworów oczekujących na moderację.';
        let ok = 0;
        const errors: string[] = [];
        for (const song of pending) {
          try {
            await this.api.approvePending(song._id);
            ok++;
          } catch (err) {
            errors.push(`${song.title ?? song._id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        this.emit('panel-changed');
        const msg = `Zaakceptowano ${ok} z ${pending.length} utworów.${errors.length ? ` Błędy: ${errors.join('; ')}` : ''}`;
        this.emit('log', msg);
        return msg;
      } catch (err) {
        return `Nie udało się pobrać listy oczekujących: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }

  declineAllPending(): Promise<string> {
    return this.pendingLock.run(async () => {
      try {
        const pending = await this.api.getPending();
        if (pending.length === 0) return 'Brak utworów oczekujących na moderację.';
        let ok = 0;
        const errors: string[] = [];
        for (const song of pending) {
          try {
            await this.api.declinePending(song._id);
            ok++;
          } catch (err) {
            errors.push(`${song.title ?? song._id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        this.emit('panel-changed');
        const msg = `Odrzucono ${ok} z ${pending.length} utworów.${errors.length ? ` Błędy: ${errors.join('; ')}` : ''}`;
        this.emit('log', msg);
        return msg;
      } catch (err) {
        return `Nie udało się pobrać listy oczekujących: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }

  /** Znajdź utwór w moderacji po videoId (odporne na przesunięcia listy). */
  private async findPendingByVideoId(videoId: string): Promise<Song | undefined> {
    const pending = await this.api.getPending();
    return pending.find((s) => s.videoId === videoId);
  }

  acceptPendingByVideoId(videoId: string): Promise<string> {
    return this.pendingLock.run(async () => {
      const song = await this.findPendingByVideoId(videoId);
      if (!song) return `Nie znaleziono utworu ${videoId} w moderacji.`;
      try {
        await this.api.approvePending(song._id);
        this.emit('panel-changed');
        return `Zaakceptowano: ${song.title ?? song.videoId} (${song.user?.username ?? '?'}).`;
      } catch (err) {
        return `Nie udało się zaakceptować ${song._id}: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }

  declinePendingByVideoId(videoId: string): Promise<string> {
    return this.pendingLock.run(async () => {
      const song = await this.findPendingByVideoId(videoId);
      if (!song) return `Nie znaleziono utworu ${videoId} w moderacji.`;
      try {
        await this.api.declinePending(song._id);
        this.emit('panel-changed');
        return `Odrzucono: ${song.title ?? song.videoId} (${song.user?.username ?? '?'}).`;
      } catch (err) {
        return `Nie udało się odrzucić ${song._id}: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }

  /** Usuń utwór z kolejki SR po videoId. */
  async removeFromQueueByVideoId(videoId: string): Promise<string> {
    const queue = await this.api.getQueue();
    const song = queue.find((s) => s.videoId === videoId);
    if (!song) return `Nie znaleziono utworu ${videoId} w kolejce SR.`;
    try {
      await this.api.removeSong(song._id);
      this.backup.onQueueChanged();
      this.emit('panel-changed');
      return `Usunięto z kolejki: ${song.title ?? song._id} (${song.user?.username ?? '?'}).`;
    } catch (err) {
      return `Nie udało się usunąć ${song._id}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** Pomiń bieżący utwór (próby: /skip, potem /player/next). */
  async skipCurrent(): Promise<string> {
    const attempts: Array<[string, () => Promise<void>]> = [
      ['/skip', () => this.api.skipCurrent()],
      ['/player/next', () => this.api.playerAction('/player/next')],
    ];
    let lastError = '';
    for (const [name, fn] of attempts) {
      try {
        await fn();
        this.backup.onSkip();
        this.emit('panel-changed');
        return `Pominięto bieżący utwór (${name}).`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof SongRequestError && err.status >= 500) break;
      }
    }
    return `Skip nie działa (${lastError}). Pomiń ręcznie na playerze SE albo usuń utwór z kolejki.`;
  }

  /** Okresowe dociąganie pending dla trybu natychmiastowego (0 min) - samo realtime bywa zawodne. */
  private async sweepPending(): Promise<void> {
    if (!this.runtime.autoAcceptEnabled || this.runtime.autoAcceptIntervalMin !== 0) return;
    await this.pendingLock.run(async () => {
      try {
        const pending = await this.api.getPending();
        if (pending.length === 0) return;
        for (const song of pending) {
          try {
            await this.api.approvePending(song._id);
            this.emit('log', `Auto-akceptacja: zaakceptowano "${song.title ?? song.videoId}" (${song.user?.username ?? '?'}).`);
          } catch (err) {
            this.emit('log', `Auto-akceptacja: błąd dla ${song._id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        this.emit('panel-changed');
      } catch (err) {
        this.emit('log', `Auto-akceptacja: błąd pobierania listy: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /**
   * Timer(y) auto-akceptacji wg ustawień:
   * - wyłączona: brak;
   * - 0 min: natychmiast - sweep co backupPollIntervalMs + approve przy queue:add;
   * - N>0 min: batch co N minut (acceptAllPending).
   */
  private restartAutoAccept(): void {
    if (this.pendingTimer) {
      clearInterval(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.acceptBatchTimer) {
      clearInterval(this.acceptBatchTimer);
      this.acceptBatchTimer = null;
    }
    if (!this.runtime.autoAcceptEnabled) return;
    if (this.runtime.autoAcceptIntervalMin === 0) {
      this.pendingTimer = setInterval(() => {
        void this.sweepPending();
      }, this.runtime.backupPollIntervalMs);
    } else {
      const ms = this.runtime.autoAcceptIntervalMin * 60_000;
      this.acceptBatchTimer = setInterval(() => {
        void this.acceptAllPending();
      }, ms);
    }
  }

  /** Przeładuj playlistę z pliku przy bieżących ustawieniach runtime. Zwraca ostrzeżenia. */
  reloadPlaylist(): string[] {
    return this.playlist.load(this.runtime.backupShuffle, this.runtime.pageSizeDefault);
  }

  /**
   * Zastosuj zmiany ustawień na żywo (bez restartu).
   * Pola poza listą: channelId, jwt, statePath -> wymagają restartu (ignorowane tutaj).
   */
  applyRuntime(patch: Partial<RuntimeSettings>): void {
    if (patch.backupEnabled !== undefined && patch.backupEnabled !== this.runtime.backupEnabled) {
      this.runtime.backupEnabled = patch.backupEnabled;
      this.backup.setEnabled(patch.backupEnabled);
    }
    if (patch.backupShuffle !== undefined && patch.backupShuffle !== this.runtime.backupShuffle) {
      this.runtime.backupShuffle = patch.backupShuffle;
      this.playlist.setShuffle(patch.backupShuffle);
    }
    if (
      patch.backupPollIntervalMs !== undefined &&
      patch.backupPollIntervalMs !== this.runtime.backupPollIntervalMs
    ) {
      this.runtime.backupPollIntervalMs = patch.backupPollIntervalMs;
      this.backup.setPollInterval(patch.backupPollIntervalMs);
      this.restartAutoAccept();
    }
    if (
      patch.autoAcceptIntervalMin !== undefined &&
      patch.autoAcceptIntervalMin !== this.runtime.autoAcceptIntervalMin
    ) {
      this.runtime.autoAcceptIntervalMin = patch.autoAcceptIntervalMin;
      if (this.runtime.autoAcceptEnabled) {
        const mode = this.runtime.autoAcceptIntervalMin === 0 ? 'natychmiast' : `co ${this.runtime.autoAcceptIntervalMin} min`;
        this.emit('log', `Auto-akceptacja: interwał ustawiony na ${mode}.`);
      }
      this.restartAutoAccept();
    }
    if (
      patch.autoAcceptEnabled !== undefined &&
      patch.autoAcceptEnabled !== this.runtime.autoAcceptEnabled
    ) {
      this.runtime.autoAcceptEnabled = patch.autoAcceptEnabled;
      if (patch.autoAcceptEnabled) {
        const mode = this.runtime.autoAcceptIntervalMin === 0
          ? 'natychmiast'
          : `co ${this.runtime.autoAcceptIntervalMin} min`;
        this.emit('log', `Auto-akceptacja włączona (${mode}) - sprawdzam zaległe utwory...`);
        void this.acceptAllPending();
      } else {
        this.emit('log', 'Auto-akceptacja wyłączona.');
      }
      this.restartAutoAccept();
    }
    if (
      patch.backupMinQueueSize !== undefined &&
      patch.backupMinQueueSize !== this.runtime.backupMinQueueSize
    ) {
      this.runtime.backupMinQueueSize = patch.backupMinQueueSize;
      this.backup.setMinQueueSize(patch.backupMinQueueSize);
    }
    if (patch.titleThrottleMs !== undefined) {
      this.runtime.titleThrottleMs = patch.titleThrottleMs;
    }
    if (patch.pageSizeDefault !== undefined && patch.pageSizeDefault !== this.runtime.pageSizeDefault) {
      this.runtime.pageSizeDefault = patch.pageSizeDefault;
      this.playlist.setPageSize(patch.pageSizeDefault);
    }
    if (patch.historyEnabled !== undefined && patch.historyEnabled !== this.runtime.historyEnabled) {
      this.runtime.historyEnabled = patch.historyEnabled;
      this.history.setEnabled(patch.historyEnabled);
    }
    if (patch.historyDir !== undefined && patch.historyDir !== this.runtime.historyDir) {
      this.runtime.historyDir = patch.historyDir;
      this.history.setDir(patch.historyDir);
    }
  }

  get connected(): boolean {
    return this.realtimeConnected;
  }
}
