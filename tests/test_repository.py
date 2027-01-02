"""Unit tests for the repository (data-access) layer."""
from __future__ import annotations

from datetime import date

import pytest
from sqlalchemy import text

from app import repository
from app.database import init_db
from app.models import Expense
from app.schemas import ExpenseCreate, normalize_category


def _make(session, amount: float, category: str, spent_at: date, note: str | None = None):
    expense, _created = repository.create_expense(
        session,
        ExpenseCreate(amount=amount, category=category, note=note, spent_at=spent_at),
    )
    return expense


def test_create_expense_persists_fields(db_session) -> None:
    expense = _make(db_session, 12.50, "Food", date(2026, 1, 5), note="lunch")
    assert expense.id is not None
    assert expense.amount == 12.50
    assert expense.category == "Food"
    assert expense.note == "lunch"
    assert expense.spent_at == date(2026, 1, 5)
    assert expense.created_at is not None


def test_create_expense_defaults_spent_at_to_today(db_session) -> None:
    expense, created = repository.create_expense(
        db_session, ExpenseCreate(amount=5.0, category="Coffee")
    )
    assert created is True
    assert expense.spent_at == date.today()


def test_create_expense_strips_whitespace(db_session) -> None:
    expense, _created = repository.create_expense(
        db_session,
        ExpenseCreate(amount=1.0, category="  Food  ", note="  hi  ", spent_at=date.today()),
    )
    assert expense.category == "Food"
    assert expense.note == "hi"


def test_list_expenses_returns_newest_first(db_session) -> None:
    _make(db_session, 1.0, "A", date(2026, 1, 1))
    _make(db_session, 2.0, "B", date(2026, 2, 1))
    _make(db_session, 3.0, "C", date(2026, 3, 1))

    rows = repository.list_expenses(db_session)
    assert [r.spent_at for r in rows] == [date(2026, 3, 1), date(2026, 2, 1), date(2026, 1, 1)]


def test_list_expenses_filters_by_date_range(db_session) -> None:
    _make(db_session, 1.0, "A", date(2026, 1, 1))
    _make(db_session, 2.0, "B", date(2026, 2, 15))
    _make(db_session, 3.0, "C", date(2026, 3, 31))

    rows = repository.list_expenses(db_session, start=date(2026, 2, 1), end=date(2026, 3, 1))
    assert [r.category for r in rows] == ["B"]


def test_list_expenses_respects_limit(db_session) -> None:
    for i in range(5):
        _make(db_session, 1.0, f"C{i}", date(2026, 1, i + 1))
    assert len(repository.list_expenses(db_session, limit=3)) == 3


def test_delete_expense_returns_true_when_removed(db_session) -> None:
    e = _make(db_session, 1.0, "X", date.today())
    assert repository.delete_expense(db_session, e.id) is True
    assert repository.list_expenses(db_session) == []


def test_delete_expense_returns_false_when_missing(db_session) -> None:
    assert repository.delete_expense(db_session, 9999) is False


def test_totals_by_category_sums_and_orders_desc(db_session) -> None:
    _make(db_session, 10.0, "Food", date(2026, 1, 1))
    _make(db_session, 5.0, "Food", date(2026, 1, 2))
    _make(db_session, 30.0, "Transport", date(2026, 1, 3))

    totals = repository.totals_by_category(db_session)
    assert [(t.category, t.total) for t in totals] == [
        ("Transport", 30.0),
        ("Food", 15.0),
    ]


@pytest.mark.parametrize(
    ("period", "expected"),
    [
        (
            "daily",
            [("2026-01-01", 10.0), ("2026-01-02", 5.0), ("2026-02-15", 30.0)],
        ),
        (
            "monthly",
            [("2026-01", 15.0), ("2026-02", 30.0)],
        ),
        (
            "yearly",
            [("2026", 45.0)],
        ),
    ],
)
def test_totals_by_period_buckets_correctly(db_session, period, expected) -> None:
    _make(db_session, 10.0, "Food", date(2026, 1, 1))
    _make(db_session, 5.0, "Food", date(2026, 1, 2))
    _make(db_session, 30.0, "Transport", date(2026, 2, 15))

    totals = repository.totals_by_period(db_session, period)
    assert [(t.period, t.total) for t in totals] == expected


def test_totals_by_period_rejects_unknown_period(db_session) -> None:
    with pytest.raises(ValueError):
        repository.totals_by_period(db_session, "weekly")


