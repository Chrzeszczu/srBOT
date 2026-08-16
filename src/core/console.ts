import { createInterface, type Interface } from 'node:readline';
import type { Session, OutputMessage } from './session.js';

const PROMPT = 'sr> ';

/**
 * Konsola TUI: linia komend + hotkeye (j/k - strony, PgUp/PgDn - strony,
 * Ctrl+R status, Ctrl+O backup, Ctrl+S shuffle, Ctrl+L/C czyszczenie).
 * Wszystko współdzieli z GUI przez Session (ten sam stan, te same komendy).
 */
export class ConsoleUI {
  private rl: Interface;
  private done = false;
  private lastLine: { text: string; at: number } | null = null;

  constructor(
    private readonly session: Session,
    private readonly onExit: () => void,
  ) {
    this.rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY),
      completer: this.complete.bind(this),
    });
    this.rl.setPrompt(PROMPT);

    this.session.on('output', (msg: OutputMessage) => this.onOutput(msg));
    this.session.on('exit', () => this.shutdown());

    this.rl.on('line', (line) => {
      // Po zamknięciu readline (np. EOF na stdin w trybie piped) nie reagujemy
      // na zaległe linie - inaczej prompt() rzuciłby ERR_USE_AFTER_CLOSE.
      if (this.done) return;
      const now = Date.now();
      // Zabezpieczenie przed podwójnym Enterem / klejącym klawiszem: to samo polecenie
      // wysłane ponownie w ciągu 600ms jest ignorowane.
      if (this.lastLine && line === this.lastLine.text && now - this.lastLine.at < 600) {
        this.lastLine = { text: line, at: now };
        this.rl.prompt();
        return;
      }
      this.lastLine = { text: line, at: now };
      void this.session.execute(line);
      // "exit"/"quit" zamyka readline synchronicznie w trakcie execute() - nie wołaj prompt().
      if (!this.done) this.rl.prompt();
    });
    this.rl.on('close', () => this.shutdown());
    this.rl.on('SIGINT', () => this.shutdown());

    this.setupHotkeys();
    this.rl.prompt();
  }

  private complete(line: string): [string[], string] {
    const cmds = this.session.commands;
    const hits = cmds.filter((c) => c.startsWith(line.toLowerCase()));
    if (hits.length === 1) return [[hits[0] + ' '], hits[0]];
    return [hits.length > 0 ? hits : cmds, line];
  }

  private setupHotkeys(): void {
    process.stdin.on('keypress', (str: string | undefined, key) => {
      if (!key || this.done) return;
      const name = key.name;
      const line = this.rl.line;

      // Strony playlisty: j/k (gdy wpisano tylko ten znak) oraz PgUp/PgDn.
      if (line === 'j' && name === 'j' && str === 'j') {
        this.killLine();
        void this.session.execute('backup list next');
        return;
      }
      if (line === 'k' && name === 'k' && str === 'k') {
        this.killLine();
        void this.session.execute('backup list prev');
        return;
      }
      if (line === 'c' && name === 'c' && str === 'c') {
        this.killLine();
        this.clearScreen();
        return;
      }
      if (line === '?' && name === 'questionmark' && str === '?') {
        this.killLine();
        void this.session.execute('help');
        return;
      }

      if (str === undefined) {
        if (name === 'pageup') {
          void this.session.execute('backup list prev');
          return;
        }
        if (name === 'pagedown') {
          void this.session.execute('backup list next');
          return;
        }
        if (key.ctrl && name === 'r') {
          void this.session.execute('status');
          return;
        }
        if (key.ctrl && name === 'o') {
          void this.session.execute('backup ' + (this.session.ctl.backup.isEnabled ? 'off' : 'on'));
          return;
        }
        if (key.ctrl && name === 's') {
          void this.session.execute('backup shuffle ' + (this.session.ctl.playlist.shuffle ? 'off' : 'on'));
          return;
        }
        if (key.ctrl && name === 'l') {
          this.clearScreen();
          return;
        }
      }
    });
  }

  private killLine(): void {
    // Readline ma aktualizować swój stan po "kill line" (Ctrl+U = \u0015).
    this.rl.write('\u0015');
  }

  private clearScreen(): void {
    process.stdout.write('\x1b[2J\x1b[H');
    this.rl.setPrompt(PROMPT);
    this.rl.prompt(true);
  }

  private onOutput(msg: OutputMessage): void {
    if (this.done) return;
    const hasInput = this.rl.line.length > 0;
    if (hasInput) process.stdout.write('\r\x1b[2K');

    if (msg.text) {
      const stamp = msg.at.toLocaleTimeString('pl-PL');
      const tag = msg.kind === 'error' ? 'BŁĄD' : msg.kind === 'result' ? 'OK' : msg.kind === 'confirm' ? '?CONFIRM' : '';
      const suffix = msg.kind === 'confirm' ? ' [t/n]' : '';
      const prefix = tag ? `[${stamp} ${tag}] ` : `[${stamp}] `;
      process.stdout.write(`${prefix}${msg.text}${suffix}\n`);
    }

    if (hasInput) {
      this.rl.setPrompt(PROMPT);
      this.rl.prompt(true);
    } else {
      this.rl.prompt();
    }
  }

  private shutdown(): void {
    if (this.done) return;
    this.done = true;
    this.session.removeAllListeners('output');
    this.rl.close();
    process.stdout.write('\n');
    this.onExit();
  }
}
