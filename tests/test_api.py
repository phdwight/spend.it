"""Integration tests for the FastAPI HTTP endpoints."""
from __future__ import annotations

from datetime import date, timedelta

import pytest

# Smallest payload the photo validator accepts: a base64 body with a raster type.
_TINY_JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRg=="


def test_health_returns_ok(client) -> None:
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


# ---------- POST /api/expenses ----------


def test_create_expense_returns_201_and_payload(client) -> None:
    r = client.post(
        "/api/expenses",
        json={"amount": 12.5, "category": "Food", "note": "lunch", "spent_at": "2026-05-01"},
    )
    assert r.status_code == 201
    body = r.json()
    assert body["amount"] == 12.5
    assert body["category"] == "Food"
    assert body["note"] == "lunch"
    assert body["spent_at"] == "2026-05-01"
    assert isinstance(body["id"], int)
    assert "created_at" in body


def test_create_expense_defaults_spent_at_to_today(client) -> None:
    r = client.post("/api/expenses", json={"amount": 5, "category": "Coffee"})
    assert r.status_code == 201
    assert r.json()["spent_at"] == date.today().isoformat()


def test_create_expense_rejects_non_positive_amount(client) -> None:
    r = client.post("/api/expenses", json={"amount": 0, "category": "X"})
    assert r.status_code == 422

    r = client.post("/api/expenses", json={"amount": -1, "category": "X"})
    assert r.status_code == 422


def test_create_expense_rejects_missing_category(client) -> None:
    r = client.post("/api/expenses", json={"amount": 1.0, "category": ""})
    assert r.status_code == 422


def test_create_expense_rejects_invalid_date(client) -> None:
    r = client.post(
        "/api/expenses", json={"amount": 1.0, "category": "X", "spent_at": "not-a-date"}
    )
    assert r.status_code == 422


# ---------- GET /api/expenses ----------


def _seed(client, items: list[dict]) -> None:
    for it in items:
        assert client.post("/api/expenses", json=it).status_code == 201


def test_list_expenses_empty_returns_empty_list(client) -> None:
    r = client.get("/api/expenses")
    assert r.status_code == 200
    assert r.json() == []


def test_list_expenses_filters_by_range(client) -> None:
    _seed(
        client,
        [
            {"amount": 1.0, "category": "A", "spent_at": "2026-01-01"},
            {"amount": 2.0, "category": "B", "spent_at": "2026-02-15"},
            {"amount": 3.0, "category": "C", "spent_at": "2026-03-31"},
        ],
    )
    r = client.get("/api/expenses", params={"start": "2026-02-01", "end": "2026-03-01"})
    assert r.status_code == 200
    assert [e["category"] for e in r.json()] == ["B"]


def test_list_expenses_respects_limit(client) -> None:
    _seed(
        client,
        [
            {"amount": float(i + 1), "category": f"C{i}", "spent_at": f"2026-01-0{i + 1}"}
            for i in range(5)
        ],
    )
    r = client.get("/api/expenses", params={"limit": 2})
    assert r.status_code == 200
    assert len(r.json()) == 2


def test_list_expenses_rejects_invalid_limit(client) -> None:
    assert client.get("/api/expenses", params={"limit": 0}).status_code == 422
    assert client.get("/api/expenses", params={"limit": 9999}).status_code == 422


# ---------- DELETE /api/expenses/{id} ----------


def test_delete_expense_removes_record(client) -> None:
    created = client.post(
        "/api/expenses", json={"amount": 1.0, "category": "X", "spent_at": "2026-01-01"}
    ).json()
    r = client.delete(f"/api/expenses/{created['id']}")
    assert r.status_code == 204
    assert client.get("/api/expenses").json() == []


def test_delete_expense_missing_returns_404(client) -> None:
    assert client.delete("/api/expenses/99999").status_code == 404


# ---------- GET /api/reports/summary ----------


