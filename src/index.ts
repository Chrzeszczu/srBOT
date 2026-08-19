import { loadConfig, type Config } from './config.js';
import { CfgConfig, defaultConfigPath } from './core/config.js';
import { Session } from './core/session.js';
import { ConsoleUI } from './core/console.js';
import { AppServer } from './server.js';

const args = process.argv.slice(2);

const envConfig = loadConfig();
const cfg = new CfgConfig(process.env.SRBOT_CONFIG_PATH || defaultConfigPath(), envConfig);

let noWeb = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--no-web') {
    noWeb = true;
  } else if (a === '--port') {
    const n = Number.parseInt(args[++i] ?? '', 10);
    if (Number.isInteger(n) && n > 0 && n < 65536) cfg.update({ port: n });
  } else if (a === '--password') {
    cfg.update({ password: args[++i] ?? '' });
  } else {
    console.log(`Nieznany argument: ${a}.`);
  }
}

// Skuteczna konfiguracja = config.json (jeśli istnieje) nadpisywany wartościami z .env.
const effective: Config = {
  channelId: cfg.config.channelId,
  jwt: cfg.config.jwt,
  backupEnabled: cfg.config.backupEnabled,
  backupShuffle: cfg.config.backupShuffle,
  backupPollIntervalMs: cfg.config.backupPollIntervalMs,
  backupMinQueueSize: cfg.config.backupMinQueueSize,
  autoAcceptEnabled: cfg.config.autoAcceptEnabled,
  autoAcceptIntervalMin: cfg.config.autoAcceptIntervalMin,
  titleThrottleMs: cfg.config.titleThrottleMs,
  pageSizeDefault: cfg.config.pageSizeDefault,
  historyEnabled: cfg.config.historyEnabled,
  historyDir: cfg.config.historyDir,
  playlistPath: cfg.config.playlistPath,
  statePath: cfg.config.statePath,
};

const session = new Session(effective);
session.ctl.persistRuntime = (patch) => {
  cfg.update(patch);
};
let server: AppServer | null = null;

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nZamykam srBOT...');
  session.stop();
  if (server) {
    void server.stop().then(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

const consoleUI = new ConsoleUI(session, shutdown);
consoleUI; // zachowanie referencji (słuchacze sesji)

if (!noWeb) {
  server = new AppServer(cfg, session);
  session.ctl.onUpdateCheck = async () => { await server!.checkForUpdate(); return 'Sprawdzam aktualizacje...'; };
  session.ctl.onUpdateApply = () => server!.applyUpdate();
  void server.start();
}

session.start();
