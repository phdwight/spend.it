"""Data access layer for expenses (Single Responsibility: persistence)."""
from __future__ import annotations

from calendar import monthrange
from datetime import date

from sqlalchemy import Select, delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import Expense
from app.schemas import (
    CategoryTotal,
    ExpenseCreate,
    PeriodCategoryTotal,
    PeriodTotal,
    normalize_category,
)

# SQLite strftime format strings keyed by reporting period.
_PERIOD_FORMATS: dict[str, str] = {
    "daily": "%Y-%m-%d",
    "monthly": "%Y-%m",
    "yearly": "%Y",
}


def current_period_range(period: str, today: date | None = None) -> tuple[date, date]:
    """Return the inclusive (start, end) date window for the *current* period."""
    today = today or date.today()
    if period == "daily":
        return today, today
    if period == "monthly":
        last_day = monthrange(today.year, today.month)[1]
        return today.replace(day=1), today.replace(day=last_day)
    if period == "yearly":
        return date(today.year, 1, 1), date(today.year, 12, 31)
    raise ValueError(f"Unsupported period '{period}'")


def report_windows(
    period: str,
    today: date | None = None,
    month: str | None = None,
    year: int | None = None,
) -> tuple[tuple[date | None, date | None], tuple[date, date]]:
    """Date windows for a report with no explicit range: ``(trend, headline)``.

    The trend is unbounded unless the caller asks for one window of it: the
    daily report can be limited to the days of ``month`` ("YYYY-MM") and the
    monthly report to the months of ``year``. Each applies to its own period
    only.

    The headline (total and category breakdown) is the current period — today,
    this month, this year — whenever it falls inside the trend. A month or
    year that does not contain it has no "current" period, so there the
    headline covers that whole month or year.
    """
    today = today or date.today()
    current = current_period_range(period, today)
    if period == "daily" and month:
        month_year, month_number = (int(part) for part in month.split("-"))
        trend = current_period_range("monthly", date(month_year, month_number, 1))
    elif period == "monthly" and year:
        trend = current_period_range("yearly", date(year, 1, 1))
    else:
        return (None, None), current
    headline = current if trend[0] <= today <= trend[1] else trend
    return trend, headline


def _in_range(stmt: Select, start: date | None, end: date | None) -> Select:
    """Restrict a statement to the inclusive ``spent_at`` window."""
    if start is not None:
        stmt = stmt.where(Expense.spent_at >= start)
    if end is not None:
        stmt = stmt.where(Expense.spent_at <= end)
    return stmt


def _find_by_client_id(session: Session, client_id: str) -> Expense | None:
    return session.scalar(select(Expense).where(Expense.client_id == client_id))


def create_expense(session: Session, data: ExpenseCreate) -> tuple[Expense, bool]:
    """Insert an expense and return ``(expense, created)``.

    A ``client_id`` that was already stored returns the original row with
    ``created=False`` so a retried request never inserts a duplicate.
    """
    if data.client_id:
        existing = _find_by_client_id(session, data.client_id)
        if existing is not None:
            return existing, False

    expense = Expense(
        amount=data.amount,
        category=normalize_category(data.category),
        note=(data.note or "").strip() or None,
        photo=data.photo or None,
        spent_at=data.spent_at or date.today(),
        client_id=data.client_id,
    )
    session.add(expense)
    try:
        session.commit()
    except IntegrityError:
        # Two requests with the same client_id raced; the other one won.
        session.rollback()
        existing = _find_by_client_id(session, data.client_id) if data.client_id else None
        if existing is None:
            raise
        return existing, False
    session.refresh(expense)
    return expense, True


def list_expenses(
    session: Session,
    start: date | None = None,
    end: date | None = None,
    limit: int = 200,
    offset: int = 0,
) -> list[Expense]:
    stmt = _in_range(select(Expense), start, end)
    stmt = stmt.order_by(Expense.spent_at.desc(), Expense.id.desc()).limit(limit).offset(offset)
    return list(session.scalars(stmt).all())


def count_expenses(
    session: Session, start: date | None = None, end: date | None = None
) -> int:
    """Number of expenses in the window, ignoring any list pagination."""
    stmt = _in_range(select(func.count(Expense.id)), start, end)
    return int(session.scalar(stmt) or 0)


