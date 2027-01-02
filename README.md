# spend.it

A small **Progressive Web App** for tracking personal spending.
Records save to a local **SQLite** database. Runs as a single **Docker** container.

- Add expenses by **amount** + **category** (automatically normalized and
  suggested from existing entries), with optional note and photo.
- Enter past expenses **retroactively** with the date picker.
- See **daily / monthly / yearly** totals, date range filters, and per-category
  breakdowns in both **visual charts** (donut/bars, stacked/line) and
  **statement tables** with CSV export. Daily shows the days of one month and
  Monthly the months of one year — the current ones by default, with a picker
  to go back.
- **Installable, offline-capable PWA** — the app starts with no network, shows
  the data it last loaded, and queues new entries until the server is reachable
  again. Nothing is loaded from third-party servers.

## Stack

- **Backend:** FastAPI · SQLAlchemy 2 · SQLite
- **Frontend:** Vanilla JS · Chart.js (vendored) · Service Worker + Web App Manifest
- **Container:** Python 3.12-slim, runs as non-root, persists DB to a volume

## Project layout

```
spend.it/
├── Dockerfile
├── docker-compose.yml
├── .env.example             # APP_PORT / HOST_BIND / IMAGE template
├── requirements.txt         # runtime dependencies
├── requirements-dev.txt     # pytest, flake8
├── app/
│   ├── main.py              # FastAPI app, routes, static + service worker serving
│   ├── database.py          # engine / session / Base / additive migrations
│   ├── models.py            # Expense ORM model
│   ├── schemas.py           # Pydantic request/response models
│   ├── repository.py        # data access (single responsibility)
│   └── static/
│       ├── index.html
│       ├── app.js
│       ├── styles.css
│       ├── manifest.webmanifest
│       ├── sw.js
│       ├── vendor/          # chart.umd.js (Chart.js 4.4.4, MIT)
│       ├── icons/           # SVG, favicon-32, apple-touch-icon, 192/512 + maskable PNGs
│       └── screenshots/     # install-dialog screenshots referenced by the manifest
└── tests/                   # pytest: API, repository, static/PWA shell
```

The architecture follows a thin-route + repository pattern:

- **Routes** (`main.py`) only validate input and shape responses.
- **Repository** (`repository.py`) owns all DB access — queries, aggregations.
- **Schemas** (`schemas.py`) decouple wire format from ORM models.

This keeps things SOLID without dragging in a DI framework or extra layers
(YAGNI). Aggregations are computed in SQL for simplicity and speed (DRY: one
formula per period in one map).

## Run with Docker

```bash
docker compose up -d --build
```

Then open http://localhost:61700.

The SQLite file lives in the named volume `spendit-data` (mounted at `/data`
inside the container), so your records survive container rebuilds.

### Pull the prebuilt image (recommended for deploys)

Every push to `main` and every `v*.*.*` tag publishes a multi-arch
(`linux/amd64`, `linux/arm64`) image to GitHub Container Registry via
[`.github/workflows/docker.yml`](.github/workflows/docker.yml):

```
ghcr.io/<owner>/spend.it:latest
ghcr.io/<owner>/spend.it:<semver>     # for tagged releases
ghcr.io/<owner>/spend.it:sha-<short>  # immutable per commit
```

The compose file pulls that image by default. To deploy on another machine:

```bash
git clone <repo> && cd spend.it
cp .env.example .env                  # optional — defaults are sane
docker compose pull                   # grab the latest image
docker compose up -d
```

To pin to a specific version, set `IMAGE` in `.env`:

```bash
IMAGE=ghcr.io/<owner>/spend.it:1.2.3
```

If the image is private, log in once on the host:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
```

### Change the port

The port is controlled by **one variable** in `.env` — change it there and
both the host mapping *and* the container's listener follow. Nothing else
needs to be edited.

```bash
cp .env.example .env          # one-time setup
# edit .env and set:
APP_PORT=9000
docker compose up -d
```

Then browse to `http://localhost:9000`.

| Variable    | Purpose                                          | Default   |
| ----------- | ------------------------------------------------ | --------- |
| `APP_PORT`  | Port the app listens on (host **and** container) | `61700`   |
| `HOST_BIND` | Host interface to bind on                        | `0.0.0.0` |
| `IMAGE`     | Image reference compose runs                     | `ghcr.io/phdwight/spend.it:latest` |

For a one-off run without editing `.env`:

```bash
APP_PORT=9000 docker compose up -d
```

To expose the app only to the local machine (e.g. when fronting it with a
reverse proxy), set `HOST_BIND=127.0.0.1` in `.env`.

To stop:

```bash
docker compose down
```

To wipe data:

```bash
docker compose down -v
```

### Serve it over HTTPS (needed to install it on a phone)

Browsers only allow service workers — and therefore installing and offline
use — on a **secure origin**: `https://…` or `localhost`. Opening
`http://192.168.x.x:61700` from a phone works as a plain web page, but it
cannot be installed and will not work offline.

