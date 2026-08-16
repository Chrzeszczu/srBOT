import { io, Socket } from 'socket.io-client';
import type { Config } from '../config.js';
import type { Song } from './types.js';

export interface SongRequestEvent {
  song?: Song;
  nextSong?: Song | undefined;
  songId?: string;
  user?: string;
  volume?: number;
  queue?: 'queue' | 'pending';
}

export interface RealtimeHandlers {
  onNext?: (nextSong: Song | undefined) => void;
  onQueueAdd?: (song: Song, queue: 'queue' | 'pending') => void;
  onQueueRemove?: (songId: string, queue: 'queue' | 'pending') => void;
  onQueueClear?: (queue: 'queue' | 'pending') => void;
  onSkip?: () => void;
  onPlay?: () => void;
  onPause?: () => void;
  onVolume?: (volume: number) => void;
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  onError?: (message: string) => void;
}

const EVENT_MAP: Record<string, keyof SongRequestEvent> = {
  'songrequest:song:next': 'nextSong',
  'songrequest:queue:add': 'song',
  'songrequest:queue:remove': 'songId',
  'songrequest:skip': 'songId',
};

export class RealtimeClient {
  private socket: Socket | null = null;
  private connected = false;

  constructor(
    private readonly config: Config,
    private readonly handlers: RealtimeHandlers,
  ) {}

  connect(): void {
    const socket = io('https://realtime.streamelements.com', {
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 15000,
    });
    this.socket = socket;

    socket.on('connect', () => {
      this.connected = true;
      socket.emit('authenticate', { method: 'jwt', token: this.config.jwt });
    });

    socket.on('disconnect', (reason: string) => {
      this.connected = false;
      this.handlers.onDisconnected?.(reason);
    });

    socket.on('authenticated', () => {
      this.subscribe();
      this.handlers.onConnected?.();
    });

    socket.on('unauthorized', (err: unknown) => {
      this.handlers.onError?.(`Nieautoryzowany dostęp do realtime: ${JSON.stringify(err)}`);
    });

    socket.on('connect_error', (err: Error) => {
      this.handlers.onError?.(`Błąd połączenia realtime: ${err.message}`);
    });

    for (const [eventName, key] of Object.entries(EVENT_MAP)) {
      socket.on(eventName, (payload: SongRequestEvent) => this.route(eventName, payload));
    }

    socket.on('songrequest:queue:clear', (payload: SongRequestEvent) => {
      this.handlers.onQueueClear?.(payload.queue ?? 'queue');
    });
  }

  private route(eventName: string, payload: SongRequestEvent): void {
    const key = EVENT_MAP[eventName] as 'nextSong' | 'song' | 'songId';
    switch (key) {
      case 'nextSong':
        this.handlers.onNext?.(payload.nextSong);
        break;
      case 'song':
        if (payload.song) {
          this.handlers.onQueueAdd?.(payload.song, payload.queue ?? 'queue');
        }
        break;
      case 'songId':
        if (eventName === 'songrequest:queue:remove') {
          this.handlers.onQueueRemove?.(payload.songId ?? '', payload.queue ?? 'queue');
        } else {
          this.handlers.onSkip?.();
        }
        break;
    }
  }

  private subscribe(): void {
    const socket = this.socket;
    if (!socket) return;
    const room = `songrequest::${this.config.channelId}`;
    socket.emit('subscribe', { room }, (error: Error | null) => {
      if (error) {
        this.handlers.onError?.(`Błąd subskrypcji ${room}: ${error.message}`);
      }
    });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  disconnect(): void {
    this.socket?.disconnect();
    this.socket = null;
  }
}
