import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import type { CfgConfig } from './core/config.js';
import type { Session, OutputMessage } from './core/session.js';
import type { RuntimeSettings } from './core/controller.js';
import { LIVE_FIELDS } from './core/config.js';
import type { Song } from './se/types.js';
import { VERSION, REPO } from './version.js';

function send(res: ServerResponse, code: number, body: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(code, { 'Content-Type': type });
  res.end(body);
}

function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');
}

/** Kompaktowa reprezentacja utworu dla GUI (klient nie potrzebuje całego obiektu Song). */
function toPanelSong(s: Song): { videoId: string; title: string; user: string; duration: number; songId: string } {
  return {
    videoId: s.videoId,
    title: s.title ?? s.videoId,
    user: s.user?.username ?? '?',
    duration: s.duration,
    songId: s._id,
  };
}

/**
 * Serwer HTTP: web GUI (config + podgląd logów), SSE do strumienia zdarzeń
 * oraz API komend. Hasło opcjonalne (cfg.password) - przez ?token= lub Bearer.
 */
export class AppServer {
  private readonly server = createServer((req, res) => void this.route(req, res));
  private readonly clients = new Set<ServerResponse>();

  constructor(
    private readonly cfg: CfgConfig,
    private readonly session: Session,
  ) {
    this.session.on('output', (msg: OutputMessage) => this.broadcast(msg));
    // Zmiana stanu (kolejka/pending/player) = sygnał do natychmiastowego odświeżenia paneli.
    this.session.ctl.on('panel-changed', () => this.broadcastEvent('panel-changed'));
  }