def test_grand_total_with_and_without_filters(db_session) -> None:
    _make(db_session, 10.0, "A", date(2026, 1, 1))
    _make(db_session, 20.0, "B", date(2026, 2, 1))

    assert repository.grand_total(db_session) == 30.0
    assert repository.grand_total(db_session, start=date(2026, 2, 1)) == 20.0
    assert repository.grand_total(db_session, end=date(2026, 1, 31)) == 10.0


def test_grand_total_empty_db_returns_zero(db_session) -> None:
    assert repository.grand_total(db_session) == 0.0


# ---------- current_period_range ----------


def test_current_period_range_daily() -> None:
    today = date(2026, 6, 15)
    assert repository.current_period_range("daily", today=today) == (today, today)


@pytest.mark.parametrize(
    ("today", "expected"),
    [
        (date(2026, 6, 15), (date(2026, 6, 1), date(2026, 6, 30))),
        (date(2026, 2, 10), (date(2026, 2, 1), date(2026, 2, 28))),  # non-leap Feb
        (date(2024, 2, 10), (date(2024, 2, 1), date(2024, 2, 29))),  # leap Feb
        (date(2026, 12, 31), (date(2026, 12, 1), date(2026, 12, 31))),  # year wrap
        (date(2026, 1, 1), (date(2026, 1, 1), date(2026, 1, 31))),
    ],
)
def test_current_period_range_monthly(today, expected) -> None:
    assert repository.current_period_range("monthly", today=today) == expected


def test_current_period_range_yearly() -> None:
    today = date(2026, 6, 15)
    assert repository.current_period_range("yearly", today=today) == (
        date(2026, 1, 1),
        date(2026, 12, 31),
    )


def test_current_period_range_rejects_unknown() -> None:
    with pytest.raises(ValueError):
        repository.current_period_range("weekly")


# ---------- totals_by_period_and_category ----------


def test_totals_by_period_and_category_groups_by_both(db_session) -> None:
    _make(db_session, 10.0, "Food", date(2026, 1, 15))
    _make(db_session, 5.0, "Food", date(2026, 1, 20))
    _make(db_session, 7.0, "Transport", date(2026, 1, 20))
    _make(db_session, 30.0, "Food", date(2026, 2, 10))

    rows = repository.totals_by_period_and_category(db_session, "monthly")
    as_set = {(r.period, r.category, r.total) for r in rows}
    assert as_set == {
        ("2026-01", "Food", 15.0),
        ("2026-01", "Transport", 7.0),
        ("2026-02", "Food", 30.0),
    }


def test_totals_by_period_and_category_respects_range(db_session) -> None:
    _make(db_session, 10.0, "Food", date(2026, 1, 15))
    _make(db_session, 30.0, "Food", date(2026, 2, 10))

    rows = repository.totals_by_period_and_category(
        db_session, "monthly", start=date(2026, 2, 1)
    )
    assert [(r.period, r.category, r.total) for r in rows] == [("2026-02", "Food", 30.0)]


def test_totals_by_period_and_category_rejects_unknown_period(db_session) -> None:
    with pytest.raises(ValueError):
        repository.totals_by_period_and_category(db_session, "weekly")


def test_totals_by_period_and_category_empty_db(db_session) -> None:
    assert repository.totals_by_period_and_category(db_session, "daily") == []


# ---------- category normalization, grouping & suggestions ----------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("food", "Food"),
        ("FOOD", "Food"),
        ("  fOoD  ", "Food"),
        ("eating   out", "Eating Out"),
        ("wi-fi", "Wi-Fi"),
        ("don't", "Don't"),
        ("C0", "C0"),
    ],
)
def test_normalize_category_cases(raw, expected) -> None:
    assert normalize_category(raw) == expected


@pytest.mark.parametrize("raw", ["", "   "])
def test_normalize_category_rejects_blank(raw) -> None:
    with pytest.raises(ValueError):
        normalize_category(raw)


def test_create_expense_normalizes_category_variations(db_session) -> None:
    today = date.today()
    a = _make(db_session, 10.0, "food", today)
    b = _make(db_session, 12.0, "FOOD", today)
    c = _make(db_session, 15.0, "  eating   out ", today)
    assert [a.category, b.category, c.category] == ["Food", "Food", "Eating Out"]


