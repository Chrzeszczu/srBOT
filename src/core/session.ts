import { EventEmitter } from 'node:events';
import type { Config } from '../config.js';
import { Controller } from './controller.js';
import { buildRegistry, type CommandDef, type ConfirmAction, type CmdResult } from './commands.js';

export type OutputKind = 'log' | 'result' | 'confirm' | 'error' | 'system';

export interface OutputMessage {
  kind: OutputKind;
  text: string;
  at: Date;
  confirmId?: string;
}

const CONFIRM_TIMEOUT_MS = 120_000;

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Warstwa wspólna dla wszystkich frontendów (konsola, web GUI, ewentualny Discord).
 * Wykonuje komendy z rejestru, obsługuje potwierdzenia, rozgłasza logi i wyniki jako "output".
 * Emituje: "output" (OutputMessage) oraz "exit" (życzenie zamknięcia bota).
 */
export class Session extends EventEmitter {
  readonly ctl: Controller;
  private readonly registry: Map<string, CommandDef>;
  private pending: { id: string; confirm: ConfirmAction; timer: NodeJS.Timeout } | null = null;

  constructor(readonly config: Config) {
    super();
    this.ctl = new Controller(config);
    this.registry = buildRegistry();
    this.ctl.on('log', (line: string) => this.output('log', line));
  }

  private output(kind: OutputKind, text: string, confirmId?: string): OutputMessage {
    const msg: OutputMessage = { kind, text, at: new Date(), confirmId };
    this.emit('output', msg);
    return msg;
  }

  start(): void {
    this.ctl.start();
  }

  /** Rozgłoś dowolny tekst jako "output" (używane przez frontendy, np. po zapisie konfiguracji). */
  announce(text: string, kind: OutputKind = 'log'): void {
    this.output(kind, text);
  }

  stop(): void {
    if (this.pending) this.clearPending();
    this.ctl.stop();
  }

  restart(): void {
    if (this.pending) this.clearPending();
    this.ctl.restart();
  }

  get status(): { connected: boolean } {
    return { connected: this.ctl.connected };
  }

  /** Nazwy komend + aliasy - do autouzupełniania w konsoli. */
  get commands(): string[] {
    return [...this.registry.keys()].concat(['exit']);
  }

  /**
   * Wykonuje linię komendy (np. "queue", "backup list 2", "t" jako odpowiedź na potwierdzenie).
   * Zwraca wynik oraz rozgłasza go zdarzeniem "output".
   */
  async execute(raw: string): Promise<OutputMessage> {
    const line = raw.trim();
    if (!line) return this.output('result', '');

    // Obsługa odpowiedzi na wiszące potwierdzenie (t/n), jeśli wpisano tylko to.
    if (this.pending) {
      if (/^(t|tak|yes|y|1|ok|true)$/i.test(line)) {
        const p = this.pending;
        this.clearPending();
        try {
          const text = await p.confirm.run();
          return this.output('result', text);
        } catch (err) {
          return this.output('error', `Nie udało się: ${errText(err)}`);
        }
      }
      if (/^(n|nie|no|0|false|cancel|anuluj)$/i.test(line)) {
        this.clearPending();
        return this.output('result', 'Anulowano.');
      }
    }

    const [cmdRaw, ...args] = line.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();

    if (cmd === 'exit' || cmd === 'quit') {
      this.output('result', 'Zamykam bota...');
      this.emit('exit');
      return this.output('system', '');
    }

    const def = this.registry.get(cmd);
    if (!def) return this.output('error', `Nieznana komenda: ${cmd}. Wpisz "help".`);

    try {
      const res: CmdResult = await def.run(this.ctl, args);
      if (res.confirm) {
        this.setPending(res.confirm);
        return this.output('confirm', res.text, res.confirm.id);
      }
      return this.output('result', res.text);
    } catch (err) {
      return this.output('error', errText(err));
    }
  }

  /** Potwierdzenie wywołane z GUI (bez wpisywania "tak"/"nie"). */
  async confirm(id: string, answer: boolean): Promise<OutputMessage> {
    if (!this.pending || this.pending.id !== id) {
      return this.output('error', 'Brak aktywnego potwierdzenia (może wygasło).');
    }
    const p = this.pending;
    this.clearPending();
    if (!answer) return this.output('result', 'Anulowano.');
    try {
      const text = await p.confirm.run();
      return this.output('result', text);
    } catch (err) {
      return this.output('error', `Nie udało się: ${errText(err)}`);
    }
  }

  private setPending(confirm: ConfirmAction): void {
    this.clearPending();
    this.pending = {
      id: confirm.id,
      confirm,
      timer: setTimeout(() => {
        if (this.pending) this.output('result', 'Potwierdzenie wygasło (limit czasu).');
        this.clearPending();
      }, CONFIRM_TIMEOUT_MS),
    };
  }

  private clearPending(): void {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending = null;
    }
  }
}