  private updateAvailable: { version: string } | null = null;
  private updateChecking = false;

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(this.cfg.config.port, () => {
        this.session.announce(`Web GUI: http://localhost:${this.cfg.config.port}${this.cfg.config.password ? ' (wymaga hasła)' : ''}`);
        this.session.announce(`srBOT v${VERSION}`);
        resolve();
        setTimeout(() => this.checkForUpdate(), 30_000);
        setInterval(() => this.checkForUpdate(), 4 * 60 * 60 * 1000);
      });
    });
  }

  stop(): Promise<void> {
    for (const client of this.clients) client.end();
    this.clients.clear();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private authorized(req: IncomingMessage): boolean {
    const pwd = this.cfg.config.password;
    if (!pwd) return true;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const token = url.searchParams.get('token');
    const header = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    return token === pwd || header === pwd;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (!this.authorized(req)) {
      send(res, 401, 'Brak uprawnień - podaj poprawne hasło (?token=... lub Bearer).');
      return;
    }

    try {
      if (req.method === 'GET' && path === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(HTML);
        return;
      }
      if (req.method === 'GET' && path === '/favicon.ico') {
        send(res, 204, '');
        return;
      }
      if (req.method === 'GET' && path === '/events') {
        this.handleEvents(req, res);
        return;
      }
      if (req.method === 'GET' && path === '/api/status') {
        sendJson(res, 200, await this.status());
        return;
      }
      if (req.method === 'GET' && path === '/api/panel') {
        const p = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const page = Math.max(1, Math.floor(Number(p.get('backupPage')) || 1));
        const size = Math.max(1, Math.floor(Number(p.get('backupSize')) || this.session.ctl.playlist.pageSize));
        const search = (p.get('backupSearch') ?? '').trim();
        sendJson(res, 200, await this.panel(page, size, search));
        return;
      }
      if (req.method === 'POST' && path.startsWith('/api/admin/')) {
        await this.admin(res, path.slice('/api/admin/'.length), req);
        return;
      }
      if (req.method === 'GET' && path === '/api/config') {
        sendJson(res, 200, { config: this.cfg.masked, live: [...LIVE_FIELDS] });
        return;
      }
      if (req.method === 'POST' && path === '/api/config') {
        const body = await this.readJson<Record<string, unknown>>(req);
        const result = this.cfg.update(body ?? {});
        if (result.ok) {
          this.applyLive(body ?? {});
          const needsRestart = result.applied.filter((f) => !LIVE_FIELDS.has(f));
          const msg =
            needsRestart.length > 0
              ? `Konfiguracja zapisana. Zmiany wymagają restartu: ${needsRestart.join(', ')}.`
              : 'Konfiguracja zapisana i zastosowana na żywo.';
          this.session.announce(msg, 'result');
          sendJson(res, 200, { ok: true, message: msg, applied: result.applied });
        } else {
          sendJson(res, 400, { ok: false, error: result.error });
        }
        return;
      }
      if (req.method === 'POST' && path === '/api/command') {
        const body = await this.readJson<{ input?: string }>(req);
        const msg = await this.session.execute(body?.input ?? '');
        sendJson(res, 200, msg);
        return;
      }
      if (req.method === 'POST' && path === '/api/confirm') {
        const body = await this.readJson<{ id?: string; answer?: boolean }>(req);
        const msg = await this.session.confirm(body?.id ?? '', Boolean(body?.answer));
        sendJson(res, 200, msg);
        return;
      }
      send(res, 404, 'Nie znaleziono.');
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Zastosuj zmiany runtime (na żywo). Pola restartowe tylko zapisują się do config.json. */
  private applyLive(patch: Record<string, unknown>): void {
    const live: Partial<RuntimeSettings> = {};
    if (patch.backupEnabled !== undefined) live.backupEnabled = Boolean(patch.backupEnabled);
    if (patch.backupShuffle !== undefined) live.backupShuffle = Boolean(patch.backupShuffle);
    if (patch.backupPollIntervalMs !== undefined) {
      const n = Number(patch.backupPollIntervalMs);
      if (Number.isFinite(n)) live.backupPollIntervalMs = Math.floor(n);
    }
    if (patch.backupMinQueueSize !== undefined) {
      const n = Number(patch.backupMinQueueSize);
      if (Number.isFinite(n)) live.backupMinQueueSize = Math.floor(n);
    }
    if (patch.autoAcceptEnabled !== undefined) live.autoAcceptEnabled = Boolean(patch.autoAcceptEnabled);
    if (patch.autoAcceptIntervalMin !== undefined) {
      const n = Number(patch.autoAcceptIntervalMin);
      if (Number.isFinite(n)) live.autoAcceptIntervalMin = Math.floor(Math.max(0, n));
    }
    if (patch.historyEnabled !== undefined) live.historyEnabled = Boolean(patch.historyEnabled);
    if (typeof patch.historyDir === 'string' && patch.historyDir.trim()) live.historyDir = patch.historyDir.trim();
    if (patch.titleThrottleMs !== undefined) {
      const n = Number(patch.titleThrottleMs);
      if (Number.isFinite(n)) live.titleThrottleMs = Math.floor(n);
    }
    if (patch.pageSizeDefault !== undefined) {
      const n = Number(patch.pageSizeDefault);
      if (Number.isFinite(n)) live.pageSizeDefault = Math.floor(n);
    }
    if (Object.keys(live).length > 0) this.session.ctl.applyRuntime(live);

    if (typeof patch.playlistPath === 'string' && patch.playlistPath.trim()) {
      const warnings = this.session.ctl.playlist.setFile(patch.playlistPath.trim());
      for (const w of warnings) this.session.announce(`UWAGA: ${w}`, 'error');
    }
  }

  /** Dane dla paneli GUI (jedno żądanie = wszystko, poll co kilka sekund). */
  private async panel(backupPage: number, backupSize: number, search = ''): Promise<Record<string, unknown>> {
    const ctl = this.session.ctl;
    const [queue, pending, playing, player] = await Promise.all([
      ctl.api.getQueue().catch(() => [] as Song[]),
      ctl.api.getPending().catch(() => [] as Song[]),
      ctl.api.getPlaying().catch(() => null),
      ctl.api.getPlayer().catch(() => null),
    ]);
    const ps = ctl.playlist;
    const src = search ? ps.search(search) : ps.list();
    const total = src.length;
    const pages = Math.max(1, Math.ceil(total / backupSize));
    const p = Math.min(Math.max(1, Math.floor(backupPage)), pages);
    const from = (p - 1) * backupSize;
    const items = src.slice(from, from + backupSize);
    const st = ps.status();
    return {
      queue: queue.map(toPanelSong),
      pending: pending.map(toPanelSong),
      playing: playing ? toPanelSong(playing) : null,
      player: player ? { state: player.state, volume: player.volume } : null,
      pageSize: ps.pageSize,
      backup: {
        page: p,
        pages,
        total,
        from: total ? from + 1 : 0,
        to: from + items.length,
        search: search || null,
        shuffle: st.shuffle,
        cursor: st.cursor,
        cycleLength: st.cycleLength,
        dupes: st.dupes,
        items: items.map((e) => ({ line: e.line, title: e.title ?? e.raw, id: e.id })),
      },
      history: { enabled: ctl.runtime.historyEnabled, todayCount: ctl.history.countToday() },
    };
  }

  /** Akcje przycisków GUI (po videoId - odporne na przesunięcia listy). Wynik trafia też do logu. */
  private async admin(res: ServerResponse, action: string, req: IncomingMessage): Promise<void> {
    const ctl = this.session.ctl;
    const body = await this.readJson<{ videoId?: string; value?: number }>(req);
    let text = '';
    try {
      switch (action) {
        case 'accept':
          text = await ctl.acceptPendingByVideoId(body?.videoId ?? '');
          break;
        case 'decline':
          text = await ctl.declinePendingByVideoId(body?.videoId ?? '');
          break;
        case 'accept-all':
          text = await ctl.acceptAllPending();
          break;
        case 'decline-all':
          text = await ctl.declineAllPending();
          break;
        case 'remove':
          text = await ctl.removeFromQueueByVideoId(body?.videoId ?? '');
          break;
        case 'clear-queue': {
          const songs = await ctl.api.getQueue();
          for (const s of songs) { await ctl.api.removeSong(s._id); }
          text = `Wyczyszczono ${songs.length} utworów z kolejki.`;
          break;
        }
        case 'skip':
          text = await ctl.skipCurrent();
          break;
        case 'play':
          await ctl.api.setPlayerState('play');
          text = 'Odtwarzanie wznowione.';
          break;
        case 'enqueue': {
          const vid = body?.videoId ?? '';
          if (!vid) { sendJson(res, 400, { ok: false, error: 'Brak videoId.' }); return; }
          const added = await ctl.api.addSong(vid);
          text = `Dodano do kolejki: ${added.title ?? vid}.`;
          break;
        }
        case 'pause':
          await ctl.api.setPlayerState('pause');
          text = 'Odtwarzanie wstrzymane.';
          break;
        case 'volume': {
          const v = Number(body?.value);
          if (!Number.isFinite(v) || v < 0 || v > 100) {
            sendJson(res, 400, { ok: false, error: 'value musi być w zakresie 0-100.' });
            return;
          }
          await ctl.api.setVolume(Math.floor(v));
          text = `Głośność ustawiona na ${Math.floor(v)}.`;
          break;
        }
        case 'add-to-backup': {
          const vid = body?.videoId ?? '';
          if (!vid) { sendJson(res, 400, { ok: false, error: 'Brak videoId.' }); return; }
          const ps = ctl.playlist;
          let bkTitle: string | undefined;
          try {
            const info = await ctl.api.getYoutubeInfo(vid);
            if (info?.title) bkTitle = info.title;
          } catch { /* dodaj bez tytułu */ }
          const addRes = ps.add(vid, bkTitle);
          text = addRes.ok ? `Dodano do playlisty: ${(addRes.value?.title ?? vid)}.` : (addRes.error ?? 'Nie udało się dodać.');
          break;
        }
        case 'remove-from-backup': {
          const vid = body?.videoId ?? '';
          const ps = ctl.playlist;
          const entry = ps.findById(vid);
          if (!entry) { text = `Nie znaleziono ${vid} w playliście.`; break; }
          const rmRes = ps.remove(entry.line);
          text = rmRes.ok ? `Usunięto z playlisty: ${(rmRes.value?.title ?? vid)}.` : (rmRes.error ?? 'Nie udało się usunąć.');
          break;
        }
        case 'reload-backup': {
          const warnings = ctl.reloadPlaylist();
          text = warnings.length ? `Playlista przeładowana. Uwagi: ${warnings.join('; ')}` : 'Playlista przeładowana z dysku.';
          break;
        }
        case 'restart-bot': {
          this.session.restart();
          text = 'Bot restartowany.';
          break;
        }
        case 'check-update': {
          this.updateChecking = false;
          await this.checkForUpdate();
          text = this.updateAvailable
            ? `Dostępna aktualizacja: v${this.updateAvailable.version} (aktualna: v${VERSION}).`
            : `Masz już najnowszą wersję (v${VERSION}).`;
          break;
        }
        case 'apply-update': {
          text = await this.applyUpdate();
          break;
        }
        default:
          send(res, 404, 'Nie znaleziono.');
          return;
      }
      this.session.announce(text, 'result');
      sendJson(res, 200, { ok: true, text });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async status(): Promise<Record<string, unknown>> {
    const ps = this.session.ctl.playlist.status();
    const b = this.session.ctl.backup.state;
    const cfg = this.cfg.config;
    const pending = await this.session.ctl.pendingCount();
    return {
      channelId: cfg.channelId,
      connected: this.session.ctl.connected,
      version: VERSION,
      backupEnabled: b.enabled,
      backupShuffle: ps.shuffle,
      backupPollIntervalMs: this.session.ctl.runtime.backupPollIntervalMs,
      backupMinQueueSize: this.session.ctl.runtime.backupMinQueueSize,
      autoAcceptEnabled: this.session.ctl.runtime.autoAcceptEnabled,
      autoAcceptIntervalMin: this.session.ctl.runtime.autoAcceptIntervalMin,
      pendingCount: pending,
      historyEnabled: this.session.ctl.runtime.historyEnabled,
      historyDir: this.session.ctl.runtime.historyDir,
      historyTodayCount: this.session.ctl.history.countToday(),
      titleThrottleMs: this.session.ctl.runtime.titleThrottleMs,
      pageSizeDefault: ps.pageSize,
      port: cfg.port,
      theme: cfg.theme,
      passwordSet: Boolean(cfg.password),
      updateAvailable: this.updateAvailable,
      playlist: {
        total: ps.total,
        unique: ps.unique,
        dupes: ps.dupes,
        cursor: ps.cursor,
        cycleLength: ps.cycleLength,
        shuffle: ps.shuffle,
        pageSize: ps.pageSize,
      },
      backup: {
        lastAdded: b.lastAdded,
        lastAddedAt: b.lastAddedAt ? b.lastAddedAt.toISOString() : null,
      },
    };
  }

  private handleEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    this.clients.add(res);
    req.on('close', () => this.clients.delete(res));
  }

  private broadcast(msg: OutputMessage): void {
    const payload = `event: output\ndata: ${JSON.stringify(msg)}\n\n`;
    for (const client of this.clients) client.write(payload);
  }

  private broadcastEvent(name: string): void {
    const payload = `event: ${name}\ndata: {}\n\n`;
    for (const client of this.clients) client.write(payload);
  }

  private broadcastData(name: string, data: unknown): void {
    const payload = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) client.write(payload);
  }

  async checkForUpdate(): Promise<void> {
    if (this.updateChecking) return;
    this.updateChecking = true;
    try {
      const url = `https://raw.githubusercontent.com/${REPO}/master/src/version.ts`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return;
      const text = await res.text();
      const m = text.match(/VERSION\s*=\s*'([^']+)'/);
      if (!m) return;
      const remote = m[1];
      if (remote !== VERSION) {
        this.updateAvailable = { version: remote };
        this.broadcastData('update-available', { version: remote });
        this.session.announce(`Dostępna aktualizacja: v${remote} (aktualna: v${VERSION}). Wpisz "update" lub kliknij "aktualizuj" w GUI.`, 'result');
      } else {
        this.updateAvailable = null;
      }
    } catch {
      // ignore network errors silently
    } finally {
      this.updateChecking = false;
    }
  }

  async applyUpdate(): Promise<string> {
    this.session.announce('Aktualizacja: pobieram...', 'result');
    const tmpDir = String.raw`%TEMP%\srbot-live-update`;
    const zipFile = String.raw`%TEMP%\srbot-live-update.zip`;
    const userBak = String.raw`%TEMP%\srbot-live-user`;
    try {
      // 1. Download zip
      const zipUrl = `https://github.com/${REPO}/archive/refs/heads/master.zip`;
      const dlRes = await fetch(zipUrl, { signal: AbortSignal.timeout(60_000) });
      if (!dlRes.ok) throw new Error(`HTTP ${dlRes.status}`);
      const buf = Buffer.from(await dlRes.arrayBuffer());
      const { writeFileSync, mkdirSync, rmSync, cpSync, readFileSync, chmodSync } = await import('node:fs');
      const { join } = await import('node:path');
      writeFileSync(zipFile, buf);

      // 2. Extract via PowerShell
      await new Promise<void>((resolve, reject) => {
        const ps = spawn('powershell', ['-NoProfile', '-Command',
          `Expand-Archive -Path '${zipFile}' -DestinationPath '${tmpDir}' -Force`], { stdio: 'ignore' });
        ps.on('close', (code) => code === 0 ? resolve() : reject(new Error('Extract failed')));
      });

      // Find extracted folder
      const { readdirSync } = await import('node:fs');
      const entries = readdirSync(tmpDir);
      const srcFolder = entries.find((e: string) => e.startsWith('srBOT-'));
      if (!srcFolder) throw new Error('Folder src not found in zip');
      const extracted = join(tmpDir, srcFolder);

      // 3. Backup user files
      mkdirSync(userBak, { recursive: true });
      const userFiles = ['.env', 'config.json', 'playlist.txt', 'playlist.state.json'];
      for (const f of userFiles) {
        try { cpSync(join(process.cwd(), f), join(userBak, f)); } catch {}
      }
      try { cpSync(join(process.cwd(), 'history'), join(userBak, 'history'), { recursive: true }); } catch {}

      // 4. Overwrite source files
      const root = process.cwd();
      rmSync(join(root, 'src'), { recursive: true, force: true });
      cpSync(join(extracted, 'src'), join(root, 'src'), { recursive: true });
      const overwriteFiles = ['package.json', 'package-lock.json', 'tsconfig.json', '.env.example', '.gitignore', 'README.md', 'srBOT-GUI.cmd', 'install.cmd', 'update.cmd'];
      for (const f of overwriteFiles) {
        try { cpSync(join(extracted, f), join(root, f)); } catch {}
      }

      // 5. Restore user files
      for (const f of userFiles) {
        try { cpSync(join(userBak, f), join(root, f)); } catch {}
      }
      try { cpSync(join(userBak, 'history'), join(root, 'history'), { recursive: true }); } catch {}

      // 6. npm install
      this.session.announce('Aktualizacja: npm install...', 'result');
      await new Promise<void>((resolve, reject) => {
        const npm = spawn('npm', ['install'], { cwd: root, stdio: 'ignore', shell: true });
        npm.on('close', (code) => code === 0 ? resolve() : reject(new Error('npm install failed')));
      });

      // 7. Cleanup
      try { rmSync(zipFile, { force: true }); } catch {}
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      try { rmSync(userBak, { recursive: true, force: true }); } catch {}

      // 8. Restart
      this.session.announce('Aktualizacja zakończona. Restartuję...', 'result');
      setTimeout(() => this.session.restart(), 1000);
      return 'Aktualizacja zakończona. Bot restartuje się...';
    } catch (err) {
      return `Błąd aktualizacji: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private readJson<T>(req: IncomingMessage): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1_000_000) reject(new Error('Payload za duży.'));
      });
      req.on('end', () => {
        if (!data) return resolve(undefined);
        try {
          resolve(JSON.parse(data) as T);
        } catch {
          reject(new Error('Niepoprawny JSON.'));
        }
      });
      req.on('error', reject);
    });
  }
}

// ---------------------------------------------------------------------------
// Web GUI (self-contained: brak zależności zewnętrznych, działa offline).
// ---------------------------------------------------------------------------

const HTML = `<!DOCTYPE html>
<html lang="pl" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>srBOT</title>
<style>
:root { --bg:#0f1115; --panel:#171a21; --border:#2a2f3a; --text:#e6e9ef; --muted:#8b93a3;
  --accent:#4f8cff; --ok:#3fb950; --err:#f85149; --log:#9ecbff; --confirm:#d29922; }
[data-theme="light"] { --bg:#f6f7f9; --panel:#ffffff; --border:#d9dee6; --text:#1a202c; --muted:#5b6472; --accent:#2f6fed; }
* { box-sizing:border-box; }
html,body { height:100%; }
body { margin:0; font:14px/1.5 system-ui,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text);
  display:flex; flex-direction:column; }
header { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px 14px; background:var(--panel);
  border-bottom:1px solid var(--border); }
.chip { background:var(--bg); border:1px solid var(--border); border-radius:999px; padding:2px 10px; font-size:12px; }
.chip-sep { color:var(--border); font-size:16px; user-select:none; line-height:1; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:5px; }
.dot.ok { background:var(--ok); } .dot.bad { background:var(--err); }
.lang-toggle { cursor:pointer; font-size:12px; padding:2px 6px; border-radius:4px; color:var(--muted); }
.lang-toggle.active { font-weight:700; color:var(--text); background:var(--bg); border:1px solid var(--accent); }
.hdr-right { margin-left:auto; display:flex; align-items:center; gap:6px; }
.hdr-sep { color:var(--border); font-size:18px; user-select:none; line-height:1; }
.wrap { flex:1; display:flex; flex-direction:column; gap:10px; padding:10px; min-height:0; max-width:1600px; margin:0 auto; width:100%; }
.card { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:10px; }
.card h3 { margin:0 0 8px; font-size:13px; color:var(--muted); font-weight:600; text-transform:uppercase; letter-spacing:.5px; }
button { background:var(--bg); color:var(--text); border:1px solid var(--border); border-radius:6px; padding:4px 10px;
  cursor:pointer; font-size:12.5px; }
button:hover { border-color:var(--accent); color:var(--accent); }
button.ok { border-color:var(--ok); color:var(--ok); }
button.bad { border-color:var(--err); color:var(--err); }
.panels { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:10px; flex:1; min-height:0; }
@media (max-width:1100px){ .panels { grid-template-columns:1fr; } }
@media (min-width:1600px){ .list { max-height:55vh; } }
.panel { display:flex; flex-direction:column; min-height:320px; min-width:0; }
.list { flex:1; overflow-y:auto; min-height:120px; max-height:50vh; min-width:0; border:1px solid var(--border); border-radius:6px;
  padding:4px; background:var(--bg); }
.row { display:flex; align-items:center; gap:6px; padding:3px 4px; border-bottom:1px solid var(--border); font-size:12.5px; }
.row:last-child { border-bottom:none; }
.row img { width:56px; height:36px; object-fit:cover; border-radius:4px; background:var(--border); flex-shrink:0; transition:opacity .2s; }
.row .rt { flex:1; min-width:0; }
.row .rt .t { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.row .rt .m { color:var(--muted); font-size:11px; }
.row .rb { display:flex; gap:3px; flex-shrink:0; }
.row .rb button { padding:1px 8px; font-size:11px; }
.row .rb button.pv { border-color:var(--accent); color:var(--accent); }
.thumb-row { position:relative; width:56px; height:36px; flex-shrink:0; border-radius:4px; overflow:hidden; background:var(--border); transition:width .25s ease,height .25s ease; }
.row.expanded .thumb-row { width:240px; height:135px; border-radius:6px; }
.row.expanded img { opacity:0; pointer-events:none; }
.ytplayer-row { position:absolute; top:0; left:0; width:100%; height:100%; display:none; background:#000; border-radius:4px; }
.row.expanded .ytplayer-row { display:block; border-radius:6px; }
.empty { color:var(--muted); padding:8px; font-size:12px; }
.p-actions { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
.p-input { display:flex; gap:6px; margin-top:8px; }
.p-input label { display:flex; align-items:center; gap:4px; white-space:nowrap; font-size:11px; color:var(--muted); }
.p-input input { flex:1; min-width:0; background:var(--bg); color:var(--text); border:1px solid var(--border);
  border-radius:6px; padding:5px 8px; }
.p-input button { flex-shrink:0; }
.bnav { display:flex; gap:6px; align-items:center; margin-bottom:6px; }
.bnav span { flex:1; text-align:center; font-size:12px; color:var(--muted); white-space:nowrap; }
.general { display:flex; flex-direction:column; position:relative; z-index:1; }
#logHead { display:flex; align-items:center; gap:8px; }
#logHead h3 { margin:0; }
#logWrap { position:relative; }
#log { overflow-y:auto; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,Consolas,monospace;
  font-size:12.5px; border:1px solid var(--border); border-radius:6px; background:var(--bg); padding:6px 8px;
  min-height:3.5em; max-height:4.6em; }
#log.expanded { max-height:60vh; }
#logEmpty { color:var(--muted); }
.l-kind { color:var(--muted); } .l-log { color:var(--log); } .l-result { color:var(--text); }
.l-error { color:var(--err); } .l-confirm { color:var(--confirm); font-weight:600; }
.now .now-main { display:flex; gap:10px; align-items:flex-start; }
.now .thumb { position:relative; width:240px; height:135px; flex-shrink:0; border-radius:6px; overflow:hidden; background:var(--border); }
.now .thumb img { width:100%; height:100%; object-fit:cover; }
#ytplayer { position:absolute; top:0; left:0; width:100%; height:100%; border:none; border-radius:6px; background:#000; }
.now-info { flex:1; min-width:0; }
.now-info .nt { font-size:15px; font-weight:600; word-break:break-word; }
.now-info .nm { color:var(--muted); font-size:12.5px; margin-top:2px; }
.nowbtns { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:8px; }
.vol { display:flex; gap:6px; align-items:center; font-size:11px; color:var(--muted); white-space:nowrap; }
.vol input[type=range] { width:120px; }
.toggle-row { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:3px 0; font-size:12.5px; }
.num-row { display:flex; flex-direction:column; gap:4px; margin-bottom:6px; }
.num-row label { font-size:12px; color:var(--muted); }
.num-row input { width:100%; }
details summary { cursor:pointer; font-size:12.5px; color:var(--muted); font-weight:600; text-transform:uppercase; letter-spacing:.5px; }
.restart { color:var(--confirm); font-size:11px; }
input[type=text],input[type=password],input[type=number],select { width:100%; background:var(--bg); color:var(--text);
  border:1px solid var(--border); border-radius:6px; padding:4px 8px; }
#settingsBox { position:absolute; top:44px; right:10px; width:320px; max-width:92vw; max-height:70vh; overflow-y:auto;
  z-index:40; box-shadow:0 6px 24px rgba(0,0,0,.45); }
#confirmBar { position:fixed; bottom:14px; left:50%; transform:translateX(-50%); display:none; align-items:center; gap:12px;
  background:var(--panel); border:1px solid var(--confirm); border-radius:8px; padding:10px 14px; z-index:50;
  max-width:90vw; box-shadow:0 4px 20px rgba(0,0,0,.4); }
#confirmBar.show { display:flex; }
#confirmBar .ct { color:var(--confirm); font-weight:600; }
.update-banner { background:var(--confirm); color:#000; padding:6px 14px; font-size:13px;
  display:none; align-items:center; gap:8px; flex-wrap:wrap; }
.update-banner button { background:#000; color:var(--confirm); border-color:var(--confirm); font-weight:600; }
.update-banner button:hover { color:#fff; }
.update-banner.show { display:flex; }
::-webkit-scrollbar { width:10px; } ::-webkit-scrollbar-thumb { background:var(--border); border-radius:5px; }
</style>
</head>
<body>
<header>
  <strong>srBOT</strong>
  <span class="chip"><span id="ch-realtime" class="dot bad"></span><span id="ch-rt-text">realtime</span></span>
  <span class="chip">channel: <b id="ch-channel">-</b></span>
  <span class="chip-sep">|</span>
  <span class="chip">backup: <b id="ch-backup">-</b></span>
  <span class="chip">shuffle: <b id="ch-shuffle">-</b></span>
  <span class="chip">auto: <b id="ch-auto">-</b></span>
  <span class="chip-sep">|</span>
  <span class="chip">playlist: <b id="ch-playlist">-</b></span>
  <span class="chip">dupes: <b id="ch-dupes">-</b></span>
  <span class="chip">pending: <b id="ch-pending">-</b></span>
  <span class="chip">history: <b id="ch-history">-</b></span>
  <div class="hdr-right">
    <button onclick="refreshAll()" data-t="refresh">odśwież</button>
    <button onclick="if(confirm(t('confirmRestart'))) admin('restart-bot')" data-t="restartBtn" title="restart bota">&#8634;</button>
    <span class="hdr-sep">|</span>
    <span class="lang-toggle" id="lang-pl" onclick="setLang('pl')">PL</span>
    <span class="lang-toggle" id="lang-en" onclick="setLang('en')">EN</span>
    <span class="hdr-sep">|</span>
    <button onclick="toggleSettings()" data-t="settings">Ustawienia</button>
  </div>
  <div class="card" id="settingsBox" style="display:none">
    <details id="settingsDet" open>
      <summary data-t="config">Konfiguracja</summary>
      <div id="settingsBody"><div class="empty" data-t="loading">ładowanie…</div></div>
    </details>
  </div>
</header>
<div id="updateBanner" class="update-banner">
  <span id="updateText">Nowa wersja dostępna!</span>
  <button onclick="applyUpdate()" data-t="updateNow">aktualizuj</button>
  <button onclick="dismissUpdate()" data-t="dismiss">pomiń</button>
</div>

<div class="wrap">
  <section class="card now" id="nowCard">
    <h3 data-t="nowPlaying">Teraz gra</h3>
    <div class="now-main">
      <div class="thumb">
        <img id="nowThumb" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" alt="">
        <div id="ytplayer" style="display:none"></div>
      </div>
      <div class="now-info">
        <div class="nt" id="nowTitle">-</div>
        <div class="nm" id="nowMeta">-</div>
        <div class="nowbtns">
          <button onclick="togglePreview()" data-t="preview">preview</button>
          <span class="vol" id="previewVolWrap" style="display:none"><input type="range" id="previewVol" min="0" max="100" step="5" value="25"><span id="previewVolLabel">25%</span></span>
          <button class="ok" onclick="admin('skip')" data-t="skip">skip</button>
          <button onclick="admin('play')" data-t="play">play</button>
          <button onclick="admin('pause')" data-t="pause">pause</button>
          <span class="vol"><input type="range" id="vol" min="0" max="100" step="1" value="100"><span id="volLabel">100%</span></span>
        </div>
        <div class="p-input" id="nowCmdWrap" style="margin-top:8px;display:none">
          <label data-t="nowCmdLabel" id="nowCmdLbl">teraz gra:</label>
          <input id="nowCmd" data-t-ph="ph_now" placeholder="np. skip, volume 70, next" autocomplete="off">
          <button onclick="sendCmd('now')" data-t="send">wyślij</button>
        </div>
      </div>
    </div>
  </section>

  <section class="panels">
    <div class="card panel">
      <h3 data-t="queue">Kolejka</h3>
      <div class="p-input" style="margin-bottom:4px">
        <label data-t="searchLabel">szukaj:</label>
        <input id="queueSearch" data-t-ph="searchPh" placeholder="w playliście…" autocomplete="off" oninput="filterQueue()">
      </div>
      <div class="list" id="queueList"><div class="empty" data-t="loading">ładowanie…</div></div>
      <div class="p-actions">
        <button class="bad" onclick="if(confirm(t('confirmClearQueue'))) admin('clear-queue')" data-t="clearQueue">wyczyść kolejkę</button>
      </div>
      <div class="p-input" id="queueCmdWrap">
        <label data-t="addLabel" id="queueCmdLbl">dodaj:</label>
        <input id="queueCmd" data-t-ph="addPh" placeholder="np. https://youtube.com/watch?v=..." autocomplete="off">
        <button onclick="sendCmd('queue')" data-t="add">dodaj</button>
      </div>
    </div>
    <div class="card panel">
      <h3 data-t="pending">Pending</h3>
      <div class="p-input" style="margin-bottom:4px">
        <label data-t="searchLabel">szukaj:</label>
        <input id="pendingSearch" data-t-ph="searchPh" placeholder="w playliście…" autocomplete="off" oninput="filterPending()">
      </div>
      <div class="list" id="pendingList"><div class="empty" data-t="loading">ładowanie…</div></div>
      <div class="p-actions">
        <button class="ok" onclick="confirmAll('accept')" data-t="acceptAll">accept all</button>
        <button class="bad" onclick="confirmAll('decline')" data-t="declineAll">decline all</button>
      </div>
      <div class="p-input" id="pendingCmdWrap">
        <label data-t="addLabel" id="pendingCmdLbl">dodaj:</label>
        <input id="pendingCmd" data-t-ph="addPh" placeholder="np. https://youtube.com/watch?v=..." autocomplete="off">
        <button onclick="sendCmd('pending')" data-t="add">dodaj</button>
      </div>
    </div>
    <div class="card panel">
      <h3 data-t="backup">Backup</h3>
      <div class="bnav">
        <button onclick="backupPageNav(-1)">&#8592;</button>
        <span id="backupNav">-</span>
        <button onclick="backupPageNav(1)">&#8594;</button>
        <button onclick="admin('reload-backup')" title="przeładuj playlistę z dysku">&#8635;</button>
      </div>
      <div class="p-input">
        <label data-t="searchLabel">szukaj:</label>
        <input id="backupSearch" type="text" data-t-ph="searchPh" placeholder="w playliście…" autocomplete="off">
      </div>
      <div class="list" id="backupList" style="margin-top:8px"><div class="empty" data-t="loading">ładowanie…</div></div>
      <div class="p-input" id="backupCmdWrap">
        <label data-t="addLabel" id="backupCmdLbl">dodaj:</label>
        <input id="backupCmd" data-t-ph="addPh" placeholder="np. https://youtube.com/watch?v=..." autocomplete="off">
        <button onclick="sendCmd('backup')" data-t="add">dodaj</button>
      </div>
    </div>
  </section>

  <section class="card general">
    <div id="logHead">
      <h3 data-t="logHeader">Log</h3>
      <button onclick="toggleLog()" id="logToggle" data-t="expand">rozwiń</button>
      <button onclick="clearLog()" data-t="clear">wyczyść</button>
      <button onclick="downloadLog()" data-t="downloadLog">pobierz</button>
    </div>
    <div id="logWrap">
      <div id="log"><span class="l-log" data-t="logWaiting">srBOT - czekam na zdarzenia…</span></div>
    </div>
  </section>
</div>

<div id="confirmBar">
  <span class="ct" id="confirmText">-</span>
  <button class="ok" onclick="confirmAnswer(true)" data-t="yes">Tak</button>
  <button class="bad" onclick="confirmAnswer(false)" data-t="no">Nie</button>
</div>

<script>
'use strict';
var lang = localStorage.getItem('srbot-lang') || 'pl';
var I18N = {
  pl: {
    refresh:'odśwież', settings:'Ustawienia', config:'Konfiguracja', loading:'ładowanie…',
    nowPlaying:'Teraz gra', nowCmdLabel:'teraz gra:', preview:'podgląd', skip:'pomiń', play:'odtwórz', pause:'wstrzymaj',
    queue:'Kolejka', queueCmdLabel:'kolejka:', queueEmpty:'kolejka pusta',
    pending:'Oczekujące', pendingCmdLabel:'oczekujące:', acceptAll:'zaakceptuj wszystkie', declineAll:'odrzuć wszystkie', noPending:'brak utworów do moderacji',
    backup:'Backup', searchLabel:'szukaj:', searchPh:'w playliście…', backupCmdLabel:'backup:',
    emptyPlaylist:'pusta playlista', noResults:'brak wyników', noBackup:'brak utworów w backupie', page:'str. ',
    send:'wyślij', remove:'usuń', add:'dodaj', accept:'zaakceptuj', decline:'odrzuć',
    clearQueue:'wyczyść kolejkę', confirmClearQueue:'Usunąć wszystkie utwory z kolejki?',
    expand:'rozwiń', collapse:'zwiń', clear:'wyczyść', downloadLog:'pobierz', logHeader:'Dziennik', restartBtn:'restart', confirmRestart:'Restartować bota?',
    logWaiting:'srBOT - czekam na zdarzenia…', logCleared:'log wyczyszczony', errorPrefix:'BŁĄD: ',
    addedBy:'dodał(a): ', nothingPlaying:'nic nie gra',
    confirmAcceptAll:'Zaakceptować wszystkie utwory oczekujące?', confirmDeclineAll:'Odrzucić wszystkie utwory oczekujące?',
    yes:'Tak', no:'Nie', disconnected:'rozłączony',
    save:'Zapisz', saveError:'błąd zapisu', loadError:'błąd ładowania: ', passwordPh:'puste = nie zmieniaj', restartTag:'(restart)',
    lbl_autoAcceptEnabled:'auto-akceptacja pending', lbl_autoAcceptIntervalMin:'co ile minut akceptować (0 = natychmiast)',
    lbl_backupEnabled:'backup włączony', lbl_backupShuffle:'backup shuffle',
    lbl_backupPollIntervalMs:'backup interwał sprawdzania (ms)', lbl_backupMinQueueSize:'backup min. utworów w kolejce',
    lbl_titleThrottleMs:'przerwa między tytułami (ms)', lbl_pageSizeDefault:'rozmiar strony listy',
    lbl_historyEnabled:'zapisuj dziennik history', lbl_historyDir:'folder dziennika',
    lbl_playlistPath:'plik playlisty', lbl_statePath:'plik stanu (zakładka)',
    lbl_channelId:'Channel ID', lbl_jwt:'JWT', lbl_port:'port web UI', lbl_password:'hasło (puste = bez hasła)',
    lbl_theme:'motyw', lbl_webUrl:'URL web UI',
    ph_now:'np. skip, volume 70, next', ph_queue:'np. next, export, remove',
    ph_pending:'np. count, accept', ph_backup:'np. list, next, status, on/off',
    addLabel:'dodaj:', addPh:'np. https://youtube.com/watch?v=...', cmdLabel:'komenda:',
    lbl_devMode:'opcje deweloperskie (zaawansowane)',
    updateAvailable:'Nowa wersja dostępna: ', updateNow:'aktualizuj', dismiss:'pomiń',
    updating:'aktualizacja w toku…', updateDone:'aktualizacja zakończona', version:'wersja'
  },
  en: {
    refresh:'refresh', settings:'Settings', config:'Configuration', loading:'loading…',
    nowPlaying:'Now Playing', nowCmdLabel:'now playing:', preview:'preview', skip:'skip', play:'play', pause:'pause',
    queue:'Queue', queueCmdLabel:'queue:', queueEmpty:'queue empty',
    pending:'Pending', pendingCmdLabel:'pending:', acceptAll:'accept all', declineAll:'decline all', noPending:'no songs to moderate',
    backup:'Backup', searchLabel:'search:', searchPh:'in playlist…', backupCmdLabel:'backup:',
    emptyPlaylist:'empty playlist', noResults:'no results', noBackup:'no songs in backup', page:'p. ',
    send:'send', remove:'remove', add:'add', accept:'accept', decline:'decline',
    clearQueue:'clear queue', confirmClearQueue:'Remove all songs from queue?',
    expand:'expand', collapse:'collapse', clear:'clear', downloadLog:'download', logHeader:'Log', restartBtn:'restart', confirmRestart:'Restart the bot?',
    logWaiting:'srBOT - waiting for events…', logCleared:'log cleared', errorPrefix:'ERROR: ',
    addedBy:'added by: ', nothingPlaying:'nothing playing',
    confirmAcceptAll:'Accept all pending songs?', confirmDeclineAll:'Decline all pending songs?',
    yes:'Yes', no:'No', disconnected:'disconnected',
    save:'Save', saveError:'save error', loadError:'load error: ', passwordPh:'empty = no change', restartTag:'(restart)',
    lbl_autoAcceptEnabled:'auto-accept pending', lbl_autoAcceptIntervalMin:'accept interval min (0 = instant)',
    lbl_backupEnabled:'backup enabled', lbl_backupShuffle:'backup shuffle',
    lbl_backupPollIntervalMs:'backup poll interval (ms)', lbl_backupMinQueueSize:'backup min songs in queue',
    lbl_titleThrottleMs:'title throttle (ms)', lbl_pageSizeDefault:'page size',
    lbl_historyEnabled:'save history journal', lbl_historyDir:'history folder',
    lbl_playlistPath:'playlist file', lbl_statePath:'state file (tab)',
    lbl_channelId:'Channel ID', lbl_jwt:'JWT', lbl_port:'web UI port', lbl_password:'password (empty = no password)',
    lbl_theme:'theme', lbl_webUrl:'web UI URL',
    ph_now:'e.g. skip, volume 70, next', ph_queue:'e.g. next, export, remove',
    ph_pending:'e.g. count, accept', ph_backup:'e.g. list, next, status, on/off',
    addLabel:'add:', addPh:'e.g. https://youtube.com/watch?v=...', cmdLabel:'command:',
    lbl_devMode:'developer options (advanced)',
    updateAvailable:'New version available: ', updateNow:'update', dismiss:'dismiss',
    updating:'updating…', updateDone:'update complete', version:'version'
  }
};
function t(k) { return (I18N[lang] && I18N[lang][k]) || (I18N.pl && I18N.pl[k]) || k; }
function setLang(l) { lang = l; localStorage.setItem('srbot-lang', l); applyLang(); refreshStatus(); getPanel(); }
function applyLang() {
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-t]').forEach(function(el) { el.textContent = t(el.getAttribute('data-t')); });
  document.querySelectorAll('[data-t-ph]').forEach(function(el) { el.placeholder = t(el.getAttribute('data-t-ph')); });
  var lp = document.getElementById('lang-pl'); var le = document.getElementById('lang-en');
  if (lp) lp.className = 'lang-toggle' + (lang === 'pl' ? ' active' : '');
  if (le) le.className = 'lang-toggle' + (lang === 'en' ? ' active' : '');
  applyDevMode();
}
function applyDevMode() {
  var ids = ['queue','pending','backup'];
  ids.forEach(function(ctx){
    var lbl = document.getElementById(ctx + 'CmdLbl');
    var inp = document.getElementById(ctx + 'Cmd');
    var btn = inp ? inp.parentElement.querySelector('button') : null;
    if (lbl) { lbl.textContent = devMode ? t('cmdLabel') : t('addLabel'); lbl.setAttribute('data-t', devMode ? 'cmdLabel' : 'addLabel'); }
    if (inp) { inp.placeholder = devMode ? t('ph_' + ctx) : t('addPh'); inp.setAttribute('data-t-ph', devMode ? 'ph_' + ctx : 'addPh'); }
    if (btn) { btn.textContent = devMode ? t('send') : t('add'); btn.setAttribute('data-t', devMode ? 'send' : 'add'); }
  });
  var nowWrap = document.getElementById('nowCmdWrap');
  if (nowWrap) nowWrap.style.display = devMode ? '' : 'none';
}
var logEl = document.getElementById('log');
var pendingId = null;
var previewOn = false;
var previewVideo = null;
var nowVideoId = null;
var backupPage = 1;
var backupSize = 0;
var volDragging = false;
var lastQueue = [];
var lastPending = [];
var devMode = false;

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function stamp(msg) { var d = new Date(msg.at || new Date()); var p = function(n){return String(n).padStart(2,'0');};
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); }
function append(msg) {
  if (!msg || !msg.text) return;
  var span = document.createElement('div');
  span.className = 'l-' + msg.kind;
  span.textContent = '[' + stamp(msg) + '] ' + (msg.kind === 'error' ? t('errorPrefix') : '') + msg.text;
  logEl.appendChild(span);
  while (logEl.children.length > 500) logEl.removeChild(logEl.firstChild);
  logEl.scrollTop = logEl.scrollHeight;
  if (msg.kind === 'confirm') showConfirm(msg);
}
function logError(text) { append({ kind: 'error', text: text, at: new Date() }); }
function showConfirm(msg) {
  pendingId = msg.confirmId || null;
  document.getElementById('confirmText').textContent = msg.text;
  document.getElementById('confirmBar').classList.add('show');
}
function confirmAnswer(answer) {
  if (!pendingId) return;
  var id = pendingId;
  pendingId = null;
  document.getElementById('confirmBar').classList.remove('show');
  fetch('/api/confirm', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ id: id, answer: answer }) })
    .then(function(r){ return r.json(); }).then(append).catch(function(e){ logError('potwierdzenie: ' + e.message); });
}
function confirmAll(act) {
  var msg = (act === 'accept' ? t('confirmAcceptAll') : t('confirmDeclineAll'));
  pendingId = act;
  document.getElementById('confirmText').textContent = msg;
  document.getElementById('confirmBar').classList.add('show');
}

function detectVideoId(v) {
  v = v.trim();
  if (/^[0-9A-Za-z_-]{11}$/.test(v)) return v;
  var m = v.match(/(?:youtube\\.com\\/(?:watch\\?.*?v=|shorts\\/|embed\\/|live\\/)|youtu\\.be\\/)([0-9A-Za-z_-]{11})/);
  return m ? m[1] : null;
}
function cmd(input) {
  fetch('/api/command', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ input: input }) })
    .then(function(r){ return r.json(); }).then(append)
    .catch(function(e){ logError('komenda: ' + e.message); });
}
function sendCmd(ctx) {
  var input = document.getElementById(ctx + 'Cmd');
  var v = input.value.trim();
  if (!v) return;
  var vid = detectVideoId(v);
  if (vid) {
    var act = (ctx === 'backup') ? 'add-to-backup' : 'enqueue';
    admin(act, vid);
    input.value = '';
    input.focus();
    return;
  }
  if (!devMode) { input.value = ''; input.focus(); return; }
  var prefix = ctx === 'queue' ? 'queue' : ctx === 'pending' ? 'pending' : ctx === 'backup' ? 'backup' : '';
  var parts = v.split(/\\s+/);
  var first = parts[0].toLowerCase();
  var firstWord = prefix ? prefix.split(/\\s+/)[0] : '';
  if (prefix && first !== firstWord && first !== prefix) v = prefix + ' ' + v;
  cmd(v);
  input.value = '';
  input.focus();
}
function bindCmd(ctx) {
  var input = document.getElementById(ctx + 'Cmd');
  input.addEventListener('keydown', function(e){ if (e.key === 'Enter') sendCmd(ctx); });
}
['now','queue','pending','backup'].forEach(bindCmd);