def test_totals_by_category_groups_case_variations_and_counts(db_session) -> None:
    db_session.add_all(
        [
            Expense(amount=10.0, category="food", spent_at=date(2026, 1, 1)),
            Expense(amount=5.0, category="Food", spent_at=date(2026, 1, 2)),
            Expense(amount=20.0, category="  FOOD ", spent_at=date(2026, 1, 3)),
            Expense(amount=15.0, category="transport", spent_at=date(2026, 1, 4)),
        ]
    )
    db_session.commit()

    totals = repository.totals_by_category(db_session)
    assert [(t.category, t.total, t.count) for t in totals] == [
        ("Food", 35.0, 3),
        ("Transport", 15.0, 1),
    ]


def test_totals_by_period_and_category_groups_case_variations_and_counts(db_session) -> None:
    db_session.add_all(
        [
            Expense(amount=10.0, category="food", spent_at=date(2026, 1, 15)),
            Expense(amount=15.0, category="FOOD", spent_at=date(2026, 1, 20)),
        ]
    )
    db_session.commit()

    rows = repository.totals_by_period_and_category(db_session, "monthly")
    assert [(r.period, r.category, r.total, r.count) for r in rows] == [
        ("2026-01", "Food", 25.0, 2)
    ]

    by_period = repository.totals_by_period(db_session, "monthly")
    assert [(p.period, p.total, p.count) for p in by_period] == [("2026-01", 25.0, 2)]


def test_list_categories_orders_by_frequency_then_name(db_session) -> None:
    assert repository.list_categories(db_session) == []

    db_session.add_all(
        [
            Expense(amount=1.0, category="food", spent_at=date(2026, 1, 1)),
            Expense(amount=2.0, category="FOOD", spent_at=date(2026, 1, 2)),
            Expense(amount=3.0, category="Food", spent_at=date(2026, 1, 3)),
            Expense(amount=4.0, category="transport", spent_at=date(2026, 1, 4)),
            Expense(amount=5.0, category="Transport", spent_at=date(2026, 1, 5)),
            Expense(amount=6.0, category="bills", spent_at=date(2026, 1, 6)),
            Expense(amount=7.0, category="BILLS", spent_at=date(2026, 1, 7)),
        ]
    )
    db_session.commit()

    assert repository.list_categories(db_session) == ["Food", "Bills", "Transport"]


def test_lightweight_migration_normalizes_existing_categories(db_session) -> None:
    db_session.execute(
        text(
            "INSERT INTO expenses (amount, category, note, spent_at, created_at) "
            "VALUES (:a1, :c1, NULL, '2026-01-01', '2026-01-01 00:00:00'),"
            " (:a2, :c2, NULL, '2026-01-02', '2026-01-02 00:00:00'),"
            " (:a3, :c3, NULL, '2026-01-03', '2026-01-03 00:00:00')"
        ),
        {
            "a1": 10.0,
            "c1": "food",
            "a2": 20.0,
            "c2": "  EATING  OUT ",
            "a3": 30.0,
            "c3": "   ",
        },
    )
    db_session.commit()

    init_db()
    db_session.expire_all()
    cats = [
        row[0]
        for row in db_session.execute(
            text("SELECT category FROM expenses ORDER BY spent_at ASC")
        )
    ]
    assert cats == ["Food", "Eating Out", "Other"]


# ---------- idempotent create (client_id) ----------


def test_create_expense_with_repeated_client_id_returns_original(db_session) -> None:
    first, created = repository.create_expense(
        db_session,
        ExpenseCreate(amount=10.0, category="Food", client_id="abc12345"),
    )
    assert created is True

    # A retry may carry different fields; the stored row wins and nothing is added.
    second, created_again = repository.create_expense(
        db_session,
        ExpenseCreate(amount=99.0, category="Other", client_id="abc12345"),
    )
    assert created_again is False
    assert second.id == first.id
    assert second.amount == 10.0
    assert repository.count_expenses(db_session) == 1


def test_create_expense_without_client_id_never_dedupes(db_session) -> None:
    for _ in range(2):
        _expense, created = repository.create_expense(
            db_session, ExpenseCreate(amount=1.0, category="Food")
        )
        assert created is True
    assert repository.count_expenses(db_session) == 2