def list_categories(session: Session) -> list[str]:
    """Return distinct normalized categories ordered by usage frequency, then name."""
    norm_key = func.lower(func.trim(Expense.category))
    stmt = (
        select(norm_key)
        .group_by(norm_key)
        .order_by(func.count(Expense.id).desc(), norm_key.asc())
    )
    return [
        normalize_category(row[0])
        for row in session.execute(stmt)
        if row[0] and row[0].strip()
    ]


def delete_expense(session: Session, expense_id: int) -> bool:
    result = session.execute(delete(Expense).where(Expense.id == expense_id))
    session.commit()
    return result.rowcount > 0


def totals_by_category(
    session: Session, start: date | None = None, end: date | None = None
) -> list[CategoryTotal]:
    norm_key = func.lower(func.trim(Expense.category))
    stmt = select(norm_key, func.sum(Expense.amount), func.count(Expense.id))
    stmt = _in_range(stmt, start, end)
    stmt = stmt.group_by(norm_key).order_by(func.sum(Expense.amount).desc(), norm_key.asc())
    return [
        CategoryTotal(
            category=normalize_category(row[0]),
            total=float(row[1]),
            count=int(row[2]),
        )
        for row in session.execute(stmt)
        if row[0] and row[0].strip()
    ]


def totals_by_period(
    session: Session,
    period: str,
    start: date | None = None,
    end: date | None = None,
) -> list[PeriodTotal]:
    if period not in _PERIOD_FORMATS:
        raise ValueError(f"Unsupported period '{period}'")

    bucket = func.strftime(_PERIOD_FORMATS[period], Expense.spent_at).label("bucket")
    stmt = select(bucket, func.sum(Expense.amount), func.count(Expense.id))
    stmt = _in_range(stmt, start, end)
    stmt = stmt.group_by(bucket).order_by(bucket)
    return [
        PeriodTotal(period=row[0], total=float(row[1]), count=int(row[2]))
        for row in session.execute(stmt)
    ]


def last_period_before(session: Session, period: str, before: date) -> PeriodTotal | None:
    """The most recent bucket with spending that ends before ``before``.

    A trend limited to one month or year starts at its first bucket; this is
    what that bucket is compared with ("+12% vs December").
    """
    if period not in _PERIOD_FORMATS:
        raise ValueError(f"Unsupported period '{period}'")

    bucket = func.strftime(_PERIOD_FORMATS[period], Expense.spent_at).label("bucket")
    stmt = (
        select(bucket, func.sum(Expense.amount), func.count(Expense.id))
        .where(Expense.spent_at < before)
        .group_by(bucket)
        .order_by(bucket.desc())
        .limit(1)
    )
    row = session.execute(stmt).first()
    if row is None:
        return None
    return PeriodTotal(period=row[0], total=float(row[1]), count=int(row[2]))


def totals_by_period_and_category(
    session: Session,
    period: str,
    start: date | None = None,
    end: date | None = None,
) -> list[PeriodCategoryTotal]:
    """Per-bucket × per-category totals (for stacked bar charts)."""
    if period not in _PERIOD_FORMATS:
        raise ValueError(f"Unsupported period '{period}'")

    bucket = func.strftime(_PERIOD_FORMATS[period], Expense.spent_at).label("bucket")
    norm_key = func.lower(func.trim(Expense.category))
    stmt = select(bucket, norm_key, func.sum(Expense.amount), func.count(Expense.id))
    stmt = _in_range(stmt, start, end)
    stmt = stmt.group_by(bucket, norm_key).order_by(bucket, norm_key)
    return [
        PeriodCategoryTotal(
            period=row[0],
            category=normalize_category(row[1]),
            total=float(row[2]),
            count=int(row[3]),
        )
        for row in session.execute(stmt)
        if row[1] and row[1].strip()
    ]


def grand_total(
    session: Session, start: date | None = None, end: date | None = None
) -> float:
    stmt = _in_range(select(func.coalesce(func.sum(Expense.amount), 0.0)), start, end)
    return float(session.scalar(stmt) or 0.0)
