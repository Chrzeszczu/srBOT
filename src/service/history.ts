import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extractVideoId } from '../se/api.js';
import type { Song } from '../se/types.js';

function dateStamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function timeStamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function watchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${id}`;
}

function youtuUrl(id: string): string {
  return `https://youtu.be/${id}`;
}

function cleanHistoryTitle(raw: string): string {
  let t = raw.trim();
  t = t.replace(/\s*\[[0-9]{2}:[0-9]{2}:[0-9]{2}\]$/, '');
  t = t.replace(/\s*— by\s+.+$/s, '');
  return t.trim();
}

/**
 * Dziennik streamu: dopisuje do folderu history/ plik per data (YYYY-MM-DD.txt)
 * każdy utwór, który trafił do kolejki StreamElements (link, tytuł, autor, godzina).
 * Format linii jest zgodny z playlistą backupu (url | tytuł), więc plik dziennika
 * można wczytać bezpośrednio jako playlistę albo skonwertować do czystej listy.
 */
export class StreamHistory {
  private enabled: boolean;
  private dir: string;

  constructor(dir: string, enabled: boolean) {
    this.dir = dir;
    this.enabled = enabled;
    mkdirSync(this.dir, { recursive: true });
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get directory(): string {
    return this.dir;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  setDir(dir: string): void {
    this.dir = dir;
    mkdirSync(this.dir, { recursive: true });
  }

  todayFile(): string {
    return this.fileFor(dateStamp(new Date()));
  }

  fileFor(date: string): string {
    return path.join(this.dir, `${date}.txt`);
  }

  /** Dopisz utwór do dziennika dnia (linia w formacie playlisty). */
  append(song: Song): void {
    if (!this.enabled || !song.videoId) return;
    const d = new Date();
    const who = song.user?.username;
    const meta = who ? ` — by ${who}` : '';
    const title = song.title ?? song.videoId;
    const line = `${youtuUrl(song.videoId)} | ${title}${meta} [${timeStamp(d)}]`;
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(this.fileFor(dateStamp(d)), `${line}\n`, { encoding: 'utf8', flag: 'a' });
    } catch {
      // Dziennik nie może wywracać bota - ignoruj błędy zapisu.
    }
  }

  list(date: string): string[] {
    try {
      const text = readFileSync(this.fileFor(date), 'utf8');
      return text.split(/\r?\n/).filter((l) => l.trim());
    } catch {
      return [];
    }
  }

  countToday(): number {
    return this.list(dateStamp(new Date())).length;
  }

  status(): { enabled: boolean; dir: string; todayFile: string; todayCount: number } {
    return { enabled: this.enabled, dir: this.dir, todayFile: this.todayFile(), todayCount: this.countToday() };
  }

  /** Zrzut bieżącej kolejki SE do pliku w formacie playlisty. Zwraca zapisaną ścieżkę. */
  exportQueue(songs: Song[], outPath?: string): string {
    const d = new Date();
    const stamp = `${dateStamp(d)}-${timeStamp(d).replace(/:/g, '')}`;
    const target = outPath?.trim() || path.join(this.dir, `export-queue-${stamp}.txt`);
    const lines = songs.map((s) => {
      const title = s.title && s.title !== s.videoId ? s.title : '';
      return title ? `${watchUrl(s.videoId)} | ${title}` : watchUrl(s.videoId);
    });
    this.writeLines(target, lines);
    return target;
  }

  /** Konwersja pliku dziennika na czystą playlistę (dedup po videoId, czyste tytuły). */
  exportHistory(sourceDateOrFile: string, outPath?: string): { path: string; count: number } {
    const isDate = /^\d{4}-\d{2}-\d{2}$/.test(sourceDateOrFile);
    const source = isDate ? this.fileFor(sourceDateOrFile) : sourceDateOrFile;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const line of this.readLines(source)) {
      const [urlPart, ...rest] = line.split('|').map((p) => p.trim());
      const id = extractVideoId(urlPart);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const title = cleanHistoryTitle(rest.join('|'));
      out.push(title ? `${watchUrl(id)} | ${title}` : watchUrl(id));
    }
    const stamp = isDate ? sourceDateOrFile : dateStamp(new Date());
    const target = outPath?.trim() || path.join(this.dir, 'playlists', `${stamp}.txt`);
    this.writeLines(target, out);
    return { path: target, count: out.length };
  }

  private readLines(file: string): string[] {
    try {
      return readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  private writeLines(file: string, lines: string[]): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  }
}