def test_summary_aggregates_by_category_and_period(client) -> None:
    """When no range is given, by_category is scoped to the current period
    window while by_period spans the full dataset."""
    today = date.today()
    last_year = date(today.year - 1, 1, 15)

    _seed(
        client,
        [
            {"amount": 10, "category": "Food", "spent_at": today.isoformat()},
            {"amount": 5, "category": "Food", "spent_at": today.isoformat()},
            {"amount": 30, "category": "Transport", "spent_at": today.isoformat()},
            {"amount": 99, "category": "Travel", "spent_at": last_year.isoformat()},
        ],
    )

    daily = client.get("/api/reports/summary", params={"period": "daily"}).json()
    assert daily["period"] == "daily"
    # Categories + grand_total are scoped to today only.
    assert daily["grand_total"] == 45.0
    assert {(c["category"], c["total"]) for c in daily["by_category"]} == {
        ("Food", 15.0),
        ("Transport", 30.0),
    }
    # Bar chart still shows all data, bucketed by day.
    bar_keys = {p["period"] for p in daily["by_period"]}
    assert today.isoformat() in bar_keys
    assert last_year.isoformat() in bar_keys


def test_summary_categories_scope_to_current_period(client) -> None:
    today = date.today()
    last_year_same_month = date(today.year - 1, today.month, 1)

    _seed(
        client,
        [
            {"amount": 100, "category": "Food", "spent_at": today.isoformat()},
            {"amount": 200, "category": "Food", "spent_at": last_year_same_month.isoformat()},
        ],
    )

    # Daily: only today counts.
    daily = client.get("/api/reports/summary", params={"period": "daily"}).json()
    assert daily["grand_total"] == 100.0

    # Monthly: this month -> only today's record (last year is excluded).
    monthly = client.get("/api/reports/summary", params={"period": "monthly"}).json()
    assert monthly["grand_total"] == 100.0
    assert [c["category"] for c in monthly["by_category"]] == ["Food"]

    # Yearly: this year -> only today's record.
    yearly = client.get("/api/reports/summary", params={"period": "yearly"}).json()
    assert yearly["grand_total"] == 100.0


def test_summary_categories_empty_when_no_records_in_period(client) -> None:
    """Past records exist but none in the current daily window -> empty cats."""
    yesterday = (date.today() - timedelta(days=1)).isoformat()
    _seed(client, [{"amount": 50, "category": "Food", "spent_at": yesterday}])

    daily = client.get("/api/reports/summary", params={"period": "daily"}).json()
    assert daily["grand_total"] == 0.0
    assert daily["by_category"] == []
    # Bar chart still includes yesterday.
    assert any(p["period"] == yesterday for p in daily["by_period"])


def test_summary_empty_db_returns_zero(client) -> None:
    body = client.get("/api/reports/summary", params={"period": "daily"}).json()
    assert body == {
        "period": "daily",
        "by_category": [],
        "by_period": [],
        "by_period_category": [],
        "grand_total": 0.0,
    }


def test_summary_rejects_unknown_period(client) -> None:
    r = client.get("/api/reports/summary", params={"period": "weekly"})
    assert r.status_code == 422


def test_summary_explicit_range_overrides_period_scope(client) -> None:
    """When start/end is given, it applies to categories AND bars (no auto-scope)."""
    today = date.today()
    old = date(today.year - 1, 1, 15)
    _seed(
        client,
        [
            {"amount": 10, "category": "A", "spent_at": old.isoformat()},
            {"amount": 20, "category": "B", "spent_at": today.isoformat()},
        ],
    )

    body = client.get(
        "/api/reports/summary",
        params={"period": "daily", "start": old.isoformat(), "end": old.isoformat()},
    ).json()
    # Explicit range wins -> only the old record is included.
    assert body["grand_total"] == 10.0
    assert [c["category"] for c in body["by_category"]] == ["A"]
    assert [p["period"] for p in body["by_period"]] == [old.isoformat()]


