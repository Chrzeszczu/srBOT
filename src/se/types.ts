export interface SongUser {
  providerId?: string;
  username: string;
  subscriber?: boolean;
}

export interface Song {
  _id: string;
  videoId: string;
  title: string;
  duration: number;
  start?: number;
  end?: number;
  channel?: string;
  amount?: number;
  message?: string;
  user?: SongUser;
  promoted?: boolean;
  skipped?: boolean;
  url?: string;
  type?: string;
  source?: string;
  approvedBy?: string;
  provider?: string;
  voteskips?: Array<{ username?: string }>;
  tags?: string[];
  statistics?: {
    viewCount?: number;
    likeCount?: number;
    dislikeCount?: number;
  };
  categoryId?: number;
}

export interface HistoryEntry {
  _id: string;
  song: Song;
  createdAt: string;
}

export interface HistoryResponse {
  limit: number;
  offset: number;
  total: number;
  history: HistoryEntry[];
}

export interface PlayerStatus {
  state: 'playing' | 'paused' | string;
  volume: number;
}

export interface BackupPlaylistPage {
  limit: number;
  nextPage?: string;
  total: number;
  videos: Array<{ videoId: string; title: string; channel?: string }>;
}

export interface SongrequestSettings {
  enabled: boolean;
  moderation: boolean;
  [key: string]: unknown;
}
