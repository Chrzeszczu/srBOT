import type { Config } from '../config.js';
import type {
  BackupPlaylistPage,
  HistoryResponse,
  PlayerStatus,
  Song,
  SongrequestSettings,
} from './types.js';

const API_BASE = 'https://api.streamelements.com/kappa/v2';

export class SongRequestError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SongRequestError';
  }
}

export class SongRequestApi {
  private readonly base: string;
  private readonly auth: string;

  constructor(private readonly config: Config) {
    this.base = `${API_BASE}/songrequest/${config.channelId}`;
    this.auth = `bearer ${config.jwt}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        ...init,
        headers: {
          Authorization: this.auth,
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new SongRequestError(0, `Timeout (15s) dla ${path}`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      let detail = await res.text();
      try {
        const parsed = JSON.parse(detail) as { message?: string };
        if (parsed.message) detail = parsed.message;
      } catch {
        // ignore
      }
      throw new SongRequestError(res.status, `[${res.status}] ${path}: ${detail}`);
    }

    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  getQueue(): Promise<Song[]> {
    return this.request<Song[]>('/queue');
  }

  getPending(): Promise<Song[]> {
    return this.request<Song[]>('/pending');
  }

  getPlaying(): Promise<Song | null> {
    return this.request<Song>('/playing').catch((err: unknown) => {
      if (err instanceof SongRequestError && err.status === 404) return null;
      throw err;
    });
  }

  getNext(): Promise<Song | null> {
    return this.request<Song>('/next')
      .then((song) => {
        // Endpoint bywa niepoprawny i zwraca pusty obiekt - traktuj jak "brak".
        if (song && !song._id && !song.videoId && !song.title) return null;
        return song;
      })
      .catch((err: unknown) => {
        if (err instanceof SongRequestError && err.status === 404) return null;
        throw err;
      });
  }

  getHistory(limit = 10, offset = 0): Promise<HistoryResponse> {
    return this.request<HistoryResponse>(`/history?limit=${limit}&offset=${offset}`);
  }

  getPlayer(): Promise<PlayerStatus> {
    return this.request<PlayerStatus>('/player');
  }

  getSettings(): Promise<SongrequestSettings> {
    return this.request<SongrequestSettings>('/settings');
  }

  getBackupPlaylist(limit = 100, page?: string): Promise<BackupPlaylistPage> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (page) query.set('page', page);
    return this.request<BackupPlaylistPage>(`/playlist?${query.toString()}`);
  }

  addSong(video: string): Promise<Song> {
    return this.request<Song>('/queue', {
      method: 'POST',
      body: JSON.stringify({ video }),
    });
  }

  removeSong(songId: string): Promise<void> {
    return this.request<void>(`/queue/${songId}`, { method: 'DELETE' });
  }

  /**
   * Akceptacja utworu z moderacji. Endpoint nieudokumentowany - próbujemy po kolei
   * kilku ścieżek, pierwsza działająca wygrywa (zweryfikowane na żywo w logu błędu).
   */
  async approvePending(songId: string): Promise<void> {
    const attempts: Array<() => Promise<void>> = [
      () => this.request<void>(`/pending/${songId}/approve`, { method: 'POST', body: JSON.stringify({ approve: true }) }),
      () => this.request<void>(`/pending/${songId}`, { method: 'POST', body: '{}' }),
      () => this.request<void>('/pending', { method: 'POST', body: JSON.stringify({ songId }) }),
    ];
    let lastError = '';
    for (const fn of attempts) {
      try {
        await fn();
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof SongRequestError && err.status >= 500) break;
      }
    }
    throw new SongRequestError(0, `Brak działającej ścieżki akceptacji (${lastError})`);
  }

  /**
   * Odrzucenie utworu z moderacji: POST /pending/{id}/reject (znaleziony na żywo).
   * UWAGA: POST /pending/{id}/approve z { approve: false } NIE odrzuca - zawsze akceptuje.
   */
  async declinePending(songId: string): Promise<void> {
    const attempts: Array<() => Promise<void>> = [
      () => this.request<void>(`/pending/${songId}/reject`, { method: 'POST', body: '{}' }),
    ];
    let lastError = '';
    for (const fn of attempts) {
      try {
        await fn();
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof SongRequestError && err.status >= 500) break;
      }
    }
    throw new SongRequestError(0, `Brak działającej ścieżki odrzucenia (${lastError})`);
  }

  setPlayerState(state: 'play' | 'pause'): Promise<void> {
    return this.request<void>(`/player/${state}`, { method: 'POST', body: '{}' });
  }

  setVolume(volume: number): Promise<void> {
    return this.request<void>('/player/volume', {
      method: 'POST',
      body: JSON.stringify({ volume: Math.max(0, Math.min(100, volume)) }),
    });
  }

  /** Skip bieżącego utworu (nieudokumentowany, ale działający endpoint: POST /songrequest/{channel}/skip). */
  skipCurrent(): Promise<void> {
    return this.request<void>('/skip', { method: 'POST', body: '{}' });
  }

  /** Alternatywny wariant nieudokumentowanego skipa (fallback). */
  playerAction(path: string): Promise<void> {
    return this.request<void>(path, { method: 'POST', body: '{}' });
  }

  async getYoutubeInfo(videoId: string): Promise<Song | null> {
    const url = `https://api.streamelements.com/kappa/v2/songrequest/youtube?videoId=${encodeURIComponent(videoId)}`;
    const res = await fetch(url, { headers: { Authorization: this.auth } });
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = await res.text();
      throw new SongRequestError(res.status, `[${res.status}] youtube lookup: ${detail}`);
    }
    return (await res.json()) as Song;
  }

  async searchSongs(query: string): Promise<Array<{ videoId: string; thumbnail: string; title: string }>> {
    const url = `https://api.streamelements.com/kappa/v2/songrequest/youtube?search=${encodeURIComponent(query)}`;
    const res = await fetch(url, { headers: { Authorization: this.auth } });
    if (!res.ok) {
      const detail = await res.text();
      throw new SongRequestError(res.status, `[${res.status}] youtube search: ${detail}`);
    }
    return (await res.json()) as Array<{ videoId: string; thumbnail: string; title: string }>;
  }
}

export function extractVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (/^[0-9A-Za-z_-]{11}$/.test(trimmed)) return trimmed;
  const match = trimmed.match(
    /(?:youtube\.com\/(?:watch\?.*?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([0-9A-Za-z_-]{11})/,
  );
  return match ? match[1] : null;
}