function toggleLog() {
  var expanded = logEl.classList.toggle('expanded');
  document.getElementById('logToggle').textContent = expanded ? t('collapse') : t('expand');
}
function clearLog() { logEl.innerHTML = '<span class="l-log">' + t('logCleared') + '</span>'; }
function downloadLog() {
  var text = logEl.innerText;
  var blob = new Blob([text], {type:'text/plain'});
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'srbot-log.txt';
  a.click();
  URL.revokeObjectURL(a.href);
}

function dur(s) {
  if (!s || !isFinite(s)) return '';
  var t = Math.floor(s), h = Math.floor(t/3600), m = Math.floor((t%3600)/60), sec = t%60;
  return h ? h+':'+String(m).padStart(2,'0')+':'+String(sec).padStart(2,'0') : m+':'+String(sec).padStart(2,'0');
}
function thumb(videoId) { return 'https://i.ytimg.com/vi/' + encodeURIComponent(videoId) + '/hqdefault.jpg'; }
function thumbHtml(videoId) {
  return '<img loading="lazy" src="' + thumb(videoId) + '" onerror="this.style.visibility=\\'hidden\\'" alt="">';
}
function rowBtns(videoId, actions) {
  var html = '';
  actions.forEach(function(a){
    html += '<button class="' + (a.cls || '') + '" onclick="admin(\\'' + a.act + '\\',\\'' + videoId + '\\')">' + a.label + '</button>';
  });
  return html;
}
function songRow(s, actions, previewable) {
  var pvBtn = previewable ? '<button class="pv" onclick="previewListSong(\\'' + esc(s.videoId) + '\\')">' + t('preview') + '</button>' : '';
  return '<div class="row" data-vid="' + esc(s.videoId) + '"><div class="thumb-row">' + thumbHtml(s.videoId) +
    (previewable ? '<div class="ytplayer-row" id="ytr-' + esc(s.videoId) + '"></div>' : '') +
    '</div><div class="rt"><span class="t">' + esc(s.title) + '</span>' +
    '<span class="m">' + esc(s.user) + ' &middot; ' + dur(s.duration) + '</span></div>' +
    '<div class="rb">' + pvBtn + rowBtns(s.videoId, actions) + '</div></div>';
}
function renderList(el, items, actions, emptyText, previewable) {
  if (!items.length) { el.innerHTML = '<div class="empty">' + emptyText + '</div>'; return; }
  el.innerHTML = items.map(function(s){ return songRow(s, actions, previewable); }).join('');
}

