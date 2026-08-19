import type { Controller } from './controller.js';
import { extractVideoId } from '../se/api.js';
import { analyzeDupes, exactDuplicateLines, type DupesReport } from '../playlist/dupes.js';
import type { Song } from '../se/types.js';

export interface ConfirmAction {
  id: string;
  summary: string;
  run: () => Promise<string>;
}

export interface CmdResult {
  text: string;
  confirm?: ConfirmAction;
}

export interface CommandDef {
  name: string;
  aliases?: string[];
  usage?: string;
  description?: string;
  run: (ctl: Controller, args: string[]) => Promise<CmdResult>;
}

function fmtDuration(seconds?: number): string {
  if (seconds === undefined || seconds === null || Number.isNaN(seconds)) return '?';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function songLine(song: Song, idx?: number): string {
  const who = song.user?.username ?? '?';
  const title = song.title ?? song.videoId ?? '?';
  const prefix = idx !== undefined ? `${String(idx).padStart(2, ' ')}. ` : '';
  return `${prefix}${title} [${fmtDuration(song.duration)}] by ${who}`;
}

function parseNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) ? undefined : n;
}

function renderDupes(report: DupesReport): string {
  const lines: string[] = [];
  if (report.exact.length === 0 && report.fuzzy.length === 0) {
    return 'Brak duplikatów (pewnych i możliwych).';
  }
  if (report.exact.length > 0) {
    lines.push('== PEWNE powtórki (ten sam link) ==');
    for (const d of report.exact) {
      const title = d.title ?? d.id;
      lines.push(`  linia ${d.duplicateLines.join(', ')} <- duplikat(ty) linii ${d.originalLine} (${title})`);
    }
    lines.push('');
  }
  if (report.fuzzy.length > 0) {
    lines.push('== MOŻLIWE powtórki (podobne tytuły - tylko podpowiedzi) ==');
    for (const f of report.fuzzy) {
      lines.push(`  linie ${f.lines.join(', ')}: ${f.title}`);
    }
  }
  return lines.join('\n');
}

function renderPlaylistPage(ctl: Controller, page?: number, size?: number): string {
  const ps = ctl.playlist;
  const pageSize = size && size > 0 ? size : ps.pageSize;
  const pg = ps.getPage(page ?? 1, pageSize);
  if (pg.total === 0) return 'Playlista jest pusta.';
  const lines: string[] = [];
  lines.push(`Playlista (strona ${pg.page}/${pg.pages}, utwory ${pg.from}-${pg.to} z ${pg.total}):`);
  for (const e of pg.items) {
    lines.push(`${String(e.line).padStart(4, ' ')}. ${e.title ?? e.raw}`);
  }
  lines.push(`Dodatkowe: "backup list <strona> [rozmiar]", "backup list next|prev|all", "backup size <n>"`);
  return lines.join('\n');
}

