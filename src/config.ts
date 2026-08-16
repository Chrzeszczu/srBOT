import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

export interface Config {
  channelId: string;
  jwt: string;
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
  playlistPath: string;
  statePath: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Brak ustawienia ${name} w .env. Skopiuj .env.example do .env i uzupełnij.`);
  }
  return value.trim();
}

function parseBool(name: string, def: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  return raw.toLowerCase() === 'true' || raw === '1';
}

function parsePositiveInt(name: string, def: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) || n < min ? def : n;
}

export function loadConfig(): Config {
  const channelId = requireEnv('SE_CHANNEL_ID');
  const jwt = requireEnv('SE_JWT');

  if (!/^[0-9a-fA-F]{24}$/.test(channelId)) {
    throw new Error('SE_CHANNEL_ID wygląda na nieprawidłowy (oczekiwane 24 znaki hex). Znajdziesz go na https://streamelements.com/dashboard/account/channels');
  }
  if (!jwt.startsWith('eyJ')) {
    throw new Error('SE_JWT wygląda na nieprawidłowy (token JWT zaczyna się od "eyJ..."). Znajdziesz go na https://streamelements.com/dashboard/account/channels');
  }

  return {
    channelId,
    jwt,
    backupEnabled: parseBool('BACKUP_ENABLED', true),
    backupShuffle: parseBool('BACKUP_SHUFFLE', true),
    backupPollIntervalMs: parsePositiveInt('BACKUP_POLL_INTERVAL', 20, 15) * 1000,
    backupMinQueueSize: parsePositiveInt('BACKUP_MIN_QUEUE', 2, 1),
    autoAcceptEnabled: parseBool('AUTO_ACCEPT_ENABLED', false),
    autoAcceptIntervalMin: parsePositiveInt('AUTO_ACCEPT_INTERVAL_MIN', 0, 0),
    titleThrottleMs: parsePositiveInt('BACKUP_TITLE_THROTTLE_MS', 200, 0),
    pageSizeDefault: parsePositiveInt('BACKUP_LIST_PAGE_SIZE', 20, 1),
    historyEnabled: parseBool('HISTORY_ENABLED', true),
    historyDir: process.env.HISTORY_DIR || path.join(PROJECT_ROOT, 'history'),
    playlistPath: process.env.PLAYLIST_PATH || path.join(PROJECT_ROOT, 'playlist.txt'),
    statePath: process.env.PLAYLIST_STATE_PATH || path.join(PROJECT_ROOT, 'playlist.state.json'),
  };
}