var activeListPreview = null;
var listPreviewPlayer = null;
function previewListSong(videoId) {
  if (activeListPreview === videoId) {
    closeListPreview();
    return;
  }
  closeListPreview();
  if (previewOn) togglePreview();
  if (!ytApiLoaded) { loadYtApi(); setTimeout(function(){ previewListSong(videoId); }, 800); return; }
  activeListPreview = videoId;
  var row = document.querySelector('.row[data-vid="' + videoId + '"]');
  var playerEl = document.getElementById('ytr-' + videoId);
  if (!row || !playerEl) return;
  row.classList.add('expanded');
  if (listPreviewPlayer) {
    listPreviewPlayer.loadVideoById(videoId);
    listPreviewPlayer.setVolume(previewVolume);
  } else {
    listPreviewPlayer = new YT.Player('ytr-' + videoId, {
      videoId: videoId,
      playerVars: { autoplay: 1, rel: 0 },
      events: { onReady: function(e) { e.target.setVolume(previewVolume); } }
    });
  }
}
function closeListPreview() {
  if (!activeListPreview) return;
  var row = document.querySelector('.row[data-vid="' + activeListPreview + '"]');
  if (row) row.classList.remove('expanded');
  if (listPreviewPlayer) { listPreviewPlayer.stopVideo(); listPreviewPlayer.destroy(); listPreviewPlayer = null; }
  activeListPreview = null;
}