Put any TLS-terminating reverse proxy in front and set `HOST_BIND=127.0.0.1`
so the app is reachable only through it. A minimal
[Caddy](https://caddyserver.com) config, with a hostname that resolves to your
server:

```
spend.example.com {
    reverse_proxy 127.0.0.1:61700
}
```

A private overlay network that issues certificates (for example Tailscale's
`tailscale serve`) works equally well and keeps the app off the public
internet. Whatever you choose, add authentication at the proxy if anyone else
can reach it: spend.it has no login of its own. When a proxy login expires
while the installed app is open, the app keeps new entries queued and shows a
**Sign in** button that reloads through the proxy.

## Run locally (no Docker)

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --port 61700
```

Open http://127.0.0.1:61700. The SQLite file is created at `data/spendit.db`
(override with `SPENDIT_DB_PATH`).

## Tests and lint

Install dev dependencies, then run pytest and flake8:

```bash
pip install -r requirements-dev.txt
python -m pytest -q
python -m flake8 app tests
node --check app/static/app.js && node --check app/static/sw.js
```

flake8 is configured in [`.flake8`](.flake8) (max line length `100`, E203/W503
ignored). The frontend has no build step, so `node --check` is the only
JavaScript gate; CI runs all of the above. Everything must be clean before
opening a PR.

## API

| Method | Path                   | Description |
| ------ | ---------------------- | ----------- |
| POST   | `/api/expenses`        | Create an expense. Body: `amount` (> 0, finite), `category`, optional `note`, `photo` (base64 JPEG/PNG/WebP/GIF data URL), `spent_at` (defaults to today), `client_id`. |
| GET    | `/api/expenses`        | List expenses, newest first. Filters: `start`, `end`; paging: `limit` (1–1000, default 200), `offset`. The `X-Total-Count` response header carries the total for the same filters. |
| DELETE | `/api/expenses/{id}`   | Delete an expense |
| GET    | `/api/categories`      | List existing normalized expense categories, most used first |
| GET    | `/api/reports/summary` | Totals & counts by category + period (`period=daily\|monthly\|yearly`, optional `start`, `end`, `today`, `month`, `year`) |
| GET    | `/api/health`          | Health check |

Interactive docs: http://localhost:61700/docs

Details worth knowing:

- **Idempotent creates.** `client_id` is an optional key (8–64 characters from
  `A-Z a-z 0-9 _ -`) chosen by the client. The first request with a given key
  returns `201`; sending it again returns `200` with the original expense and
  stores nothing. The app sends one with every save, so a retry after a dropped
  connection never produces a duplicate.
- **What a report covers.** With no `start`/`end`, the trend series covers
  all data unless it is limited to one window:
  - `period=daily&month=YYYY-MM` returns the days of that month.
  - `period=monthly&year=YYYY` returns the months of that year.

  The app asks for one whenever it shows a Daily or Monthly report (the
  current month or year unless another is picked). "All time" and the copy it
  keeps for offline use leave it out. The headline total and category breakdown
  cover the *current* day, month or year. A month or year that does not
  contain it has no current one, so there they cover that whole month or year.
  When the trend is limited, `previous_period` is the last day or month with
  spending before it, for "vs previous" comparisons. An explicit `start`/`end`
  overrides all of this and applies to both the trend and the headline.
- **The caller's date.** "Current" is the server's date unless the caller
  passes `today=YYYY-MM-DD` — the container runs in UTC, so the app always
  sends the device's local date.
- **Validation errors** return `422` with `type`, `loc` and `msg` per problem.
  The rejected value is never echoed back.

## Install as a PWA

1. Open the site in Chrome / Edge / Safari over **HTTPS or `localhost`** (see
   [Serve it over HTTPS](#serve-it-over-https-needed-to-install-it-on-a-phone)).
2. Tap the **Install** button in the header (or the browser's **Install app** /
   iOS **Share → Add to Home Screen** option).
3. Launch from your home screen or app launcher — app shortcuts jump directly to
   **Add spending** (`/?action=add`) or **View reports** (`/?view=reports`).

What you get once installed:

- **Starts offline.** The whole app shell, including the charting library, is
  precached by the service worker. Nothing is fetched from a CDN.
- **Read offline.** The first page of transactions and the daily, monthly and
  yearly reports are kept from the last successful load and shown (with a
  "showing data saved …" notice) whenever the server cannot be reached. That
  covers the current month and year and recent earlier ones (about the last
  120 days with spending for Daily). Photos, older history and custom date
  ranges are not kept offline.
- **Write offline.** New expenses are queued on the device, marked *Pending
  sync*, and sent automatically when the app is open and back online. The app
  icon shows a badge with the number waiting where the platform supports it.
  Deleting entries needs a connection.
- **Updates itself.** A new version is detected on launch and when the app
  returns to the foreground; a banner offers **Reload** so a session is never
  switched to new code mid-use.
- **Private.** Expense data is never written to the service worker's cache.
  The queue and the offline copy live in the browser's `localStorage` for that
  origin; clearing site data removes them (and any unsent entries).

## Notes

- This is a single-user, local-first app. There is no auth — don't expose it
  to the public internet without putting it behind a reverse proxy + auth.
- Amounts are shown as plain decimals labelled `PHP`. To change the label, edit
  `CURRENCY_CODE` in `app/static/app.js`; number formatting follows the
  device's locale.
- Chart.js is vendored at `app/static/vendor/chart.umd.js`. To upgrade it,
  replace that file with `dist/chart.umd.js` from the new `chart.js` npm
  release and delete its trailing `//# sourceMappingURL=` line.
