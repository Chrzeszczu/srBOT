import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export function defaultConfigPath(): string {
  return process.env.SRBOT_CONFIG_PATH || path.join(PROJECT_ROOT, 'config.json');
}

export type Theme = 'dark' | 'light';

export interface CfgState {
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
  port: number;
  password: string;
  theme: Theme;
  devMode: boolean;
}

export interface UpdateResult {
  ok: boolean;
  applied: string[];
  error?: string;
}

/** Pola, które da się zmienić na żywo bez restartu bota. */
export const LIVE_FIELDS = new Set<string>([
  'backupEnabled',
  'backupShuffle',
  'backupPollIntervalMs',
  'backupMinQueueSize',
  'autoAcceptEnabled',
  'autoAcceptIntervalMin',
  'titleThrottleMs',
  'pageSizeDefault',
  'historyEnabled',
  'historyDir',
  'playlistPath',
  'devMode',
]);

/**
 * Edytowalny model konfiguracji (zapisywany do config.json).
 * Na starcie scala plik z domyślnymi wartościami ze środowiska (.env).
 */
export class CfgConfig {
  private state: CfgState;

  constructor(
    private readonly filePath: string,
    defaults: Config,
  ) {
    this.state = this.merge(defaults, this.readFile());
  }

  get config(): CfgState {
    return { ...this.state };
  }

  get path(): string {
    return this.filePath;
  }

  /** Konfiguracja do pokazania w GUI (jwT zasłonięty). */
  get masked(): CfgState {
    const c = { ...this.state };
    c.jwt = c.jwt ? `${c.jwt.slice(0, 10)}...${c.jwt.slice(-6)}` : '';
    return c;
  }

  save(): void {
    writeFileSync(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
  }

  update(patch: Record<string, unknown>): UpdateResult {
    const applied: string[] = [];
    const numeric = (v: unknown): number | undefined => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.floor(n) : undefined;
    };

    const next = { ...this.state };

    if (patch.channelId !== undefined) {
      const s = String(patch.channelId).trim();
      if (!/^[0-9a-fA-F]{24}$/.test(s)) {
        return { ok: false, applied: [], error: 'channelId musi mieć 24 znaki hex.' };
      }
      next.channelId = s;
      applied.push('channelId');
    }
    if (patch.jwt !== undefined) {
      const s = String(patch.jwt).trim();
      if (s && !s.startsWith('eyJ')) {
        return { ok: false, applied: [], error: 'JWT musi zaczynać się od "eyJ...".' };
      }
      next.jwt = s;
      applied.push('jwt');
    }
    if (patch.backupEnabled !== undefined) {
      next.backupEnabled = Boolean(patch.backupEnabled);
      applied.push('backupEnabled');
    }
    if (patch.backupShuffle !== undefined) {
      next.backupShuffle = Boolean(patch.backupShuffle);
      applied.push('backupShuffle');
    }
    if (patch.backupPollIntervalMs !== undefined) {
      const n = numeric(patch.backupPollIntervalMs);
      if (n === undefined || n < 15_000) {
        return { ok: false, applied: [], error: 'backupPollIntervalMs musi być >= 15000.' };
      }
      next.backupPollIntervalMs = n;
      applied.push('backupPollIntervalMs');
    }
    if (patch.backupMinQueueSize !== undefined) {
      const n = numeric(patch.backupMinQueueSize);
      if (n === undefined || n < 1) {
        return { ok: false, applied: [], error: 'backupMinQueueSize musi być >= 1.' };
      }
      next.backupMinQueueSize = n;
      applied.push('backupMinQueueSize');
    }
    if (patch.autoAcceptEnabled !== undefined) {
      next.autoAcceptEnabled = Boolean(patch.autoAcceptEnabled);
      applied.push('autoAcceptEnabled');
    }
    if (patch.autoAcceptIntervalMin !== undefined) {
      const n = numeric(patch.autoAcceptIntervalMin);
      if (n === undefined || n < 0) {
        return { ok: false, applied: [], error: 'autoAcceptIntervalMin musi być >= 0.' };
      }
      next.autoAcceptIntervalMin = n;
      applied.push('autoAcceptIntervalMin');
    }
    if (patch.titleThrottleMs !== undefined) {
      const n = numeric(patch.titleThrottleMs);
      if (n === undefined || n < 0) {
        return { ok: false, applied: [], error: 'titleThrottleMs musi być >= 0.' };
      }
      next.titleThrottleMs = n;
      applied.push('titleThrottleMs');
    }
    if (patch.pageSizeDefault !== undefined) {
      const n = numeric(patch.pageSizeDefault);
      if (n === undefined || n < 1) {
        return { ok: false, applied: [], error: 'pageSizeDefault musi być >= 1.' };
      }
      next.pageSizeDefault = n;
      applied.push('pageSizeDefault');
    }
    if (patch.historyEnabled !== undefined) {
      next.historyEnabled = Boolean(patch.historyEnabled);
      applied.push('historyEnabled');
    }
    if (patch.historyDir !== undefined) {
      const s = String(patch.historyDir).trim();
      if (!s) return { ok: false, applied: [], error: 'historyDir nie może być pusty.' };
      next.historyDir = s;
      applied.push('historyDir');
    }
    if (patch.playlistPath !== undefined) {
      const s = String(patch.playlistPath).trim();
      if (!s) return { ok: false, applied: [], error: 'playlistPath nie może być pusty.' };
      next.playlistPath = s;
      applied.push('playlistPath');
    }
    if (patch.statePath !== undefined) {
      const s = String(patch.statePath).trim();
      if (!s) return { ok: false, applied: [], error: 'statePath nie może być pusty.' };
      next.statePath = s;
      applied.push('statePath');
    }
    if (patch.port !== undefined) {
      const n = numeric(patch.port);
      if (n === undefined || n < 1 || n > 65535) {
        return { ok: false, applied: [], error: 'port musi być w zakresie 1-65535.' };
      }
      next.port = n;
      applied.push('port');
    }
    if (patch.password !== undefined) {
      const s = String(patch.password);
      next.password = s.trim();
      applied.push('password');
    }
    if (patch.theme !== undefined) {
      const t = String(patch.theme).toLowerCase();
      if (t !== 'dark' && t !== 'light') {
        return { ok: false, applied: [], error: 'theme musi być "dark" lub "light".' };
      }
      next.theme = t;
      applied.push('theme');
    }
    if (patch.devMode !== undefined) {
      next.devMode = Boolean(patch.devMode);
      applied.push('devMode');
    }

    this.state = next;
    this.save();
    return { ok: true, applied };
  }

