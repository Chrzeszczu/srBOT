# srBOT

> **[English](#english)** | **[Polski](#polski)**

---

<a name="english"></a>

## srBOT — StreamElements Song Request Bot

A standalone song request bot for StreamElements with a built-in web GUI, backup playlist, auto-accept, and history logging. No dashboard required — runs as a lightweight Node.js process with a self-contained HTML interface.

### Features

- **Song Request Queue** — view, add, remove, and skip songs via the web GUI
- **Backup Playlist** — automatically plays from a local playlist file when the queue is empty; supports shuffle and configurable refill
- **Auto-Accept** — optionally accept pending songs automatically (instantly or on a timer)
- **Live Web GUI** — responsive dark/light theme panel with real-time updates via SSE
- **Search & Filter** — client-side search across queue, pending, and backup lists
- **Preview Player** — inline YouTube preview with volume control
- **History Logging** — saves played songs to daily text files
- **Localization** — full Polish / English interface toggle
- **Developer Mode** — advanced command inputs for power users
- **Restart from GUI** — restart the bot directly from the browser

### Installation

```bash
git clone https://github.com/Chrzeszczu/srBOT.git
cd srBOT
npm install
```

### Configuration

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Fill in your StreamElements credentials:
   - `SE_CHANNEL_ID` — your 24-character hex channel ID
   - `SE_JWT` — your StreamElements JWT token (starts with `eyJ...`)
3. Adjust optional settings (backup, auto-accept, history, etc.)

> **Important:** Never commit your `.env` file or share your JWT token.

### Usage

```bash
npm start
```

Then open `http://localhost:8080` in your browser.

### Web GUI

The built-in web interface provides:

- **Now Playing** — current song with skip/play/pause controls and volume slider
- **Queue** — full song request queue with search, preview, and clear
- **Pending** — moderation panel for incoming song requests (accept/decline)
- **Backup** — paginated backup playlist management
- **Log** — live event log with expand, clear, and download
- **Settings** — runtime configuration (no restart needed for most options)

### Project Structure

```
src/
  index.ts              Entry point
  server.ts             Web server + embedded GUI
  config.ts             Environment config loader
  core/
    controller.ts       Bot core logic
    session.ts          Session management
    commands.ts         Console commands
    config.ts           Runtime config (config.json)
  se/
    api.ts              StreamElements REST API
    realtime.ts         StreamElements WebSocket
    types.ts            Shared types
  playlist/
    store.ts            Playlist file store
    titles.ts           YouTube title fetcher
    dupes.ts            Duplicate detection
    state.ts            Cycle state persistence
  service/
    backup.ts           Backup playlist service
    history.ts          Stream history logger
```

### License

MIT

---

<a name="polski"></a>

## srBOT — Bot do obsługi kolejki utworów StreamElements

Samodzielny bot do obsługi kolejki utworów (song request) dla StreamElements z wbudowanym panelem webowym, playlistą backupową, auto-akceptacją i zapisem historii. Nie wymaga dashboardu — działa jako lekki proces Node.js z samodzielnym interfejsem HTML.

### Funkcje

- **Kolejka utworów** — przeglądanie, dodawanie, usuwanie i pomijanie utworów przez panel webowy
- **Playlista backupowa** — automatyczne odtwarzanie z lokalnego pliku playlisty, gdy kolejka jest pusta; wsparcie dla tasowania i uzupełniania
- **Auto-akceptacja** — automatyczna akceptacja utworów z moderacji (natychmiast lub co określony czas)
- **Panel webowy na żywo** — responsywny interfejs w ciemnym/jasnym motywie z aktualizacjami w czasie rzeczywistym (SSE)
- **Wyszukiwanie i filtrowanie** — przeszukiwanie kolejki, oczekujących i listy backupowej
- **Podgląd utworu** — wbudowany player YouTube z regulacją głośności
- **Zapis historii** — zapis odtwarzanych utworów do dziennych plików tekstowych
- **Lokalizacja** — pełna obsługa języka polskiego i angielskiego z przełącznikiem
- **Tryb deweloperski** — zaawansowane pola komend dla zaawansowanych użytkowników
- **Restart z panelu** — restart bota bezpośrednio z przeglądarki

### Instalacja

```bash
git clone https://github.com/Chrzeszczu/srBOT.git
cd srBOT
npm install
```

### Konfiguracja

1. Skopiuj `.env.example` do `.env`:
   ```bash
   cp .env.example .env
   ```
2. Uzupełnij dane dostępowe StreamElements:
   - `SE_CHANNEL_ID` — 24-znakowy hex ID kanału
   - `SE_JWT` — token JWT StreamElements (zaczyna się od `eyJ...`)
3. Dostosuj opcjonalne ustawienia (backup, auto-akceptacja, historia itp.)

> **Ważne:** Nigdy nie publikuj pliku `.env` ani tokena JWT.

### Uruchomienie

```bash
npm start
```

Następnie otwórz `http://localhost:8080` w przeglądarce.

### Panel webowy

Wbudowany interfejs webowy zapewnia:

- **Teraz gra** — bieżący utwór z przyciskami pomijania/odtwarzania/wstrzymywania i suwakiem głośności
- **Kolejka** — pełna kolejka utworów z wyszukiwaniem, podglądem i czyszczeniem
- **Oczekujące** — panel moderacji nadchodzących utworów (akceptacja/odrzucenie)
- **Backup** — zarządzanie playlistą backupową ze stronicowaniem
- **Dziennik** — log zdarzeń na żywo z rozwijaniem, czyszczeniem i pobieraniem
- **Ustawienia** — konfiguracja w czasie rzeczywistym (większość bez restartu)

### Struktura projektu

```
src/
  index.ts              Punkt wejścia
  server.ts             Serwer webowy + wbudowany GUI
  config.ts             Ładowanie konfiguracji z .env
  core/
    controller.ts       Główna logika bota
    session.ts          Zarządzanie sesją
    commands.ts         Komendy konsolowe
    config.ts           Konfiguracja runtime (config.json)
  se/
    api.ts              REST API StreamElements
    realtime.ts         WebSocket StreamElements
    types.ts            Wspólne typy
  playlist/
    store.ts            Sklep pliku playlisty
    titles.ts           Pobieranie tytułów YouTube
    dupes.ts            Wykrywanie duplikatów
    state.ts            Persystencja stanu cyklu
  service/
    backup.ts           Serwis playlisty backupowej
    history.ts          Logger historii streamu
```

### Licencja

MIT