def test_create_expense_recovers_from_client_id_race(db_session, monkeypatch) -> None:
    """If the pre-insert lookup misses (concurrent request), the unique index
    still stops the duplicate and the winner's row is returned."""
    winner, _ = repository.create_expense(
        db_session, ExpenseCreate(amount=10.0, category="Food", client_id="race-0001")
    )
    real_find = repository._find_by_client_id
    calls = {"n": 0}

    def miss_once(session, client_id):
        calls["n"] += 1
        return None if calls["n"] == 1 else real_find(session, client_id)

    monkeypatch.setattr(repository, "_find_by_client_id", miss_once)
    loser, created = repository.create_expense(
        db_session, ExpenseCreate(amount=10.0, category="Food", client_id="race-0001")
    )
    assert created is False
    assert loser.id == winner.id
    assert repository.count_expenses(db_session) == 1


# ---------- pagination ----------


def test_list_expenses_offset_pages_through_results(db_session) -> None:
    for day in range(1, 6):
        _make(db_session, float(day), f"C{day}", date(2026, 1, day))

    page1 = repository.list_expenses(db_session, limit=2, offset=0)
    page2 = repository.list_expenses(db_session, limit=2, offset=2)
    page3 = repository.list_expenses(db_session, limit=2, offset=4)
    assert [e.category for e in page1] == ["C5", "C4"]
    assert [e.category for e in page2] == ["C3", "C2"]
    assert [e.category for e in page3] == ["C1"]


def test_count_expenses_with_and_without_filters(db_session) -> None:
    assert repository.count_expenses(db_session) == 0
    _make(db_session, 1.0, "A", date(2026, 1, 1))
    _make(db_session, 2.0, "B", date(2026, 2, 1))
    _make(db_session, 3.0, "C", date(2026, 3, 1))

    assert repository.count_expenses(db_session) == 3
    assert repository.count_expenses(db_session, start=date(2026, 2, 1)) == 2
    assert repository.count_expenses(db_session, end=date(2026, 1, 31)) == 1


# ---------- additive migrations ----------


def test_lightweight_migration_upgrades_legacy_schema(db_session) -> None:
    """A database created before `photo` and `client_id` existed is upgraded in
    place, keeps its rows, and gains the unique idempotency index."""
    db_session.execute(text("DROP TABLE expenses"))
    db_session.execute(
        text(
            "CREATE TABLE expenses ("
            " id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " amount FLOAT NOT NULL,"
            " category VARCHAR(64) NOT NULL,"
            " note VARCHAR(255),"
            " spent_at DATE NOT NULL,"
            " created_at DATETIME NOT NULL)"
        )
    )
    db_session.execute(
        text(
            "INSERT INTO expenses (amount, category, spent_at, created_at) "
            "VALUES (12.5, 'Food', '2026-01-01', '2026-01-01 00:00:00')"
        )
    )
    db_session.commit()

    init_db()
    init_db()  # idempotent: a second start must not fail

    columns = {row[1] for row in db_session.execute(text("PRAGMA table_info(expenses)"))}
    assert {"photo", "client_id"} <= columns
    indexes = {row[1]: row[2] for row in db_session.execute(text("PRAGMA index_list(expenses)"))}
    assert indexes.get("ux_expenses_client_id") == 1  # unique

    legacy = repository.list_expenses(db_session)
    assert [(e.amount, e.category, e.client_id) for e in legacy] == [(12.5, "Food", None)]

    _, created = repository.create_expense(
        db_session, ExpenseCreate(amount=1.0, category="Food", client_id="legacy-001")
    )
    _, created_again = repository.create_expense(
        db_session, ExpenseCreate(amount=1.0, category="Food", client_id="legacy-001")
    )
    assert (created, created_again) == (True, False)


def test_current_period_range_monthly_at_the_last_representable_month() -> None:
    """December 9999 has no "first of next month" to subtract a day from."""
    assert repository.current_period_range("monthly", today=date(9999, 12, 15)) == (
        date(9999, 12, 1),
        date(9999, 12, 31),
    )


@pytest.mark.parametrize("raw", ["", "   ", "\t\n"])
def test_create_expense_stores_blank_note_as_null(db_session, raw) -> None:
    expense, _created = repository.create_expense(
        db_session, ExpenseCreate(amount=1.0, category="Food", note=raw)
    )
    assert expense.note is None