def test_summary_includes_by_period_category_for_drilldown(client) -> None:
    """The frontend uses by_period_category to render stacked bars and to drill
    the doughnut into a specific bucket on click."""
    _seed(
        client,
        [
            {"amount": 10, "category": "Food", "spent_at": "2026-01-15"},
            {"amount": 5, "category": "Transport", "spent_at": "2026-01-20"},
            {"amount": 30, "category": "Food", "spent_at": "2026-02-10"},
            {"amount": 7, "category": "Transport", "spent_at": "2026-02-12"},
        ],
    )

    body = client.get(
        "/api/reports/summary",
        params={"period": "monthly", "start": "2026-01-01", "end": "2026-02-28"},
    ).json()

    rows = {(r["period"], r["category"]): r["total"] for r in body["by_period_category"]}
    assert rows == {
        ("2026-01", "Food"): 10.0,
        ("2026-01", "Transport"): 5.0,
        ("2026-02", "Food"): 30.0,
        ("2026-02", "Transport"): 7.0,
    }
    # Sums per bucket match the flat by_period series.
    flat = {p["period"]: p["total"] for p in body["by_period"]}
    assert flat == {"2026-01": 15.0, "2026-02": 37.0}


def test_create_expense_rejects_whitespace_only_category(client) -> None:
    r = client.post("/api/expenses", json={"amount": 10.0, "category": "   "})
    assert r.status_code == 422


def test_create_expense_normalizes_and_groups_category_variations(client) -> None:
    today = date.today().isoformat()
    for raw, amt in [("food", 10.0), ("FOOD", 5.0), ("  fOoD ", 20.0)]:
        r = client.post(
            "/api/expenses", json={"amount": amt, "category": raw, "spent_at": today}
        )
        assert r.status_code == 201
        assert r.json()["category"] == "Food"

    listed = client.get("/api/expenses").json()
    assert [e["category"] for e in listed] == ["Food", "Food", "Food"]

    daily = client.get("/api/reports/summary", params={"period": "daily"}).json()
    assert daily["by_category"] == [{"category": "Food", "total": 35.0, "count": 3}]


def test_list_categories_returns_existing_normalized_suggestions(client) -> None:
    assert client.get("/api/categories").json() == []

    _seed(
        client,
        [
            {"amount": 5.0, "category": "coffee"},
            {"amount": 10.0, "category": "food"},
            {"amount": 15.0, "category": "FOOD"},
        ],
    )
    assert client.get("/api/categories").json() == ["Food", "Coffee"]


def test_summary_includes_counts_per_category_and_period(client) -> None:
    _seed(
        client,
        [
            {"amount": 10.0, "category": "food", "spent_at": "2026-01-15"},
            {"amount": 5.0, "category": "FOOD", "spent_at": "2026-01-20"},
            {"amount": 7.0, "category": "transport", "spent_at": "2026-01-20"},
            {"amount": 30.0, "category": "Food", "spent_at": "2026-02-10"},
        ],
    )

    body = client.get(
        "/api/reports/summary",
        params={"period": "monthly", "start": "2026-01-01", "end": "2026-02-28"},
    ).json()

    assert body["by_category"] == [
        {"category": "Food", "total": 45.0, "count": 3},
        {"category": "Transport", "total": 7.0, "count": 1},
    ]
    assert body["by_period"] == [
        {"period": "2026-01", "total": 22.0, "count": 3},
        {"period": "2026-02", "total": 30.0, "count": 1},
    ]
    assert body["by_period_category"] == [
        {"period": "2026-01", "category": "Food", "total": 15.0, "count": 2},
        {"period": "2026-01", "category": "Transport", "total": 7.0, "count": 1},
        {"period": "2026-02", "category": "Food", "total": 30.0, "count": 1},
    ]


# ---------- amount validation ----------