function applyUpdate() {
  document.getElementById('updateBanner').classList.remove('show');
  append({kind:'result', text:'Aktualizacja: pobieram...', at:new Date()});
  admin('apply-update');
}
function dismissUpdate() {
  document.getElementById('updateBanner').classList.remove('show');
}

function admin(act, videoId, value) {
  var data = {};
  if (videoId) data.videoId = videoId;
  if (value !== undefined) data.value = value;
  fetch('/api/admin/' + act, { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify(data) })
    .then(function(r){ return r.json(); })
    .then(function(res){
      if (res && res.ok) { append({ kind:'result', text: res.text, at: new Date() }); }
      else if (res && res.error) logError(res.error);
      getPanel(); refreshStatus();
    })
    .catch(function(){ getPanel(); });
}

var pendingFilter = '';
var backupTimer = null;
function backupSearchInput() {
  var q = document.getElementById('backupSearch').value.trim();
  if (pendingFilter === q) return;
  pendingFilter = q;
  backupPage = 1;
  clearTimeout(backupTimer);
  backupTimer = setTimeout(getPanel, 200);
}
function backupPageNav(d) {
  backupPage = Math.max(1, (backupPage || 1) + d);
  getPanel();
}
document.getElementById('backupSearch').addEventListener('input', backupSearchInput);

