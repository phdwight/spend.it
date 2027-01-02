"""FastAPI application entry point."""
from __future__ import annotations

import hashlib
from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi import Path as PathParam
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session

from app import repository
from app.database import get_session, init_db
from app.schemas import ExpenseCreate, ExpenseRead, SummaryReport

STATIC_DIR = Path(__file__).parent / "static"

# Largest value SQLite's INTEGER holds. Integers from the URL are capped to it
# so an absurd one is a 422, not an OverflowError (500) inside the driver.
_SQLITE_MAX_INT = 2**63 - 1

# Placeholder in sw.js that is swapped for the shell content hash when served.
SHELL_VERSION_TOKEN = "__SHELL_VERSION__"

# The shell only ever loads same-origin assets; photos are data: URLs and the
# lightbox uses nothing else. Applied to the HTML document only, so the
# interactive API docs at /docs keep working.
_SHELL_HEADERS = {
    "Cache-Control": "no-cache",
    "Content-Security-Policy": (
        "default-src 'self'; img-src 'self' data:; object-src 'none'; "
        "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    ),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
}


def shell_version() -> str:
    """Content hash of every static asset and of the shell's response headers.

    The service worker's cache name is derived from this, so any change to the
    shell produces a byte-different ``/sw.js`` and browsers pick up the update
    without anyone remembering to bump a version number.
    """
    digest = hashlib.sha256()
    # The cached shell keeps the headers it was precached with, so a header
    # change has to invalidate the cache just like a file change does.
    digest.update(repr(sorted(_SHELL_HEADERS.items())).encode())
    for path in sorted(STATIC_DIR.rglob("*")):
        if path.is_file():
            digest.update(path.relative_to(STATIC_DIR).as_posix().encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(title="spend.it", version="1.3.0", lifespan=lifespan)


@app.exception_handler(RequestValidationError)
async def validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
    # FastAPI's default handler echoes the rejected input. That turns a
    # non-finite amount into a 500 (inf/NaN are not valid JSON) and sends a
    # rejected photo straight back, so report only what was wrong and where.
    detail = [
        {"type": err["type"], "loc": list(err["loc"]), "msg": err["msg"]}
        for err in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": detail})


# ---------- API ----------


@app.post(
    "/api/expenses",
    response_model=ExpenseRead,
    status_code=status.HTTP_201_CREATED,
)
def create_expense(
    payload: ExpenseCreate,
    response: Response,
    session: Session = Depends(get_session),
) -> ExpenseRead:
    expense, created = repository.create_expense(session, payload)
    if not created:
        # Replay of an already-stored client_id: same body, but nothing was created.
        response.status_code = status.HTTP_200_OK
    return ExpenseRead.model_validate(expense)


@app.get("/api/expenses", response_model=list[ExpenseRead])
def list_expenses(
    response: Response,
    start: date | None = Query(default=None),
    end: date | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0, le=_SQLITE_MAX_INT),
    session: Session = Depends(get_session),
) -> list[ExpenseRead]:
    rows = repository.list_expenses(
        session, start=start, end=end, limit=limit, offset=offset
    )
    # Total for the same filters, so clients can page without fetching every row.
    response.headers["X-Total-Count"] = str(
        repository.count_expenses(session, start=start, end=end)
    )
    return [ExpenseRead.model_validate(r) for r in rows]


@app.delete("/api/expenses/{expense_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_expense(
    expense_id: int = PathParam(ge=1, le=_SQLITE_MAX_INT),
    session: Session = Depends(get_session),
) -> None:
    if not repository.delete_expense(session, expense_id):
        raise HTTPException(status_code=404, detail="Expense not found")


@app.get("/api/categories", response_model=list[str])
def list_categories(session: Session = Depends(get_session)) -> list[str]:
    return repository.list_categories(session)


@app.get("/api/reports/summary", response_model=SummaryReport)
def summary(
    period: Literal["daily", "monthly", "yearly"] = "daily",
    start: date | None = Query(default=None),
    end: date | None = Query(default=None),
    today: date | None = Query(
        default=None,
        description=(
            "The caller's local date. Defines the current period when no "
            "explicit range is given; defaults to the server's date."
        ),
    ),
    month: str | None = Query(
        default=None,
        # Years 0001-9999, like `year` (no lookahead in this regex dialect).
        pattern=r"^(\d{3}[1-9]|\d{2}[1-9]\d|\d[1-9]\d{2}|[1-9]\d{3})-(0[1-9]|1[0-2])$",
        description=(
            "Limit the daily report to the days of this month (YYYY-MM). "
            "Ignored for other periods and when a range is given."
        ),
    ),
    year: int | None = Query(
        default=None,
        ge=1,
        le=9999,
        description=(
            "Limit the monthly report to the months of this year. "
            "Ignored for other periods and when a range is given."
        ),
    ),
    session: Session = Depends(get_session),
) -> SummaryReport:
    # When no explicit range is given, scope the category breakdown and the
    # headline total to the *current* period (today / this month / this year)
    # so they adjust as the user toggles. "Current" follows the caller's date
    # when supplied, because the server usually runs in UTC.
    #
    # The trend spans the full dataset unless the caller limits it: `month`
    # gives the daily report for the days of one month, `year` the monthly
    # report for the months of one year. The app sends one for every Daily or
    # Monthly report it shows (the current month or year unless another is
    # picked) and none for the copy it keeps for offline use; leaving them
    # optional also keeps the answer unchanged for callers that predate them.
    # For a month or year that does not contain the current period, the
    # headline covers that whole month or year. An explicit range overrides
    # all of this and applies to both.
    if start is not None or end is not None:
        trend_start, trend_end = cat_start, cat_end = start, end
    else:
        (trend_start, trend_end), (cat_start, cat_end) = repository.report_windows(
            period, today, month, year
        )

    # Only a month or year picked through `month` / `year` has a "bucket
    # before it" worth reporting; an explicit range is not one of those.
    windowed = start is None and end is None and trend_start is not None
    return SummaryReport(
        period=period,
        by_category=repository.totals_by_category(session, cat_start, cat_end),
        by_period=repository.totals_by_period(session, period, trend_start, trend_end),
        by_period_category=repository.totals_by_period_and_category(
            session, period, trend_start, trend_end
        ),
        grand_total=repository.grand_total(session, cat_start, cat_end),
        previous_period=(
            repository.last_period_before(session, period, trend_start) if windowed else None
        ),
    )


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


# ---------- Static / PWA ----------


class RevalidatedStaticFiles(StaticFiles):
    """Static files the browser must revalidate (cheap ETag check) before reuse.

    Without this, heuristic HTTP caching can pair a fresh index.html with a
    stale app.js after an upgrade in browsers that have no service worker.
    """

    def file_response(self, *args, **kwargs) -> Response:
        response = super().file_response(*args, **kwargs)
        response.headers.setdefault("Cache-Control", "no-cache")
        return response


# Serve the SPA shell at root and the service worker at a stable URL.
@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html", headers=_SHELL_HEADERS)


@app.get("/sw.js", include_in_schema=False)
def service_worker() -> Response:
    source = (STATIC_DIR / "sw.js").read_text(encoding="utf-8")
    return Response(
        content=source.replace(SHELL_VERSION_TOKEN, shell_version()),
        media_type="application/javascript",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Service-Worker-Allowed": "/",
        },
    )


@app.get("/manifest.webmanifest", include_in_schema=False)
def manifest() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "manifest.webmanifest",
        media_type="application/manifest+json",
    )


@app.get("/apple-touch-icon.png", include_in_schema=False)
def apple_touch_icon() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "icons" / "apple-touch-icon.png",
        media_type="image/png",
    )


app.mount("/static", RevalidatedStaticFiles(directory=STATIC_DIR), name="static")