@pytest.mark.parametrize("raw_amount", ["Infinity", "-Infinity", "NaN", "1e400", "1e13"])
def test_create_expense_rejects_non_finite_or_absurd_amount(client, raw_amount) -> None:
    """Python's JSON parser accepts Infinity/NaN; storing one would make every
    later SUM (and so every report) fail to serialize."""
    r = client.post(
        "/api/expenses",
        content=f'{{"amount": {raw_amount}, "category": "X"}}',
        headers={"content-type": "application/json"},
    )
    assert r.status_code == 422
    assert r.json()["detail"][0]["loc"] == ["body", "amount"]
    assert client.get("/api/expenses").json() == []
    assert client.get("/api/reports/summary").status_code == 200


def test_validation_errors_do_not_echo_the_rejected_input(client) -> None:
    secret = "data:text/html;base64," + "QUJD" * 50
    r = client.post("/api/expenses", json={"amount": 1.0, "category": "X", "photo": secret})
    assert r.status_code == 422
    assert secret not in r.text
    assert set(r.json()["detail"][0]) == {"type", "loc", "msg"}


# ---------- photo validation ----------


def test_create_expense_accepts_and_returns_raster_photo(client) -> None:
    r = client.post(
        "/api/expenses", json={"amount": 1.0, "category": "X", "photo": _TINY_JPEG}
    )
    assert r.status_code == 201
    assert r.json()["photo"] == _TINY_JPEG


def test_create_expense_treats_empty_photo_as_none(client) -> None:
    r = client.post("/api/expenses", json={"amount": 1.0, "category": "X", "photo": ""})
    assert r.status_code == 201
    assert r.json()["photo"] is None


@pytest.mark.parametrize(
    "photo",
    [
        "https://example.com/cat.png",
        "javascript:alert(1)",
        "data:text/html;base64,PGI+",
        "data:image/svg+xml;base64,PHN2Zz4=",
        "data:image/svg+xml,<svg onload=alert(1)>",
        "data:image/png,not-base64",
        "data:image/png;base64,",
        "data:image/png;base64,abc def",
    ],
)
def test_create_expense_rejects_unsafe_or_malformed_photo(client, photo) -> None:
    r = client.post("/api/expenses", json={"amount": 1.0, "category": "X", "photo": photo})
    assert r.status_code == 422


# ---------- idempotent create (client_id) ----------


def test_create_expense_replay_with_same_client_id_is_not_duplicated(client) -> None:
    payload = {
        "amount": 42.0,
        "category": "Food",
        "spent_at": "2026-05-01",
        "client_id": "3f1c9a52-7b0e-4c1d-9a55-0d2f6f6f8a11",
    }
    first = client.post("/api/expenses", json=payload)
    assert first.status_code == 201

    replay = client.post("/api/expenses", json=payload)
    assert replay.status_code == 200
    assert replay.json() == first.json()

    listed = client.get("/api/expenses")
    assert len(listed.json()) == 1
    assert listed.headers["x-total-count"] == "1"


@pytest.mark.parametrize("client_id", ["short", "has space 123", "x" * 65, "semi;colon-123"])
def test_create_expense_rejects_malformed_client_id(client, client_id) -> None:
    r = client.post(
        "/api/expenses", json={"amount": 1.0, "category": "X", "client_id": client_id}
    )
    assert r.status_code == 422


# ---------- pagination ----------


def test_list_expenses_pages_with_offset_and_reports_total(client) -> None:
    _seed(
        client,
        [
            {"amount": float(i + 1), "category": f"C{i + 1}", "spent_at": f"2026-01-0{i + 1}"}
            for i in range(5)
        ],
    )

    page1 = client.get("/api/expenses", params={"limit": 2})
    page3 = client.get("/api/expenses", params={"limit": 2, "offset": 4})
    beyond = client.get("/api/expenses", params={"limit": 2, "offset": 10})

    assert [e["category"] for e in page1.json()] == ["C5", "C4"]
    assert [e["category"] for e in page3.json()] == ["C1"]
    assert beyond.json() == []
    for r in (page1, page3, beyond):
        assert r.headers["x-total-count"] == "5"