function getPanel() {
  var q = 'backupPage=' + backupPage + '&backupSize=' + backupSize + '&backupSearch=' + encodeURIComponent(pendingFilter || '');
  fetch('/api/panel?' + q)
    .then(function(r){ return r.json(); })
    .then(renderPanel)
    .catch(function(e){ logError('panel: ' + e.message); });
}
function renderPanel(data) {
  if (!data) { logError('panel: pusta odpowiedź'); return; }
  if (data.pageSize) backupSize = data.pageSize;
  lastQueue = data.queue || [];
  lastPending = data.pending || [];
  if (activeListPreview) {
    var inQ = lastQueue.some(function(s){ return s.videoId === activeListPreview; });
    var inP = lastPending.some(function(s){ return s.videoId === activeListPreview; });
    if (!inQ && !inP) closeListPreview();
  }
  if (!activeListPreview || !lastQueue.some(function(s){ return s.videoId === activeListPreview; })) {
    renderFilteredQueue();
  }
  if (!activeListPreview || !lastPending.some(function(s){ return s.videoId === activeListPreview; })) {
    renderFilteredPending();
  }

  var bk = data.backup || {};
  backupSize = backupSize || bk.pageSize || 100;
  document.getElementById('backupNav').textContent = bk.total ? t('page') + bk.page + '/' + bk.pages + ' (' + bk.from + '-' + bk.to + ' z ' + bk.total + ')' : t('emptyPlaylist');
  var bl = document.getElementById('backupList');
  if (!bk.items || !bk.items.length) {
    bl.innerHTML = '<div class="empty">' + (bk.total ? t('noResults') : t('noBackup')) + '</div>';
  } else {
    bl.innerHTML = bk.items.map(function(e){
      return '<div class="row"><div class="rt"><span class="t">' + esc(e.title) + '</span>' +
        '<span class="m">#' + e.line + ' &middot; ' + esc(e.id) + '</span></div>' +
        '<div class="rb"><button onclick="admin(\\'enqueue\\',\\'' + esc(e.id) + '\\')">' + t('add') + '</button>' +
        '<button class="bad" onclick="admin(\\'remove-from-backup\\',\\'' + esc(e.id) + '\\')">' + t('remove') + '</button></div></div>';
    }).join('');
  }

  var now = data.playing;
  if (now) {
    nowVideoId = now.videoId;
    document.getElementById('nowTitle').textContent = now.title;
    document.getElementById('nowMeta').textContent = t('addedBy') + now.user + (now.duration ? ' &middot; ' + dur(now.duration) : '');
    document.getElementById('nowThumb').src = thumb(now.videoId);
    if (data.player && data.player.volume !== undefined && !volDragging) {
      document.getElementById('vol').value = data.player.volume;
      document.getElementById('volLabel').textContent = data.player.volume + '%';
    }
  } else {
    nowVideoId = null;
    document.getElementById('nowTitle').textContent = '-';
    document.getElementById('nowMeta').textContent = t('nothingPlaying');
    document.getElementById('nowThumb').src = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  }
}
function renderFilteredQueue() {
  var q = (document.getElementById('queueSearch').value || '').trim().toLowerCase();
  var items = q ? lastQueue.filter(function(s) {
    return (s.title||'').toLowerCase().indexOf(q) >= 0 || (s.user||'').toLowerCase().indexOf(q) >= 0;
  }) : lastQueue;
  renderList(document.getElementById('queueList'), items, [ {act:'remove',label:t('remove'),cls:'bad'} ], t('queueEmpty'), true);
}
function filterQueue() { closeListPreview(); renderFilteredQueue(); }
function renderFilteredPending() {
  var q = (document.getElementById('pendingSearch').value || '').trim().toLowerCase();
  var items = q ? lastPending.filter(function(s) {
    return (s.title||'').toLowerCase().indexOf(q) >= 0 || (s.user||'').toLowerCase().indexOf(q) >= 0;
  }) : lastPending;
  renderList(document.getElementById('pendingList'), items, [
    {act:'accept',label:t('accept'),cls:'ok'},
    {act:'decline',label:t('decline'),cls:'bad'}
  ], t('noPending'), true);
}
function filterPending() { renderFilteredPending(); }
function refreshAll() { getPanel(); refreshStatus(); }