  private readFile(): Partial<CfgState> {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<CfgState>;
      return raw ?? {};
    } catch {
      return {};
    }
  }

  private merge(defaults: Config, file: Partial<CfgState>): CfgState {
    const port = Number.isInteger(file.port) && (file.port as number) > 0 && (file.port as number) < 65536
      ? (file.port as number)
      : Number(process.env.SRBOT_PORT) > 0 && Number(process.env.SRBOT_PORT) < 65536
        ? Number(process.env.SRBOT_PORT)
        : 8080;
    const theme = file.theme === 'light' || file.theme === 'dark' ? file.theme : 'dark';
    return {
      channelId: file.channelId ?? defaults.channelId,
      jwt: file.jwt ?? defaults.jwt,
      backupEnabled: file.backupEnabled ?? defaults.backupEnabled,
      backupShuffle: file.backupShuffle ?? defaults.backupShuffle,
      backupPollIntervalMs: file.backupPollIntervalMs ?? defaults.backupPollIntervalMs,
      backupMinQueueSize: file.backupMinQueueSize ?? defaults.backupMinQueueSize,
      autoAcceptEnabled: file.autoAcceptEnabled ?? defaults.autoAcceptEnabled,
      autoAcceptIntervalMin: file.autoAcceptIntervalMin ?? defaults.autoAcceptIntervalMin,
      titleThrottleMs: file.titleThrottleMs ?? defaults.titleThrottleMs,
      pageSizeDefault: file.pageSizeDefault ?? defaults.pageSizeDefault,
      historyEnabled: file.historyEnabled ?? defaults.historyEnabled,
      historyDir: file.historyDir ?? defaults.historyDir,
      playlistPath: file.playlistPath ?? defaults.playlistPath,
      statePath: file.statePath ?? defaults.statePath,
      port,
      password: file.password ?? '',
      theme,
      devMode: file.devMode ?? false,
    };
  }
}