def test_list_expenses_total_count_respects_date_filters(client) -> None:
    _seed(
        client,
        [
            {"amount": 1.0, "category": "A", "spent_at": "2026-01-01"},
            {"amount": 2.0, "category": "B", "spent_at": "2026-02-15"},
        ],
    )
    r = client.get("/api/expenses", params={"start": "2026-02-01", "limit": 1})
    assert r.headers["x-total-count"] == "1"


def test_list_expenses_rejects_out_of_range_offset(client) -> None:
    assert client.get("/api/expenses", params={"offset": -1}).status_code == 422
    # Beyond what SQLite can hold: must be a validation error, not a 500.
    assert client.get("/api/expenses", params={"offset": 2**63}).status_code == 422
    largest = client.get("/api/expenses", params={"offset": 2**63 - 1})
    assert largest.status_code == 200 and largest.json() == []


@pytest.mark.parametrize("expense_id", [0, -1, 2**63, -(2**63) - 1])
def test_delete_expense_rejects_out_of_range_id(client, expense_id) -> None:
    assert client.delete(f"/api/expenses/{expense_id}").status_code == 422


def test_delete_expense_largest_valid_id_is_simply_missing(client) -> None:
    assert client.delete(f"/api/expenses/{2**63 - 1}").status_code == 404


# ---------- summary: caller-supplied "today" ----------


def test_summary_current_period_follows_client_today(client) -> None:
    """The server usually runs in UTC; a client east or west of it passes its
    own date so "today" means the user's today."""
    _seed(
        client,
        [
            {"amount": 10, "category": "Food", "spent_at": "2026-03-14"},
            {"amount": 20, "category": "Food", "spent_at": "2026-03-15"},
            {"amount": 40, "category": "Food", "spent_at": "2026-04-01"},
        ],
    )

    def total(period: str, today: str) -> float:
        params = {"period": period, "today": today}
        return client.get("/api/reports/summary", params=params).json()["grand_total"]

    assert total("daily", "2026-03-14") == 10.0
    assert total("daily", "2026-03-15") == 20.0
    assert total("monthly", "2026-03-31") == 30.0
    assert total("monthly", "2026-04-01") == 40.0
    assert total("yearly", "2026-12-31") == 70.0
    assert total("yearly", "2027-01-01") == 0.0


def test_summary_explicit_range_ignores_client_today(client) -> None:
    _seed(client, [{"amount": 10, "category": "Food", "spent_at": "2026-03-14"}])
    params = {
        "period": "daily",
        "start": "2026-03-01",
        "end": "2026-03-31",
        "today": "2020-01-01",
    }
    body = client.get("/api/reports/summary", params=params).json()
    assert body["grand_total"] == 10.0


def test_summary_rejects_invalid_today(client) -> None:
    r = client.get("/api/reports/summary", params={"period": "daily", "today": "yesterday"})
    assert r.status_code == 422


def test_summary_accepts_extreme_client_today(client) -> None:
    r = client.get("/api/reports/summary", params={"period": "monthly", "today": "9999-12-15"})
    assert r.status_code == 200
    assert r.json()["grand_total"] == 0.0


def test_create_expense_rejects_category_that_normalizes_past_the_column_limit(client) -> None:
    """Lower-casing "İ" yields two characters, so 64 typed characters can
    normalize to more than the 64 the column holds."""
    category = "aİ" * 32
    assert len(category) == 64
    r = client.post("/api/expenses", json={"amount": 1.0, "category": category})
    assert r.status_code == 422
    assert client.get("/api/expenses").json() == []


def test_create_expense_stores_category_exactly_as_it_reports_it(client) -> None:
    created = client.post("/api/expenses", json={"amount": 1.0, "category": "ß-ßeta"}).json()
    assert created["category"] == "ß-ßeta"
    assert client.get("/api/categories").json() == ["ß-ßeta"]