var previewVolume = Number(localStorage.getItem('srbot-preview-volume') || '25');
var ytPlayer = null;
var ytApiLoaded = false;
var ytApiLoading = false;
function loadYtApi() {
  if (ytApiLoaded || ytApiLoading) return;
  ytApiLoading = true;
  var tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(tag);
  window.onYouTubeIframeAPIReady = function() { ytApiLoaded = true; };
}
function togglePreview() {
  var img = document.getElementById('nowThumb');
  var volWrap = document.getElementById('previewVolWrap');
  if (!previewOn) {
    previewVideo = nowVideoId;
    if (!previewVideo) return;
    if (!ytApiLoaded) { loadYtApi(); setTimeout(togglePreview, 800); return; }
    closeListPreview();
    previewOn = true;
    img.style.display = 'none';
    var container = document.getElementById('ytplayer');
    container.style.display = 'block';
    volWrap.style.display = '';
    if (ytPlayer) {
      ytPlayer.loadVideoById(previewVideo);
      ytPlayer.setVolume(previewVolume);
    } else {
      ytPlayer = new YT.Player('ytplayer', {
        videoId: previewVideo,
        playerVars: { autoplay: 1, rel: 0 },
        events: { onReady: function(e) { e.target.setVolume(previewVolume); } }
      });
    }
  } else {
    if (ytPlayer) { ytPlayer.stopVideo(); ytPlayer.destroy(); ytPlayer = null; }
    previewOn = false;
    var img2 = document.getElementById('nowThumb');
    img2.style.display = '';
    var cont2 = document.getElementById('ytplayer');
    cont2.style.display = 'none';
    volWrap.style.display = 'none';
  }
}
var previewVolTimer = null;
var previewVolEl = document.getElementById('previewVol');
previewVolEl.value = previewVolume;
document.getElementById('previewVolLabel').textContent = previewVolume + '%';
previewVolEl.addEventListener('input', function(){
  var v = Number(this.value);
  document.getElementById('previewVolLabel').textContent = v + '%';
  clearTimeout(previewVolTimer);
  previewVolTimer = setTimeout(function(){
    previewVolume = v;
    localStorage.setItem('srbot-preview-volume', String(v));
    if (ytPlayer && ytPlayer.setVolume) ytPlayer.setVolume(v);
  }, 150);
});
loadYtApi();