@pytest.mark.parametrize(
    "raw",
    [
        "food",
        "  EATING   out ",
        "co-WORKING space",
        "straße",
        "ß-ßeta",
        "ǆungla",
        "İstanbul",
        "ΟΔΟΣ",
    ],
)
def test_normalize_category_is_idempotent(raw) -> None:
    """The value is normalized by the schema and again by the repository (and
    by the startup migration); a second pass must never change it."""
    once = normalize_category(raw)
    assert normalize_category(once) == once


def test_normalize_category_keeps_characters_that_uppercase_to_two() -> None:
    assert normalize_category("ßeta-ß") == "ßeta-ß"
    assert normalize_category("straße") == "Straße"


# ---------- report windows ----------


@pytest.mark.parametrize("period", ["daily", "monthly", "yearly"])
def test_report_windows_trend_is_unbounded_unless_asked(period) -> None:
    today = date(2026, 2, 14)
    trend, headline = repository.report_windows(period, today)
    assert trend == (None, None)
    assert headline == repository.current_period_range(period, today)


def test_report_windows_daily_current_month_keeps_today_as_headline() -> None:
    today = date(2026, 2, 14)
    trend, headline = repository.report_windows("daily", today, month="2026-02")
    assert trend == (date(2026, 2, 1), date(2026, 2, 28))
    assert headline == (today, today)


@pytest.mark.parametrize(
    ("month", "expected"),
    [
        ("2026-01", (date(2026, 1, 1), date(2026, 1, 31))),
        ("2024-02", (date(2024, 2, 1), date(2024, 2, 29))),  # leap year
        ("2026-12", (date(2026, 12, 1), date(2026, 12, 31))),  # a future month
        ("0026-05", (date(26, 5, 1), date(26, 5, 31))),
    ],
)
def test_report_windows_daily_other_month_uses_whole_month_as_headline(month, expected) -> None:
    trend, headline = repository.report_windows("daily", date(2026, 2, 14), month=month)
    assert trend == expected
    assert headline == expected


def test_report_windows_monthly_current_year_keeps_this_month_as_headline() -> None:
    trend, headline = repository.report_windows("monthly", date(2026, 2, 14), year=2026)
    assert trend == (date(2026, 1, 1), date(2026, 12, 31))
    assert headline == (date(2026, 2, 1), date(2026, 2, 28))


@pytest.mark.parametrize("year", [2025, 2027, 1, 9999])
def test_report_windows_monthly_other_year_uses_whole_year_as_headline(year) -> None:
    trend, headline = repository.report_windows("monthly", date(2026, 2, 14), year=year)
    assert trend == (date(year, 1, 1), date(year, 12, 31))
    assert headline == trend


def test_report_windows_month_and_year_only_apply_to_their_own_period() -> None:
    today = date(2026, 2, 14)
    unbounded = ((None, None), repository.current_period_range("yearly", today))
    assert repository.report_windows("yearly", today, "2020-01", 2020) == unbounded
    assert repository.report_windows("daily", today, year=2020)[0] == (None, None)
    assert repository.report_windows("monthly", today, month="2020-05")[0] == (None, None)


# ---------- last bucket before a window ----------


def test_last_period_before_returns_the_latest_earlier_bucket(db_session) -> None:
    _make(db_session, 3.0, "A", date(2025, 11, 30))
    _make(db_session, 5.0, "A", date(2025, 12, 30))
    _make(db_session, 7.0, "B", date(2025, 12, 30))
    _make(db_session, 9.0, "A", date(2026, 1, 1))

    before = date(2026, 1, 1)
    daily = repository.last_period_before(db_session, "daily", before)
    monthly = repository.last_period_before(db_session, "monthly", before)
    yearly = repository.last_period_before(db_session, "yearly", before)
    assert (daily.period, daily.total, daily.count) == ("2025-12-30", 12.0, 2)
    assert (monthly.period, monthly.total, monthly.count) == ("2025-12", 12.0, 2)
    assert (yearly.period, yearly.total, yearly.count) == ("2025", 15.0, 3)


def test_last_period_before_is_none_when_nothing_precedes(db_session) -> None:
    _make(db_session, 9.0, "A", date(2026, 1, 1))
    assert repository.last_period_before(db_session, "daily", date(2026, 1, 1)) is None
    assert repository.last_period_before(db_session, "monthly", date(2020, 1, 1)) is None


def test_last_period_before_rejects_unknown_period(db_session) -> None:
    with pytest.raises(ValueError):
        repository.last_period_before(db_session, "weekly", date(2026, 1, 1))