export function buildRegistry(): Map<string, CommandDef> {
  const defs: CommandDef[] = [
    {
      name: 'help',
      aliases: ['?'],
      description: 'Lista komend',
      run: async () => {
        const text = [
          'Komendy (obsługa jak na Discordzie - tekstowe, z argumentami):',
          '  queue | q             - kolejka SR (z numerami pozycji)',
          '  pending | p           - utwory oczekujące na moderację',
          '  accept <n>|all        - zaakceptuj utwory z moderacji (nr z "pending")',
          '  decline <n>|all       - odrzuć utwory z moderacji',
          '  autoaccept            - auto-akceptacja pending (on|off|<min>|now, 0 = natychmiast)',
          '  playing               - co teraz gra',
          '  next | n              - następny w kolejce SR',
          '  recent | h            - ostatnio grane (historia z SE)',
          '  remove <n> | rm <n>   - usuń utwór z kolejki SR (nr z "queue")',
          '  skip                  - pomiń bieżący utwór',
          '  play / pause          - wznów / wstrzymaj odtwarzanie',
          '  volume [0-100]        - ustaw lub pokaż głośność',
          '  add <url|ID|fraza>    - dodaj utwór do kolejki SR',
          '  status                - status bota, backupu i playlisty',
          '  history | log         - dziennik streamu (on/off, podgląd dnia)',
          '  history export <d>    - skonwertuj dziennik dnia na playlistę',
          '  queue export [ścieżka] - zrzuć całą kolejkę SR do pliku playlisty',
          '  backup load <ścieżka> - wczytaj inny plik jako playlistę backupu',
          '  backup | b <...>      - zarządzanie playlistą (patrz niżej)',
          '  restart | rs          - restart bota (odśwież sesję)',
          '  update                - pobierz i zainstaluj aktualizację',
          '  exit | quit           - wyjście',
          '',
          'Skróty: q=queue, p=pending, ac=accept, dc=decline, aa=autoaccept, n=next, h=recent,',
          '        log=history, rm|del=remove, sk=skip, pl=play, pa=pause, vol=volume,',
          '        a=add, st=status, b=backup',
          '',
          'backup (playlista backupu):',
          '  backup on | off                 - włącz/wyłącz auto-backup',
          '  backup status                   - stan backupu i playlisty',
          '  backup list [strona] [rozmiar]  - lista (domyślnie strona 1, rozmiar ' + '20)',
          '  backup list next|prev|all       - nawigacja po stronach',
          '  backup size <n>                 - rozmiar strony (zapamiętany)',
          '  backup find <fraza>             - szukaj po tytule/linku',
          '  backup add <url|ID> ["| Tytuł"] - dodaj utwór do playlisty',
          '  backup remove <linia>           - usuń utwór po numerze linii',
          '  backup reload                   - przeładuj plik (po wklejeniu linków)',
          '  backup reset                    - nowy cykl (przetasuj od zera)',
          '  backup next | force             - ręcznie dodaj następny utwór z playlisty',
          '  backup shuffle on|off           - losowa / kolejność pliku',
          '  backup dupes                    - raport powtórek (pewne + możliwe)',
          '  backup dupes exact|fuzzy        - raport tylko pewnych / tylko możliwych',
          '  backup dupes remove-exact       - usuń pewne powtórki (zostaw oryginał)',
          '  backup dupes remove <l1,l2,..>  - usuń wskazane linie z raportu',
        ].join('\n');
        return { text };
      },
    },
    {
      name: 'status',
      aliases: ['st'],
      description: 'Status bota, backupu i playlisty',
      run: async (ctl) => {
        const b = ctl.backup.state;
        const ps = ctl.playlist.status();
        const pending = await ctl.api.getPending().catch(() => [] as Song[]);
        const aa = ctl.runtime.autoAcceptEnabled
          ? (ctl.runtime.autoAcceptIntervalMin === 0 ? 'ON (natychmiast)' : `ON (co ${ctl.runtime.autoAcceptIntervalMin} min)`)
          : 'OFF';
        const lines = [
          `Channel: ${ctl.config.channelId}`,
          `Realtime: ${ctl.connected ? 'połączono' : 'rozłączono'}`,
          `Backup: ${b.enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY'} | shuffle: ${ps.shuffle ? 'on' : 'off'} | min. kolejka: ${b.minQueueSize}`,
          `Auto-akceptacja: ${aa} | oczekuje: ${pending.length}`,
          `Dziennik streamu: ${ctl.runtime.historyEnabled ? 'ON' : 'OFF'} | wpisy dzisiaj: ${ctl.history.countToday()}`,
          `Playlista: ${ps.total} linii (${ps.unique} unikalnych) | ${ps.dupes > 0 ? `UWAGA: ${ps.dupes} duplikat(ów)` : 'bez duplikatów'}`,
          `Cykl: pozycja ${Math.min(ps.cursor + 1, ps.cycleLength)}/${ps.cycleLength}${ps.cycleLength > 0 ? ` (${Math.round((ps.cursor / Math.max(1, ps.cycleLength)) * 100)}%)` : ''}`,
          `Strona: ${ps.pageSize}/szt.`,
          `Ostatni dodany do SR: ${b.lastAdded ?? '-'}${b.lastAddedAt ? ` (${b.lastAddedAt.toLocaleTimeString('pl-PL')})` : ''}`,
        ];
        return { text: lines.join('\n') };
      },
    },
    {
      name: 'queue',
      aliases: ['q'],
      description: 'Kolejka SR (lub "queue export [ścieżka]")',
      run: async (ctl, args) => {
        if (args[0]?.toLowerCase() === 'export') {
          const queue = await ctl.api.getQueue();
          if (queue.length === 0) return { text: 'Kolejka jest pusta - nie ma czego eksportować.' };
          const out = args.slice(1).join(' ').trim();
          const path = ctl.history.exportQueue(queue, out || undefined);
          return { text: `Wyeksportowano kolejkę (${queue.length} utworów) do: ${path}` };
        }
        const queue = await ctl.api.getQueue();
        if (queue.length === 0) return { text: 'Kolejka SR jest pusta.' };
        const lines = [`Kolejka SR (${queue.length}):`];
        queue.forEach((s, i) => lines.push(songLine(s, i + 1)));
        return { text: lines.join('\n') };
      },
    },
    {
      name: 'pending',
      aliases: ['p'],
      description: 'Utwory do moderacji',
      run: async (ctl) => {
        const pending = await ctl.api.getPending();
        if (pending.length === 0) return { text: 'Brak utworów oczekujących na moderację.' };
        const lines = [`Oczekujące na moderację (${pending.length}):`];
        pending.forEach((s, i) => lines.push(songLine(s, i + 1)));
        return { text: lines.join('\n') };
      },
    },
    {
      name: 'autoaccept',
      aliases: ['aa'],
      usage: 'autoaccept [on|off|<min>|now]',
      description: 'Auto-akceptacja utworów z moderacji (0 min = natychmiast, N = co N min)',
      run: async (ctl, args) => {
        const arg = args[0]?.toLowerCase();
        if (arg === 'on' || arg === 'off') {
          const on = arg === 'on';
          ctl.applyRuntime({ autoAcceptEnabled: on });
          ctl.persistRuntime?.({ autoAcceptEnabled: on });
          const mode = on
            ? (ctl.runtime.autoAcceptIntervalMin === 0 ? 'natychmiast' : `co ${ctl.runtime.autoAcceptIntervalMin} min`)
            : '';
          return { text: on ? `Auto-akceptacja włączona (${mode}).` : 'Auto-akceptacja wyłączona.' };
        }
        if (arg === 'now') {
          return { text: await ctl.acceptAllPending() };
        }
        if (arg !== undefined) {
          const n = parseNumber(args[0]);
          if (n === undefined || n < 0) {
            return { text: 'Użycie: autoaccept <minuty >= 0> (0 = natychmiast), autoaccept on|off, autoaccept now.' };
          }
          ctl.applyRuntime({ autoAcceptEnabled: true, autoAcceptIntervalMin: n });
          ctl.persistRuntime?.({ autoAcceptEnabled: true, autoAcceptIntervalMin: n });
          const mode = n === 0 ? 'natychmiast' : `co ${n} min`;
          return { text: `Auto-akceptacja włączona (${mode}).` };
        }
        const mode = ctl.runtime.autoAcceptEnabled
          ? (ctl.runtime.autoAcceptIntervalMin === 0 ? 'natychmiast' : `co ${ctl.runtime.autoAcceptIntervalMin} min`)
          : 'wyłączona';
        return { text: `Auto-akceptacja: ${mode}. (autoaccept on|off|<min>|now)` };
      },
    },
    {
      name: 'accept',
      aliases: ['approve', 'akceptuj', 'ac'],
      usage: 'accept [<n>|all|<videoId>]',
      description: 'Akceptuj utwory z moderacji',
      run: async (ctl, args) => {
        const arg = args.join(' ').trim();
        if (!arg) {
          const pending = await ctl.api.getPending();
          if (pending.length === 0) return { text: 'Brak utworów oczekujących na moderację.' };
          const lines = [`Oczekujące na moderację (${pending.length}) - użyj "accept <n>", "accept all" lub "accept <videoId>":`];
          pending.forEach((s, i) => lines.push(songLine(s, i + 1)));
          return { text: lines.join('\n') };
        }
        if (arg.toLowerCase() === 'all') {
          return {
            text: 'Zaakceptować WSZYSTKIE utwory z moderacji?',
            confirm: {
              id: 'accept-all',
              summary: 'Zaakceptować wszystkie utwory z moderacji?',
              run: () => ctl.acceptAllPending(),
            },
          };
        }
        const pending = await ctl.api.getPending();
        const videoId = extractVideoId(arg);
        if (videoId) {
          const target = pending.find((s) => s.videoId === videoId);
          if (!target) return { text: `Nie znaleziono utworu ${videoId} w moderacji.` };
          await ctl.acceptPending(target._id);
          return { text: `Zaakceptowano: ${target.title ?? target.videoId} (${target.user?.username ?? '?'}).` };
        }
        const n = parseNumber(args[0]);
        if (n === undefined || n < 1 || n > pending.length) {
          return { text: `Podaj numer od 1 do ${pending.length} (patrz "pending") albo "accept all".` };
        }
        const target = pending[n - 1];
        await ctl.acceptPending(target._id);
        return { text: `Zaakceptowano: ${target.title ?? target.videoId} (${target.user?.username ?? '?'}).` };
      },
    },
    {
      name: 'decline',
      aliases: ['deny', 'reject', 'odrzuc', 'dc'],
      usage: 'decline [<n>|all|<videoId>]',
      description: 'Odrzuć utwory z moderacji',
      run: async (ctl, args) => {
        const arg = args.join(' ').trim();
        if (!arg) {
          const pending = await ctl.api.getPending();
          if (pending.length === 0) return { text: 'Brak utworów oczekujących na moderację.' };
          const lines = [`Oczekujące na moderację (${pending.length}) - użyj "decline <n>", "decline all" lub "decline <videoId>":`];
          pending.forEach((s, i) => lines.push(songLine(s, i + 1)));
          return { text: lines.join('\n') };
        }
        if (arg.toLowerCase() === 'all') {
          return {
            text: 'Odrzucić WSZYSTKIE utwory z moderacji?',
            confirm: {
              id: 'decline-all',
              summary: 'Odrzucić wszystkie utwory z moderacji?',
              run: () => ctl.declineAllPending(),
            },
          };
        }
        const pending = await ctl.api.getPending();
        const videoId = extractVideoId(arg);
        if (videoId) {
          const target = pending.find((s) => s.videoId === videoId);
          if (!target) return { text: `Nie znaleziono utworu ${videoId} w moderacji.` };
          await ctl.declinePending(target._id);
          return { text: `Odrzucono: ${target.title ?? target.videoId} (${target.user?.username ?? '?'}).` };
        }
        const n = parseNumber(args[0]);
        if (n === undefined || n < 1 || n > pending.length) {
          return { text: `Podaj numer od 1 do ${pending.length} (patrz "pending") albo "decline all".` };
        }
        const target = pending[n - 1];
        await ctl.declinePending(target._id);
        return { text: `Odrzucono: ${target.title ?? target.videoId} (${target.user?.username ?? '?'}).` };
      },
    },
    {
      name: 'playing',
      aliases: ['song', 'now', 'current'],
      description: 'Co teraz gra',
      run: async (ctl) => {
        const playing = await ctl.api.getPlaying();
        return playing ? { text: `Teraz gra: ${songLine(playing)}` } : { text: 'Nic nie gra.' };
      },
    },
    {
      name: 'next',
      aliases: ['n'],
      description: 'Następny w kolejce SR',
      run: async (ctl) => {
        // Endpoint GET /next bywa niepoprawny (zwraca pusty obiekt) - źródłem prawdy jest kolejka:
        // gdy coś gra, queue[0] to następny utwór.
        const queue = await ctl.api.getQueue();
        const next = queue[0];
        return next ? { text: `Następny: ${songLine(next)}` } : { text: 'Brak następnego utworu w kolejce SR.' };
      },
    },
    {
      name: 'recent',
      aliases: ['h', 'last', 'ostatnie'],
      description: 'Ostatnio grane (historia z SE)',
      run: async (ctl) => {
        const hist = await ctl.api.getHistory(10);
        if (hist.history.length === 0) return { text: 'Historia pusta.' };
        const lines = [`Ostatnio grane (${hist.history.length}):`];
        hist.history.forEach((entry, i) => {
          lines.push(`${i + 1}. ${songLine(entry.song)} [${new Date(entry.createdAt).toLocaleString('pl-PL')}]`);
        });
        return { text: lines.join('\n') };
      },
    },
    {
      name: 'history',
      aliases: ['log', 'dziennik'],
      usage: 'history [on|off|<RRRR-MM-DD>|export <data|plik> [out]]',
      description: 'Dziennik streamu (utwory z kolejki, folder history/)',
      run: async (ctl, args) => {
        const [sub, ...rest] = args;
        if (sub === 'on' || sub === 'off') {
          const on = sub === 'on';
          ctl.applyRuntime({ historyEnabled: on });
          ctl.persistRuntime?.({ historyEnabled: on });
          return { text: `Dziennik streamu: ${on ? 'włączony' : 'wyłączony'}.` };
        }
        if (sub === 'export') {
          const source = rest.join(' ').trim();
          if (!source) return { text: 'Użycie: history export <RRRR-MM-DD|ścieżka> [plik wyjściowy]' };
          const res = ctl.history.exportHistory(source);
          const [srcName] = source.split(' ');
          return { text: `Konwersja ${srcName}: ${res.count} unikalnych utworów -> ${res.path}. Załaduj przez "backup load <ścieżka>".` };
        }
        if (sub) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(sub)) {
            return { text: 'Użycie: history <RRRR-MM-DD> | history on|off | history export <data|plik>' };
          }
          const lines = ctl.history.list(sub);
          if (lines.length === 0) return { text: `Brak wpisów dla ${sub} (${ctl.history.fileFor(sub)}).` };
          return { text: [`Dziennik ${sub} (${lines.length}):`, ...lines.map((l, i) => `${i + 1}. ${l}`)].join('\n') };
        }
        const st = ctl.history.status();
        return {
          text: [
            `Dziennik streamu: ${st.enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY'}`,
            `Katalog: ${st.dir}`,
            `Dzisiejszy plik: ${st.todayFile}`,
            `Wpisy dzisiaj: ${st.todayCount}`,
            'Dodatkowo: "history <RRRR-MM-DD>", "history export <data|plik>", "queue export", "backup load <ścieżka>"',
          ].join('\n'),
        };
      },
    },
    {
      name: 'remove',
      aliases: ['rm', 'del'],
      usage: 'remove <n|videoId>',
      description: 'Usuń utwór z kolejki SR',
      run: async (ctl, args) => {
        const arg = args.join(' ').trim();
        const queue = await ctl.api.getQueue();
        if (arg) {
          const videoId = extractVideoId(arg);
          if (videoId) {
            const target = queue.find((s) => s.videoId === videoId);
            if (!target) return { text: `Nie znaleziono utworu ${videoId} w kolejce SR.` };
            await ctl.api.removeSong(target._id);
            ctl.backup.onQueueChanged();
            return { text: `Usunięto z kolejki: ${target.title ?? target._id} (${target.user?.username ?? '?'}).` };
          }
        }
        const n = parseNumber(args[0]);
        if (n === undefined || n < 1 || n > queue.length) {
          return { text: `Podaj numer od 1 do ${queue.length} (patrz "queue") albo <videoId>.` };
        }
        const target = queue[n - 1];
        await ctl.api.removeSong(target._id);
        ctl.backup.onQueueChanged();
        return { text: `Usunięto z kolejki: ${target.title ?? target._id} (${target.user?.username ?? '?'}).` };
      },
    },
    {
      name: 'skip',
      aliases: ['sk'],
      description: 'Pomiń bieżący utwór',
      run: async (ctl) => ({ text: await ctl.skipCurrent() }),
    },
    {
      name: 'play',
      aliases: ['pl'],
      description: 'Wznów odtwarzanie',
      run: async (ctl) => {
        await ctl.api.setPlayerState('play');
        return { text: 'Odtwarzanie wznowione.' };
      },
    },
    {
      name: 'pause',
      aliases: ['pa'],
      description: 'Wstrzymaj odtwarzanie',
      run: async (ctl) => {
        await ctl.api.setPlayerState('pause');
        return { text: 'Odtwarzanie wstrzymane.' };
      },
    },
    {
      name: 'volume',
      aliases: ['vol'],
      usage: 'volume [0-100]',
      description: 'Ustaw lub pokaż głośność',
      run: async (ctl, args) => {
        const n = parseNumber(args[0]);
        if (n === undefined) {
          const player = await ctl.api.getPlayer();
          return { text: `Głośność: ${player.volume} (podaj wartość 0-100).` };
        }
        if (n < 0 || n > 100) return { text: 'Podaj wartość od 0 do 100.' };
        await ctl.api.setVolume(n);
        return { text: `Głośność ustawiona na ${n}.` };
      },
    },
    {
      name: 'add',
      aliases: ['a'],
      usage: 'add <url|ID|fraza>',
      description: 'Dodaj utwór do kolejki SR',
      run: async (ctl, args) => {
        const arg = args.join(' ').trim();
        if (!arg) return { text: 'Użycie: add <YouTube URL | ID | fraza wyszukiwania>' };
        const id = extractVideoId(arg);
        if (id) {
          const added = await ctl.api.addSong(id);
          return { text: `Dodano do kolejki SR: ${added.title ?? id} (${added.user?.username ?? '?'}).` };
        }
        const results = await ctl.api.searchSongs(arg);
        if (results.length === 0) return { text: `Brak wyników dla "${arg}".` };
        const top = results[0];
        const added = await ctl.api.addSong(top.videoId);
        return { text: `Dodano do kolejki SR: ${added.title ?? top.title} (${added.user?.username ?? '?'}).` };
      },
    },
    {
      name: 'backup',
      aliases: ['b'],
      description: 'Zarządzanie playlistą backupu',
      run: async (ctl, args) => {
        const [sub, ...rest] = args;
        const ps = ctl.playlist;

        switch (sub) {
          case 'on':
            ctl.backup.setEnabled(true);
            return { text: 'Backup włączony.' };
          case 'off':
            ctl.backup.setEnabled(false);
            return { text: 'Backup wyłączony.' };
          case 'status': {
            const b = ctl.backup.state;
            const st = ps.status();
            return {
              text: [
                `Backup: ${b.enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY'}`,
                `Shuffle: ${st.shuffle ? 'on' : 'off'} | strona: ${st.pageSize}/szt. | min. kolejka: ${b.minQueueSize}`,
                `Playlista: ${st.total} linii (${st.unique} unikalnych)`,
                `Cykl: pozycja ${Math.min(st.cursor + 1, st.cycleLength)}/${st.cycleLength}`,
                `Duplikaty: ${st.dupes > 0 ? `${st.dupes} (patrz "backup dupes")` : 'brak'}`,
                `Ostatni dodany do SR: ${b.lastAdded ?? '-'}${b.lastAddedAt ? ` (${b.lastAddedAt.toLocaleTimeString('pl-PL')})` : ''}`,
              ].join('\n'),
            };
          }
          case 'list': {
            const a0 = rest[0];
            const a1 = rest[1];
            if (a0 === 'all') return { text: renderPlaylistPage(ctl, 1, ps.totalLines || 1) };
            if (a0 === 'next') return { text: renderPlaylistPage(ctl, ps.currentPage + 1) };
            if (a0 === 'prev') return { text: renderPlaylistPage(ctl, ps.currentPage - 1) };
            const page = parseNumber(a0);
            const size = parseNumber(a1);
            return { text: renderPlaylistPage(ctl, page, size) };
          }
          case 'size': {
            const n = parseNumber(rest[0]);
            if (n === undefined || n < 1) return { text: 'Użycie: backup size <n (>=1)>' };
            ps.setPageSize(n);
            const total = ps.totalLines;
            return { text: `Rozmiar strony: ${n}. Stron: ${Math.max(1, Math.ceil(total / n))} (przy ${total} liniach).` };
          }
          case 'find': {
            const q = rest.join(' ').trim();
            if (!q) return { text: 'Użycie: backup find <fraza>' };
            const hits = ps.search(q);
            if (hits.length === 0) return { text: `Brak wyników dla "${q}".` };
            const lines = hits.map((e) => `${String(e.line).padStart(4, ' ')}. ${e.title ?? e.raw}`);
            return { text: [`Znaleziono ${hits.length}:`, ...lines].join('\n') };
          }
          case 'add': {
            const rawArg = rest.join(' ');
            if (!rawArg) return { text: 'Użycie: backup add <URL|ID> ["| Tytuł"]' };
            const [url, ...titleParts] = rawArg.split('|').map((p) => p.trim());
            const res = ps.add(url, titleParts.join('|').trim());
            if (!res.ok) return { text: res.error ?? 'Nie udało się dodać.' };
            const e = res.value!;
            return { text: `Dodano do playlisty (linia ${e.line}): ${e.title ?? e.id}` };
          }
          case 'remove': {
            const n = parseNumber(rest[0]);
            if (n === undefined) return { text: 'Użycie: backup remove <numer linii>' };
            const res = ps.remove(n);
            return res.ok
              ? { text: `Usunięto (linia ${n}): ${res.value!.title ?? res.value!.id}` }
              : { text: res.error ?? 'Nie udało się usunąć.' };
          }
          case 'reload': {
            const warnings = ps.load(ctl.runtime.backupShuffle, ctl.runtime.pageSizeDefault);
            const st = ps.status();
            const text = [`Playlista przeładowana: ${st.total} linii (${st.unique} unikalnych), cykl od pozycji ${Math.min(st.cursor + 1, st.cycleLength)}/${st.cycleLength}.`];
            for (const w of warnings) text.push(`UWAGA: ${w}`);
            return { text: text.join('\n') };
          }
          case 'load': {
            const p = rest.join(' ').trim();
            if (!p) return { text: 'Użycie: backup load <ścieżka do pliku playlisty>' };
            const warnings = ps.setFile(p);
            ctl.persistRuntime?.({ playlistPath: p });
            const st = ps.status();
            const text = [`Playlista przeładowana z: ${p} (${st.total} linii, ${st.unique} unikalnych).`];
            for (const w of warnings) text.push(`UWAGA: ${w}`);
            return { text: text.join('\n') };
          }
          case 'reset': {
            ps.reset();
            return { text: `Nowy cykl rozpoczęty: ${ps.cycleLength} utworów ${ps.shuffle ? 'w losowej kolejności' : 'w kolejności pliku'}.` };
          }
          case 'next':
          case 'force': {
            await ctl.backup.ensureMusicPlaying(true);
            return { text: `Sprawdzono backup - kolejka uzupełniona do ${ctl.backup.state.minQueueSize} utworów, jeśli brakowało.` };
          }
          case 'shuffle': {
            const val = rest[0]?.toLowerCase();
            if (val === 'on' || val === 'off') {
              ps.setShuffle(val === 'on');
              return { text: `Shuffle: ${val === 'on' ? 'włączony' : 'wyłączony'}.` };
            }
            return { text: `Shuffle: ${ps.shuffle ? 'on' : 'off'} (użycie: backup shuffle on|off)` };
          }
          case 'dupes': {
            const report = analyzeDupes(ps.list());
            const action = rest[0]?.toLowerCase();
            if (action === 'exact') {
              const section = report.exact.length
                ? report.exact.map((d) => `  linia ${d.duplicateLines.join(', ')} <- duplikat(ty) linii ${d.originalLine} (${d.title ?? d.id})`).join('\n')
                : 'Brak pewnych duplikatów (ten sam link).';
              return { text: section };
            }
            if (action === 'fuzzy') {
              const section = report.fuzzy.length
                ? report.fuzzy.map((f) => `  linie ${f.lines.join(', ')}: ${f.title}`).join('\n')
                : 'Brak możliwych duplikatów (podobne tytuły).';
              return { text: section };
            }
            if (action === 'remove-exact') {
              const lines = exactDuplicateLines(report);
              if (lines.length === 0) return { text: 'Brak pewnych duplikatów do usunięcia.' };
              return {
                text: `Pewne duplikaty do usunięcia (${lines.length}): linie ${lines.join(', ')}. Zostanie ${report.exact.length} oryginalnych.`,
                confirm: {
                  id: 'dupes-remove-exact',
                  summary: `Usunąć ${lines.length} linii (${lines.join(', ')}) z playlisty?`,
                  run: async () => {
                    const res = ps.removeLines(lines);
                    return res.ok
                      ? `Usunięto ${res.value} linii. Playlista ma teraz ${ps.totalLines} linii (${ps.uniqueIds().length} unikalnych).`
                      : res.error ?? 'Nie udało się usunąć.';
                  },
                },
              };
            }
            if (action === 'remove') {
              const nums = (rest.slice(1).join(',') ?? '').split(',').map((s) => Number.parseInt(s.trim(), 10));
              const valid = nums.filter((n) => Number.isInteger(n) && n > 0);
              if (valid.length === 0) return { text: 'Użycie: backup dupes remove <l1,l2,...> (numery linii z raportu)' };
              const notSongs = valid.filter((n) => !ps.findByLine(n));
              if (notSongs.length > 0) return { text: `Te linie nie są utworami: ${notSongs.join(', ')}` };
              return {
                text: `Wybrano do usunięcia ${valid.length} linii: ${valid.join(', ')}.`,
                confirm: {
                  id: 'dupes-remove-lines',
                  summary: `Usunąć linie ${valid.join(', ')} z playlisty?`,
                  run: async () => {
                    const res = ps.removeLines(valid);
                    return res.ok
                      ? `Usunięto ${res.value} linii. Playlista ma teraz ${ps.totalLines} linii (${ps.uniqueIds().length} unikalnych).`
                      : res.error ?? 'Nie udało się usunąć.';
                  },
                },
              };
            }
            return { text: renderDupes(report) };
          }
          default:
            return { text: 'backup: nieznana podkomenda. Wpisz "help".' };
        }
      },
    },
    {
      name: 'update',
      aliases: [],
      description: 'Sprawdź i zainstaluj aktualizację (wymaga trybu GUI)',
      run: async (ctl) => {
        if (ctl.onUpdateApply) {
          return { text: await ctl.onUpdateApply() };
        }
        return { text: 'Aktualizacja niedostępna — uruchom bota w trybie GUI (bez --no-web).' };
      },
    },
    {
      name: 'restart',
      aliases: ['rs'],
      description: 'Restart bota (odśwież sesję bez kill procesu)',
      run: async (ctl) => {
        ctl.restart();
        return { text: 'Bot restartowany. Ponowna synchronizacja z SE...' };
      },
    },
  ];

  const map = new Map<string, CommandDef>();
  for (const def of defs) {
    map.set(def.name, def);
    for (const alias of def.aliases ?? []) map.set(alias, def);
  }
  return map;
}