var volTimer = null;
var vol = document.getElementById('vol');
vol.addEventListener('input', function(){
  var v = this.value;
  document.getElementById('volLabel').textContent = v + '%';
  clearTimeout(volTimer);
  volTimer = setTimeout(function(){ admin('volume', null, Number(v)); }, 350);
});
vol.addEventListener('mousedown', function(){ volDragging = true; });
vol.addEventListener('mouseup', function(){ volDragging = false; getPanel(); });
vol.addEventListener('blur', function(){ volDragging = false; });

function toggleSettings() {
  var box = document.getElementById('settingsBox');
  box.style.display = box.style.display === 'none' ? 'block' : 'none';
  if (box.style.display !== 'none') loadCfg();
}

var es = new EventSource('/events');
es.addEventListener('output', function(e){ try { append(JSON.parse(e.data)); } catch (err) {} });
es.addEventListener('panel-changed', function(){ getPanel(); });
es.addEventListener('update-available', function(e){
  try {
    var d = JSON.parse(e.data);
    document.getElementById('updateText').textContent = t('updateAvailable') + (d.version || '?');
    document.getElementById('updateBanner').classList.add('show');
  } catch (err) {}
});
es.onerror = function() {};

function refreshStatus() {
  fetch('/api/status').then(function(r){ return r.json(); }).then(function(s){
    var rt = document.getElementById('ch-realtime');
    rt.className = 'dot ' + (s.connected ? 'ok' : 'bad');
    document.getElementById('ch-rt-text').textContent = s.connected ? 'realtime' : t('disconnected');
    document.getElementById('ch-channel').textContent = s.channelId || '-';
    statusVal('ch-backup', s.backupEnabled);
    statusVal('ch-shuffle', s.backupShuffle);
    if (!s.autoAcceptEnabled) {
      statusVal('ch-auto', false);
    } else if (!s.autoAcceptIntervalMin) {
      statusVal('ch-auto', true);
    } else {
      var el = document.getElementById('ch-auto');
      if (el) { el.textContent = s.autoAcceptIntervalMin + ' min'; el.style.color = 'var(--ok)'; }
    }
    document.getElementById('ch-playlist').textContent = s.playlist ? (s.playlist.total + ' / ' + s.playlist.unique) : '-';
    document.getElementById('ch-dupes').textContent = s.playlist ? s.playlist.dupes : '-';
    document.getElementById('ch-pending').textContent = s.pendingCount === undefined ? '-' : s.pendingCount;
    statusVal('ch-history', s.historyEnabled !== false, s.historyEnabled === false ? '' : (s.historyTodayCount ?? 0));
    if (s.updateAvailable) {
      document.getElementById('updateText').textContent = t('updateAvailable') + s.updateAvailable.version;
      document.getElementById('updateBanner').classList.add('show');
    }
    if (document.documentElement.dataset.theme !== s.theme) document.documentElement.dataset.theme = s.theme;
  }).catch(function(e){ logError('status: ' + e.message); });
}
function statusVal(id, on, num) {
  var el = document.getElementById(id);
  if (!el) return;
  if (num !== undefined) { el.textContent = num; el.style.color = ''; return; }
  el.textContent = on ? 'ON' : 'OFF';
  el.style.color = on ? 'var(--ok)' : 'var(--err)';
}
setInterval(refreshStatus, 5000);
setInterval(getPanel, 4000);
applyLang();
refreshStatus();
getPanel();
function loadCfg() {
  fetch('/api/config').then(function(r){ return r.json(); }).then(function(data){
    var cfg = data.config || {};
    var live = data.live || [];
    var body = document.getElementById('settingsBody');
    var html = '<form id="cfgForm">';
    Object.keys(cfg).forEach(function(key){
      if (key === 'devMode') {
        html += '<div style="border-top:1px solid var(--border);margin:8px -10px;padding:8px 10px 0">';
      }
      var isLive = live.indexOf(key) >= 0;
      var label = t('lbl_' + key);
      var tag = isLive ? '' : ' <span class="restart">' + t('restartTag') + '</span>';
      if (typeof cfg[key] === 'boolean') {
        html += '<div class="toggle-row"><label>' + label + tag + '</label>' +
          '<input type="checkbox" name="' + key + '" ' + (cfg[key] ? 'checked' : '') + '></div>';
      } else if (key === 'theme') {
        html += '<div class="num-row"><label>' + label + tag + '</label><select name="theme">' +
          '<option value="dark"' + (cfg[key]==='dark'?' selected':'') + '>dark</option>' +
          '<option value="light"' + (cfg[key]==='light'?' selected':'') + '>light</option></select></div>';
      } else if (key === 'jwt' || key === 'password') {
        html += '<div class="num-row"><label>' + label + tag + '</label>' +
          '<input name="' + key + '" type="password" value="" placeholder="' + t('passwordPh') + '" autocomplete="off"></div>';
      } else {
        html += '<div class="num-row"><label>' + label + tag + '</label><input name="' + key + '" type="text" value="' + esc(cfg[key]==null?'':String(cfg[key])) + '" autocomplete="off"></div>';
      }
      if (key === 'devMode') { html += '</div>'; }
    });
    html += '<button type="submit" style="width:100%;margin-top:4px">' + t('save') + '</button>' +
      '<div id="cfgMsg" style="font-size:12px;margin-top:6px;color:var(--muted)"></div></form>';
    body.innerHTML = html;
    devMode = !!cfg.devMode;
    applyDevMode();

    document.getElementById('cfgForm').addEventListener('submit', function(e){
      e.preventDefault();
      var form = e.target;
      var data = {};
      Array.prototype.forEach.call(form.elements, function(el){
        if (!el.name) return;
        data[el.name] = el.type === 'checkbox' ? el.checked : el.value;
      });
      if (!data.jwt) delete data.jwt;
      fetch('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(data) })
        .then(function(r){ return r.json(); })
        .then(function(res){
          var m = document.getElementById('cfgMsg');
          m.style.color = res.ok ? 'var(--ok)' : 'var(--err)';
          m.textContent = res.ok ? res.message : (res.error || t('saveError'));
          if (res.ok) { loadCfg(); refreshStatus(); getPanel(); }
        })
        .catch(function(e){ logError('zapis konfiguracji: ' + e.message); });
    });
  }).catch(function(e){
    document.getElementById('settingsBody').innerHTML = '<div class="empty" style="color:var(--err)">' + t('loadError') + esc(e.message) + '</div>';
  });
}
</script>
</body>
</html>
`;
