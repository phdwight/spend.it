# spend.it

A small **Progressive Web App** for tracking personal spending.
Records save to a local **SQLite** database. Runs as a single **Docker** container.

- Add expenses by **amount** + **category** (automatically normalized and
  suggested from existing entries), with optional note.
- Enter past expenses **retroactively** with the date picker.
- See **daily / monthly / yearly** totals, date range filters, and per-category
  breakdowns in both **visual charts** (donut/bars, stacked/line) and
  **statement tables** with CSV export.
- **Installable** PWA with offline app shell — open in a browser, "Install app",
  and your data stays on your machine.

## Stack

- **Backend:** FastAPI · SQLAlchemy 2 · SQLite
- **Frontend:** Vanilla JS · Chart.js · Service Worker + Web App Manifest
- **Container:** Python 3.12-slim, runs as non-root, persists DB to a volume

## Project layout

```
spend.it/
├── Dockerfile
├── docker-compose.yml
├── requirements.txt
└── app/
    ├── main.py          # FastAPI app + routes + static mount
    ├── database.py      # engine / session / Base
    ├── models.py        # Expense ORM model
    ├── schemas.py       # Pydantic request/response models
    ├── repository.py    # data access (single responsibility)
    └── static/
        ├── index.html
        ├── app.js
        ├── styles.css
        ├── manifest.webmanifest
        ├── sw.js
        └── icons/       # SVG, favicon-32, apple-touch-icon, 192/512 + maskable PNGs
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
IMAGE=ghcr.io/<owner>/spend.it:v1.2.3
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

| Variable    | Purpose                                       | Default   |
| ----------- | --------------------------------------------- | --------- |
| `APP_PORT`  | Port the app listens on (host **and** container) | `61700` |
| `HOST_BIND` | Host interface to bind on                     | `0.0.0.0` |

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

## Run locally (no Docker)

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Open http://127.0.0.1:61700. The SQLite file is created at `data/spendit.db`.

## Tests and lint

Install dev dependencies, then run pytest and flake8:

```bash
pip install -r requirements-dev.txt
python -m pytest -q
python -m flake8 app tests
```

flake8 is configured in [`.flake8`](.flake8) (max line length `100`, E203/W503
ignored). Both commands must be clean before opening a PR.

## API

| Method | Path                          | Description                            |
| ------ | ----------------------------- | -------------------------------------- |
| POST   | `/api/expenses`               | Create an expense (date optional)      |
| GET    | `/api/expenses`               | List expenses (filters: `start`, `end`, `limit`) |
| DELETE | `/api/expenses/{id}`          | Delete an expense                      |
| GET    | `/api/categories`             | List existing normalized expense categories |
| GET    | `/api/reports/summary`        | Totals & counts by category + period (`period=daily\|monthly\|yearly`, optional `start`, `end`) |
| GET    | `/api/health`                 | Health check                           |

Interactive docs: http://localhost:61700/docs

## Install as a PWA

1. Open the site in Chrome / Edge / Safari (over HTTPS, or `localhost`).
2. Tap the **Install** button in the header (or the browser's **Install app** /
   iOS **Share → Add to Home Screen** option).
3. Launch from your home screen or app launcher — app shortcuts jump directly to
   **Add spending** (`/?action=add`) or **View reports** (`/?view=reports`).
4. The app shell works offline with full PNG, maskable, and Apple Touch icons,
   prompts before applying service-worker updates, and queues new expenses in
   `localStorage` while offline — automatically syncing them when reconnected.

## Notes

- This is a single-user, local-first app. There is no auth — don't expose it
  to the public internet without putting it behind a reverse proxy + auth.
- Currency is rendered as a plain decimal so it works for any locale; change
  the `Intl.NumberFormat` options in `app/static/app.js` if you want a symbol.
