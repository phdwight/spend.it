/* spend.it — frontend logic */
(() => {
  "use strict";

  // A hung connection must not leave Save disabled or a sync stuck forever.
  const REQUEST_TIMEOUT_MS = 20000;

  // Every API call goes through here. Redirects are not followed: the API
  // never redirects, so one means an auth proxy in front of the app wants the
  // user to sign in again. That and 401/403 are reported as `authRequired`.
  function timeoutSignal(ms) {
    if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
    // Older browsers (Safari < 16, Chrome < 103).
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  }

  async function request(url, options = {}) {
    let res;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: timeoutSignal(REQUEST_TIMEOUT_MS),
        ...options,
      });
    } catch (err) {
      // Network failure or timeout (no `status` on the error). Whatever was
      // known about an auth wall is now stale: the server is not answering.
      state.authRequired = false;
      throw err;
    }
    if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
      state.authRequired = true;
      const err = new Error("Sign-in required");
      err.status = res.status || 401;
      err.authRequired = true;
      throw err;
    }
    state.authRequired = false;
    return res;
  }

  const API = {
    // One page of expenses plus the total for paging (X-Total-Count header).
    list: async (limit, offset) => {
      const res = await request(`/api/expenses?limit=${limit}&offset=${offset}`);
      const items = await must2xx(res);
      // `total` is NaN when a proxy strips the header; resolveListTotal()
      // then works the end of the list out from the pages it sees.
      const header = res.headers.get("X-Total-Count");
      return { items, total: header === null ? NaN : Number(header) };
    },
    create: (body) =>
      request("/api/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(must2xx),
    remove: (id) =>
      request(`/api/expenses/${id}`, { method: "DELETE" }).then((r) => {
        // 404 means it is already gone (deleted from another device or tab).
        if (!r.ok && r.status !== 404) {
          const err = new Error(`Delete failed: ${r.status}`);
          err.status = r.status;
          throw err;
        }
      }),
    categories: () => request("/api/categories").then(must2xx),
    // `windowKey` limits the daily report to the days of a month ("YYYY-MM")
    // or the monthly report to the months of a year ("YYYY"). Without it the
    // server returns the whole trend.
    summary: (period, start = null, end = null, windowKey = null) => {
      // The server usually runs in UTC; "today" must be the user's own date.
      const qs = new URLSearchParams({ period, today: localIsoDate() });
      if (start) qs.set("start", start);
      if (end) qs.set("end", end);
      const kind = windowKind(period);
      if (windowKey && kind) qs.set(kind, windowKey);
      return request(`/api/reports/summary?${qs.toString()}`).then(must2xx);
    },
  };

  // One read of a data route, to learn the state of the server right now:
  // "ok", "auth" (an auth wall answered) or "down" (no answer, or an error).
  // /api/health is not used because proxies often exempt health checks.
  function probeServer() {
    return request("/api/categories").then(
      (res) => (res.ok ? "ok" : "down"),
      (err) => (err && err.authRequired ? "auth" : "down")
    );
  }

  // True when a failed write says nothing about the entry itself: no response,
  // a server-side failure, rate limiting, or an auth wall. Such entries are
  // kept (queued) and retried; any other status is a rejection of the entry.
  function isRetryable(err) {
    const status = err && err.status;
    return !status || status >= 500 || [401, 403, 408, 429].includes(status);
  }

  function must2xx(res) {
    if (!res.ok) {
      const err = new Error(`Request failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  // ---------- state ----------
  const state = {
    period: "daily",
    categoryChart: null,
    periodChart: null,
    lastSummary: null,
    selectedBucket: null,
    // The daily report covers one month and the monthly report one year.
    // `picked` holds the month ("YYYY-MM") and year ("YYYY") chosen for them;
    // null means the current one, so the report follows the calendar until
    // the user picks another.
    picked: { month: null, year: null },
    // Months and years that have any spending; they fill the picker.
    // `knownLoaded` turns true once the list has come from the server or the
    // saved copy.
    known: { month: [], year: [] },
    knownLoaded: false,
    // The last attempt to refresh the offline copy (and with it the picker's
    // list) failed; the retry timer will run it again.
    warmFailed: false,
    // One server page of expenses, the offset it was fetched at, and the
    // server-side total. `listLoaded` is false until real or saved data exists.
    listItems: [],
    listOffset: 0,
    listTotal: 0,
    // Where the list ends, learned by paging, when the server total is unknown.
    listEnd: null,
    listLoaded: false,
    page: 1,
    loadedPage: 1,
    listFailed: false,
    reportFailed: false,
    listFetchedAt: null,
    // An auth proxy in front of the app wants the user to sign in again.
    authRequired: false,
    // When the data on screen was fetched, per area, while the server cannot
    // be reached; null once that area has been refreshed successfully.
    stale: { list: null, report: null },
    lastRefreshAt: 0,
    today: null,
    categories: [],
    reportForm: "charts",
    catChartType: "doughnut",
    trendChartType: "bar",
    rangePreset: "current",
    rangeStart: null,
    rangeEnd: null,
    colorMap: new Map(),
  };

  const PAGE_SIZE = 10;

  // Label shown next to every amount and in CSV exports.
  const CURRENCY_CODE = "PHP";

  const DEFAULT_CATEGORIES = [
    "Food",
    "Transport",
    "Groceries",
    "Bills",
    "Entertainment",
    "Health",
    "Shopping",
    "Other",
  ];

  // Curated light-surface financial palette shared across every chart, list, and table.
  const palette = [
    "#c8453f", "#1f6f78", "#d9822b", "#2e8555",
    "#3b5998", "#b84a62", "#6b7f3f", "#4a7c9b",
    "#9c5a3c", "#5c6b73",
  ];

  // ---------- formatting & normalization ----------
  const currency = new Intl.NumberFormat(undefined, {
    style: "decimal",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const fmt = (n) => currency.format(n ?? 0);

  // Mirrors _capitalize in app/schemas.py: the first character is upper-cased
  // only when that yields a single character ("ß" would become "SS").
  function capitalizePart(part) {
    const [first = "", ...rest] = Array.from(part);
    const upper = first.toUpperCase();
    return (Array.from(upper).length === 1 ? upper : first) + rest.join("").toLowerCase();
  }

  function normalizeCategory(raw) {
    const cleaned = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!cleaned) return "";
    return cleaned
      .split(" ")
      .map((word) =>
        word
          .split("-")
          .map(capitalizePart)
          .join("-")
      )
      .join(" ");
  }

  // `new Date(y, m, d)` maps years 0-99 to 1900-1999; this does not. (A year
  // typed with two digits into a date field is stored as e.g. 0026.)
  function localDate(year, monthIndex, day = 1) {
    const d = new Date(2000, 0, 1);
    d.setFullYear(year, monthIndex, day);
    return d;
  }

  function localIsoDate(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function shiftDays(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return localIsoDate(d);
  }

  function formatPct(value, total) {
    if (!total || total <= 0) return "0%";
    const pct = (value / total) * 100;
    return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
  }

  function hexWithAlpha(hex, alphaHex) {
    return /^#[0-9a-fA-F]{6}$/.test(hex) ? `${hex}${alphaHex}` : hex;
  }

  function fmtChart(n) {
    return document.body.classList.contains("amounts-hidden") ? "••••" : fmt(n);
  }

  // ---------- DOM helpers ----------
  const $ = (sel) => document.querySelector(sel);

  let statusTimer = null;
  function setStatus(msg, kind = "") {
    const el = $("#form-status");
    if (!el) return;
    // Each message gets its own full display time, even a repeated one.
    clearTimeout(statusTimer);
    el.textContent = msg;
    el.className = "form-status" + (kind ? ` is-${kind}` : "");
    if (msg) statusTimer = setTimeout(() => setStatus(""), 2500);
  }

  // Transient message that stays visible whichever view or sheet is open.
  let toastTimer = null;
  function toast(msg, kind = "") {
    const el = $("#toast");
    if (!el) return;
    clearTimeout(toastTimer);
    el.textContent = msg;
    el.className = "toast" + (kind ? ` is-${kind}` : "");
    el.hidden = !msg;
    if (msg) toastTimer = setTimeout(() => { el.hidden = true; }, kind === "error" ? 5000 : 2500);
  }

  function setReportStatus(msg, kind = "") {
    const el = $("#report-status");
    if (!el) return;
    el.textContent = msg;
    el.className = "report-status" + (kind ? ` is-${kind}` : "");
    el.hidden = !msg;
  }

  // ---------- offline storage: outbox + last-known snapshot ----------
  // Unsent expenses wait in the outbox. The snapshot is a read-only copy of the
  // last data fetched, shown when the server cannot be reached. Both live in
  // localStorage; the service worker never caches /api/ responses.
  const OUTBOX_KEY = "spendit.outbox.v1";
  const SNAPSHOT_KEY = "spendit.snapshot.v1";
  // Written (with a timestamp) after this tab changes data on the server, so
  // other open tabs get a `storage` event and refresh.
  const CHANGED_KEY = "spendit.changed.v1";

  function notifyOtherTabs() {
    try {
      localStorage.setItem(CHANGED_KEY, String(Date.now()));
    } catch (_err) {
      // Best effort: the other tab still catches up on its next refresh.
    }
  }
  // Most recent trend buckets kept per period, to bound the snapshot's size.
  const SNAPSHOT_MAX_BUCKETS = 120;
  let flushingOutbox = false;
  // client_ids the most recent flush pass actually stored on the server.
  let lastPassStored = new Set();
  // The banner button is working on a click (probing, syncing, refreshing).
  let bannerBusy = false;
  let outboxNotice = "";

  // Idempotency key sent with every create, so a retry after a lost response
  // (or a second sync attempt) can never store the same expense twice.
  function newClientId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    // randomUUID needs a secure context; plain-HTTP LAN installs land here.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function readOutbox() {
    try {
      const raw = localStorage.getItem(OUTBOX_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_err) {
      return [];
    }
  }

  function writeOutbox(items) {
    const data = JSON.stringify(items);
    try {
      localStorage.setItem(OUTBOX_KEY, data);
      return true;
    } catch (_err) {
      // Unsent entries matter more than the read-only snapshot: free it, retry.
      try {
        localStorage.removeItem(SNAPSHOT_KEY);
        localStorage.setItem(OUTBOX_KEY, data);
        return true;
      } catch (err) {
        console.warn("Could not persist offline outbox:", err);
        return false;
      }
    }
  }

  function readSnapshot() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || "null");
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_err) {
      return null;
    }
  }

  // Each part (list, one summary per period) carries its own savedAt, so the
  // "showing data saved …" notice is accurate for whatever is on screen.
  function saveSnapshot(patch) {
    const next = { ...(readSnapshot() || {}), ...patch };
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(next));
    } catch (_err) {
      // Over quota: the snapshot is a convenience, so losing it is fine.
    }
  }

  // Saves an unlimited trend (see warmSummarySnapshots) as the offline copy
  // for its period, cut down to the most recent buckets.
  function saveSummarySnapshot(summary) {
    const buckets = (summary.by_period || []).map((p) => p.period).sort();
    const keep = new Set(buckets.slice(-SNAPSHOT_MAX_BUCKETS));
    const snap = readSnapshot();
    saveSnapshot({
      summaries: {
        ...((snap && snap.summaries) || {}),
        [summary.period]: {
          savedAt: new Date().toISOString(),
          period: summary.period,
          // Whether older buckets were dropped, i.e. whether the oldest month
          // or year in the copy may be incomplete.
          trimmed: buckets.length > keep.size,
          by_period: (summary.by_period || []).filter((p) => keep.has(p.period)),
          by_period_category: (summary.by_period_category || []).filter((r) =>
            keep.has(r.period)
          ),
        },
      },
    });
  }

  // Whether older buckets were dropped from a saved trend, so that the oldest
  // month or year in it may be incomplete. (Copies written before the flag
  // existed are judged by their size.)
  function copyIsTrimmed(saved) {
    if (typeof saved.trimmed === "boolean") return saved.trimmed;
    return (saved.by_period || []).length >= SNAPSHOT_MAX_BUCKETS;
  }

  // Rebuild a report from the saved copy, or null when it cannot be. The copy
  // is the unlimited trend of a period, so the report of any month (Daily) or
  // year (Monthly) is cut out of it.
  //
  // Without `windowKey` it is the report of the current month or year, with
  // the headline recomputed for today's bucket: a copy saved yesterday is
  // never shown as today's total, and after the month or year has turned the
  // rows of the old one are not shown under the new one's name.
  //
  // With `windowKey` (a month or year the user picked) it is that month's or
  // year's report, with the whole month or year as its headline. It is only
  // served when the copy is known to cover it; a month or year with nothing
  // in it is then a valid, empty report.
  function summaryFromSnapshot(period, windowKey = null) {
    const snap = readSnapshot();
    const saved = snap && snap.summaries && snap.summaries[period];
    if (!saved || !Array.isArray(saved.by_period_category)) return null;
    const kind = windowKind(period);
    if (windowKey && !kind) return null;
    const prefix = kind ? windowKey || currentWindowKey(kind) : "";
    const inScope = (row) => row.period.startsWith(prefix);
    const all = saved.by_period || [];
    const byPeriod = all.filter(inScope);
    const byPeriodCategory = saved.by_period_category.filter(inScope);
    const before = all.filter((row) => kind && row.period < prefix);
    if (windowKey) {
      // A window is only trusted when the copy is complete or reaches back
      // past it.
      if (copyIsTrimmed(saved) && !before.length) return null;
    }
    const byCategory = windowKey
      ? aggregatePeriodCategoryRows(byPeriodCategory)
      : categoriesForBucket(byPeriodCategory, currentBucketKey(period));
    // The bucket the window's first one is compared with.
    const previous = before.length ? before.reduce((a, b) => (a.period > b.period ? a : b)) : null;
    return {
      summary: {
        period,
        previous_period: previous,
        by_period: byPeriod,
        by_period_category: byPeriodCategory,
        by_category: byCategory,
        grand_total: byCategory.reduce((acc, c) => acc + c.total, 0),
      },
      savedAt: saved.savedAt || null,
    };
  }

  // The months and years that have spending, read off an unlimited monthly
  // trend (a live response or the saved copy).
  function knownWindowsFrom(monthlySummary) {
    const months = (monthlySummary.by_period || []).map((p) => p.period);
    return { month: months, year: [...new Set(months.map((m) => m.slice(0, 4)))] };
  }

  function setKnownWindows(known) {
    const changed = !state.knownLoaded || JSON.stringify(known) !== JSON.stringify(state.known);
    state.known = known;
    state.knownLoaded = true;
    // Only on a real change: this also runs after every background refresh,
    // which must not rebuild what the user is looking at.
    if (!changed) return;
    syncWindowNav();
    // The empty-state wording depends on whether anything is recorded after
    // the month or year on screen.
    if (state.lastSummary && !$("#category-empty").hidden) renderFromState();
  }

  let warmSeq = 0;

  // After each successful refresh, fetch the unlimited trend of every period
  // and keep it as the offline copy, so any report can be rebuilt with no
  // connection. The monthly one also tells which months and years have
  // spending, for the picker.
  async function warmSummarySnapshots() {
    const seq = ++warmSeq;
    const periods = ["daily", "monthly", "yearly"];
    const results = await Promise.allSettled(periods.map((period) => API.summary(period)));
    // A newer batch has started; its results are the ones that count.
    if (seq !== warmSeq) return;
    results.forEach((result, index) => {
      if (result.status !== "fulfilled") return;
      saveSummarySnapshot(result.value);
      if (periods[index] === "monthly") setKnownWindows(knownWindowsFrom(result.value));
    });
    // Any failure leaves part of the copy older than the screen, so the
    // retry timer runs the refresh (and this) again.
    state.warmFailed = results.some((result) => result.status !== "fulfilled");
    syncOfflineBanner();
  }

  // Keeps the copy at least as fresh as the screen: the rows of the month or
  // year just shown replace the ones the copy holds for it. (The copy itself
  // is rebuilt by warmSummarySnapshots; this covers the time until it has.)
  function patchSummarySnapshot(summary, windowKey) {
    if (!windowKey) {
      // No window: this is an unlimited trend (Yearly), i.e. a whole copy.
      saveSummarySnapshot(summary);
      return;
    }
    const snap = readSnapshot();
    const saved = snap && snap.summaries && snap.summaries[summary.period];
    if (!saved || !Array.isArray(saved.by_period) || !Array.isArray(saved.by_period_category)) {
      return;
    }
    // Only inside what the copy already covers. Adding an older month to a
    // trimmed copy would make everything between it and the copy's real start
    // look covered, and be shown as empty.
    if (copyIsTrimmed(saved) && !saved.by_period.some((row) => row.period < windowKey)) return;
    // Only rows of this window, whatever came back: a server that predates
    // `month` / `year` ignores them and answers with the whole trend, which
    // would otherwise be stored on top of what the copy already holds.
    const inside = (row) => row.period.startsWith(windowKey);
    const outside = (row) => !inside(row);
    saveSnapshot({
      summaries: {
        ...snap.summaries,
        [summary.period]: {
          // `savedAt` stays: it says how old the copy as a whole is, and the
          // other months and years in it are no fresher than before.
          ...saved,
          by_period: [
            ...saved.by_period.filter(outside),
            ...(summary.by_period || []).filter(inside),
          ],
          by_period_category: [
            ...saved.by_period_category.filter(outside),
            ...(summary.by_period_category || []).filter(inside),
          ],
        },
      },
    });
  }

  function enqueueExpense(payload) {
    const items = readOutbox();
    const localId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    items.unshift({ localId, payload, queuedAt: new Date().toISOString() });
    if (!writeOutbox(items)) return false;
    // Ask the browser not to evict site storage while entries are unsent.
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      navigator.storage.persist().catch(() => {});
    }
    outboxNotice = "";
    state.page = 1;
    outboxChanged();
    return true;
  }

  function removeOutboxItem(localId) {
    const next = readOutbox().filter((it) => it.localId !== localId);
    // The previous notice was about the queue as it stood before this.
    outboxNotice = writeOutbox(next) ? "" : "Could not update offline queue storage.";
    outboxChanged();
  }

  // One timer retries whatever is still pending while the app stays open: a
  // queue whose last pass was paused, or data that could not be loaded. It
  // runs syncAndRefresh() after 30 s, doubling to 5 min for as long as the
  // problem lasts; a timer that is already pending keeps its slot, so a burst
  // of failures does not push the retry back. navigator.onLine plays no part:
  // with no network the attempt simply fails at once.
  const RETRY_MIN_MS = 30 * 1000;
  const RETRY_MAX_MS = 5 * 60 * 1000;
  let retryTimer = null;
  let retryDelay = RETRY_MIN_MS;
  let queueNeedsRetry = false;

  // Something on screen is missing or out of date and a refresh could fix it.
  function needsData() {
    return Boolean(
      state.stale.list ||
        state.stale.report ||
        state.listFailed ||
        state.reportFailed ||
        state.warmFailed
    );
  }

  function updateRetryTimer() {
    // Behind an auth wall only the user can fix things (the Sign in button);
    // retrying would at best fail again and at worst re-open the browser's
    // own credentials prompt every cycle.
    if (state.authRequired || (!queueNeedsRetry && !needsData())) {
      clearTimeout(retryTimer);
      retryTimer = null;
      retryDelay = RETRY_MIN_MS;
      return;
    }
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      syncAndRefresh();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
  }

  function outboxChanged() {
    syncOfflineBanner();
    renderListPage();
    // Queued entries shift which server rows belong on the page, so anything
    // other than the first page needs a different slice from the server.
    if (listWindow().serverOffset !== state.listOffset) refreshList();
    syncCategorySuggestions();
  }

  function formatSavedAt(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "earlier";
    const sameDay = localIsoDate(d) === localIsoDate();
    return d.toLocaleString(undefined, {
      ...(sameDay ? {} : { month: "short", day: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
    });
  }

  function updateAppBadge(count) {
    if (typeof navigator.setAppBadge !== "function") return;
    (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
  }

  function syncOfflineBanner() {
    const banner = $("#offline-banner");
    const text = $("#offline-banner-text");
    const syncBtn = $("#sync-now-btn");
    if (!banner || !text || !syncBtn) return;

    const queued = readOutbox().length;
    // navigator.onLine only words the message. It is false on a machine with
    // no network even when the server is on localhost and answering, so
    // nothing is said (or held back) unless a request actually failed or an
    // entry is actually waiting.
    const offline = navigator.onLine === false;
    const stale = state.stale.list || state.stale.report;
    const authNeeded = state.authRequired;
    const unreachable = needsData();
    const entries = queued === 1 ? "entry" : "entries";

    const parts = [];
    if (authNeeded) parts.push("Your sign-in has expired.");
    else if (offline && (unreachable || queued)) parts.push("You are offline.");
    else if (unreachable) parts.push("Can't reach the server.");
    if (stale) parts.push(`Showing data saved ${formatSavedAt(stale)}.`);
    if (queued) parts.push(`${queued} ${entries} ${offline ? "queued" : "waiting"} to sync.`);
    else if (offline && unreachable && !authNeeded) {
      parts.push("New entries will sync when reconnected.");
    }
    if (outboxNotice) parts.push(outboxNotice);

    text.textContent = parts.join(" ");
    banner.hidden = parts.length === 0;
    syncBtn.hidden = !(authNeeded || queued > 0 || unreachable);
    syncBtn.disabled = flushingOutbox || bannerBusy;
    if (flushingOutbox) syncBtn.textContent = "Syncing…";
    else if (bannerBusy) syncBtn.textContent = "Checking…";
    else if (authNeeded) syncBtn.textContent = "Sign in";
    else syncBtn.textContent = queued > 0 ? "Sync now" : "Retry";
    updateAppBadge(queued);
    // Whatever just changed what the banner says (including an auth wall
    // appearing or clearing on any request) may also change what is pending.
    updateRetryTimer();
  }

  // Sends queued entries and resolves to how many left the queue (stored, or
  // dropped as invalid). Callers refresh the screen when that is non-zero;
  // this function does not.
  async function runFlushPass() {
    if (flushingOutbox) {
      syncOfflineBanner();
      return 0;
    }
    // A notice from the previous pass has been on screen since then.
    outboxNotice = "";
    // Entries queued by versions of the app that predate client_id get one
    // now, and it is persisted before the first attempt so a retry reuses it.
    const stored = readOutbox();
    const unkeyed = stored.filter((it) => it && it.payload && !it.payload.client_id);
    if (unkeyed.length) {
      for (const it of unkeyed) it.payload.client_id = newClientId();
      writeOutbox(stored);
    }
    // Snapshot oldest-first (FIFO) so SQLite id DESC preserves creation order.
    const toProcess = [...readOutbox()].reverse();
    if (!toProcess.length) {
      queueNeedsRetry = false;
      updateRetryTimer();
      syncOfflineBanner();
      return 0;
    }

    flushingOutbox = true;
    lastPassStored = new Set();
    syncOfflineBanner();
    let synced = 0;
    let droppedInvalid = 0;
    let rejected = 0;
    let pausedOn = 0;
    let paused = false;

    for (const item of toProcess) {
      // Skip items discarded by the user while an earlier POST was in flight.
      if (!readOutbox().some((x) => x.localId === item.localId)) continue;
      try {
        await API.create(item.payload);
        const next = readOutbox().filter((x) => x.localId !== item.localId);
        if (!writeOutbox(next)) {
          // The entry stays queued, but its client_id makes the retry a no-op.
          outboxNotice = "Synced an entry, but could not update the offline queue.";
          break;
        }
        synced += 1;
        lastPassStored.add(item.payload.client_id);
      } catch (err) {
        if (err.status === 401 || err.status === 403) {
          // One refused entry must not hold up the rest of the queue.
          // An auth wall blocks every request; a proxy refusing this one body
          // does not. Only a clean read proves it was just this entry.
          if ((await probeServer()) !== "ok") {
            paused = true;
            break;
          }
          console.error("Queued expense refused:", err);
          rejected += 1;
          continue;
        }
        // Nothing is wrong with this entry: stop, and try the queue again later.
        if (isRetryable(err)) {
          paused = true;
          pausedOn = err.status || 0;
          break;
        }
        if (err.status === 422) {
          // The server will never accept this payload; keeping it would only
          // make every future sync fail the same way.
          console.warn("Dropped invalid queued expense:", err);
          writeOutbox(readOutbox().filter((x) => x.localId !== item.localId));
          droppedInvalid += 1;
          continue;
        }
        // Any other 4xx is specific to this entry (e.g. 413 from a proxy).
        // Leave it for the user to discard, but let the rest of the queue through.
        console.error("Queued expense rejected:", err);
        rejected += 1;
      }
    }

    const notices = [];
    if (droppedInvalid > 0) {
      notices.push(
        `Dropped ${droppedInvalid} invalid queued ${droppedInvalid === 1 ? "entry" : "entries"}.`
      );
    }
    if (rejected > 0) {
      notices.push(
        `The server rejected ${rejected} queued ${rejected === 1 ? "entry" : "entries"}; ` +
          "discard or retry."
      );
    }
    if (notices.length) {
      outboxNotice = notices.join(" ");
      toast(outboxNotice, "error");
    } else if (pausedOn) {
      // Reads may still work when writes fail, so say why nothing was sent.
      outboxNotice = `Sync paused: the server answered ${pausedOn}. It will retry.`;
    }

    flushingOutbox = false;
    // A paused pass is retried on the timer, and so is anything queued while
    // this pass was running (it was not part of the snapshot). Entries the
    // server refused would be refused again, and are left for the user.
    const inThisPass = new Set(toProcess.map((x) => x.localId));
    queueNeedsRetry = paused || readOutbox().some((x) => !inThisPass.has(x.localId));
    updateRetryTimer();
    // Sent entries are server rows now; keeping the combined total unchanged
    // stops listWindow() from clamping the page before the refresh lands.
    state.listTotal += synced;
    syncOfflineBanner();
    renderListPage();
    return synced + droppedInvalid;
  }

  // One tab flushes at a time; resolves to what runFlushPass() resolves to.
  // Never rejects: callers refresh the screen afterwards, and that must not
  // depend on the queue. (Browsers that block site storage refuse Web Locks
  // with a SecurityError; there is no queue to protect in that case.)
  async function flushOutbox() {
    try {
      if (navigator.locks && typeof navigator.locks.request === "function") {
        return await navigator.locks.request("spendit-outbox", { ifAvailable: true }, (lock) => {
          if (lock) return runFlushPass();
          // Held by this tab's own pass: that pass arranges its own retry.
          if (flushingOutbox) return 0;
          // Another tab is sending. It may be closed before it finishes, so
          // this tab keeps a retry of its own pending while entries remain.
          queueNeedsRetry = readOutbox().length > 0;
          updateRetryTimer();
          return 0;
        });
      }
      return await runFlushPass();
    } catch (err) {
      console.warn("Could not flush the offline queue:", err);
      flushingOutbox = false;
      return 0;
    }
  }

  // Send what is queued, then load fresh data once (which includes whatever
  // was just sent).
  async function syncAndRefresh() {
    await flushOutbox();
    await refreshAll();
  }

  // ---------- category suggestions ----------
  function buildCategoryPool() {
    const seen = new Set();
    const pool = [];
    const queuedCats = readOutbox()
      .map((it) => it && it.payload && it.payload.category)
      .filter(Boolean);
    for (const cat of [...queuedCats, ...state.categories]) {
      const norm = normalizeCategory(cat);
      const key = norm.toLowerCase();
      if (!norm || seen.has(key)) continue;
      seen.add(key);
      pool.push({ name: norm, isExisting: true });
    }
    for (const cat of DEFAULT_CATEGORIES) {
      const key = cat.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      pool.push({ name: cat, isExisting: false });
    }
    return pool;
  }

  function updateCategoryDatalist(pool) {
    const dl = $("#category-options");
    if (!dl) return;
    dl.innerHTML = "";
    for (const item of pool) {
      const opt = document.createElement("option");
      opt.value = item.name;
      dl.appendChild(opt);
    }
  }

  // Rebuilds the suggestion chips. The chips are replaced, so whichever one
  // has focus is focused again afterwards. `focusChip` names the chip that is
  // about to receive focus when the caller knows it (see the blur handler).
  function syncCategorySuggestions(focusChip = null) {
    const input = $("#category");
    const box = $("#category-suggestions");
    const hint = $("#category-hint");
    if (!input || !box || !hint) return;

    const wantsChipFocus = typeof focusChip === "string";
    let activeChipName = wantsChipFocus ? focusChip : null;
    if (
      !wantsChipFocus &&
      document.activeElement &&
      box.contains(document.activeElement) &&
      document.activeElement.dataset.catName
    ) {
      activeChipName = document.activeElement.dataset.catName;
    }

    const pool = buildCategoryPool();
    updateCategoryDatalist(pool);

    const queryRaw = input.value;
    const queryNorm = normalizeCategory(queryRaw);
    const queryKey = queryNorm.toLowerCase();

    const exactMatch = queryKey ? pool.find((c) => c.name.toLowerCase() === queryKey) : null;

    let ranked;
    if (!queryKey) {
      ranked = pool.slice(0, 10);
    } else {
      const exact = [];
      const prefix = [];
      const sub = [];
      for (const item of pool) {
        const key = item.name.toLowerCase();
        if (key === queryKey) exact.push(item);
        else if (key.startsWith(queryKey)) prefix.push(item);
        else if (key.includes(queryKey)) sub.push(item);
      }
      ranked = [...exact, ...prefix, ...sub].slice(0, 8);
    }

    box.innerHTML = "";
    let focusTarget = null;
    for (const item of ranked) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cat-chip";
      btn.dataset.catName = item.name;
      btn.setAttribute("role", "option");
      const isSelected = Boolean(exactMatch && exactMatch.name === item.name);
      btn.setAttribute("aria-selected", isSelected ? "true" : "false");
      if (item.isExisting) btn.classList.add("is-existing");
      if (isSelected) btn.classList.add("is-active");
      if (activeChipName && activeChipName === item.name) focusTarget = btn;

      const label = document.createElement("span");
      label.textContent = item.name;
      btn.appendChild(label);

      if (item.isExisting) {
        const tag = document.createElement("span");
        tag.className = "cat-chip__tag";
        tag.textContent = "Existing";
        btn.appendChild(tag);
      }

      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        input.value = item.name;
        syncCategorySuggestions();
      });
      btn.addEventListener("click", () => {
        input.value = item.name;
        syncCategorySuggestions();
      });
      box.appendChild(btn);
    }
    // The chip focus was heading for may be gone after the rebuild; the first
    // chip keeps keyboard focus inside the form instead of dropping it.
    if (!focusTarget && wantsChipFocus) focusTarget = box.querySelector("button");
    if (focusTarget) focusTarget.focus();

    if (!queryKey) {
      hint.textContent = "";
      hint.className = "cat-hint";
    } else if (exactMatch && exactMatch.isExisting) {
      hint.textContent = `Matches existing category "${exactMatch.name}"`;
      hint.className = "cat-hint";
    } else if (exactMatch) {
      hint.textContent = `Will be saved as "${exactMatch.name}"`;
      hint.className = "cat-hint is-new";
    } else {
      hint.textContent = `Will create "${queryNorm}"`;
      hint.className = "cat-hint is-new";
    }
  }

  function initCategoryInput() {
    const input = $("#category");
    if (!input) return;
    const box = $("#category-suggestions");
    input.addEventListener("input", () => syncCategorySuggestions());
    input.addEventListener("blur", (e) => {
      const normalized = normalizeCategory(input.value);
      if (input.value !== normalized) input.value = normalized;
      // Tabbing forward lands on a chip, and the rebuild below replaces that
      // chip while focus is on its way to it. Say which one, so focus follows.
      const next = e.relatedTarget;
      const toChip = next && box && box.contains(next) ? next.dataset.catName || "" : null;
      syncCategorySuggestions(toChip);
    });
    syncCategorySuggestions();
  }

  async function refreshCategories() {
    try {
      const cats = await API.categories();
      state.categories = Array.isArray(cats) ? cats : [];
      saveSnapshot({ categories: state.categories });
    } catch (err) {
      const snap = readSnapshot();
      if (!state.categories.length && snap && Array.isArray(snap.categories)) {
        state.categories = snap.categories;
      }
    }
    syncCategorySuggestions();
  }

  // ---------- form ----------
  let pendingPhoto = null;

  function resizeImageFile(file, maxEdge = 480, quality = 0.72) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read file"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Could not decode image"));
        img.onload = () => {
          const ratio = Math.min(1, maxEdge / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * ratio));
          const h = Math.max(1, Math.round(img.height * ratio));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          // JPEG has no alpha; without this, transparent areas come out black.
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          try {
            resolve(canvas.toDataURL("image/jpeg", quality));
          } catch (err) {
            reject(err);
          }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function setPhotoStatus(msg, kind = "") {
    const el = $("#photo-status");
    if (!el) return;
    el.textContent = msg;
    el.className = "photo-status" + (kind ? ` is-${kind}` : "");
  }

  // Bumped whenever the selection changes, so a resize that finishes late
  // cannot attach its result to a form that has since been cleared or reused.
  let photoJob = 0;
  let photoBusy = false;

  function clearPhoto() {
    photoJob += 1;
    photoBusy = false;
    pendingPhoto = null;
    const input = $("#photo-input");
    if (input) input.value = "";
    const preview = $("#photo-preview");
    const img = $("#photo-preview-img");
    if (img) img.removeAttribute("src");
    if (preview) preview.hidden = true;
    setPhotoStatus("");
  }

  function initPhotoInput() {
    const input = $("#photo-input");
    const preview = $("#photo-preview");
    const previewImg = $("#photo-preview-img");
    const clearBtn = $("#photo-clear");
    const pickBtn = $("#photo-btn");
    if (!input || !preview || !previewImg || !clearBtn || !pickBtn) return;

    pickBtn.addEventListener("click", () => input.click());

    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (!file.type.startsWith("image/")) {
        setPhotoStatus("Pick an image file.", "error");
        input.value = "";
        return;
      }
      const job = ++photoJob;
      photoBusy = true;
      try {
        setPhotoStatus("Resizing…");
        const dataUrl = await resizeImageFile(file);
        if (job !== photoJob) return;
        photoBusy = false;
        pendingPhoto = dataUrl;
        previewImg.src = dataUrl;
        preview.hidden = false;
        const approxKb = Math.round((dataUrl.length * 0.75) / 1024);
        setPhotoStatus(`Attached (~${approxKb} KB)`);
      } catch (err) {
        if (job !== photoJob) return;
        console.error(err);
        clearPhoto();
        setPhotoStatus("Could not process image.", "error");
      }
    });

    clearBtn.addEventListener("click", clearPhoto);
  }

  // An installed app can stay open across midnight, so "today" is re-read
  // whenever the form is shown rather than fixed at startup.
  function syncFormDate() {
    const today = localIsoDate();
    const el = $("#spent_at");
    el.max = today;
    if (!el.value) el.value = today;
  }

  function initForm() {
    syncFormDate();
    initCategoryInput();
    initPhotoInput();

    const saveBtn = $("#save-btn");
    let saving = false;
    // The last attempted entry while it is still in the form (see below).
    let heldAttempt = null;

    $("#expense-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (saving) return;
      if (photoBusy) {
        // Saving now would silently drop the photo that is still resizing.
        setStatus("Still preparing the photo — try again in a moment.", "error");
        return;
      }
      const form = e.currentTarget;
      const categoryEl = $("#category");
      const normalizedCat = normalizeCategory(categoryEl.value);
      categoryEl.value = normalizedCat;

      const entry = {
        amount: parseFloat($("#amount").value),
        category: normalizedCat,
        note: $("#note").value.trim() || null,
        photo: pendingPhoto || null,
        spent_at: $("#spent_at").value || null,
      };
      // Pressing Save again on an entry that is still in the form (an earlier
      // attempt could be neither confirmed nor queued) re-sends the same
      // client_id, so the server cannot store it twice. Edited contents are a
      // different entry and get a new key.
      const fingerprint = JSON.stringify(entry);
      if (!heldAttempt || heldAttempt.fingerprint !== fingerprint) {
        heldAttempt = { fingerprint, clientId: newClientId() };
      }
      const payload = { ...entry, client_id: heldAttempt.clientId };

      if (!payload.category) {
        setStatus("Please enter or pick a category.", "error");
        categoryEl.focus();
        syncCategorySuggestions();
        return;
      }
      if (!payload.amount || payload.amount <= 0) {
        setStatus("Enter a positive amount.", "error");
        $("#amount").focus();
        return;
      }

      const finishSaved = (msg) => {
        heldAttempt = null;
        form.reset();
        syncFormDate();
        clearPhoto();
        syncCategorySuggestions();
        closeSheet();
        toast(msg, "success");
      };

      // The form keeps the entry; if the sheet was closed while the request
      // was in flight, its inline status is hidden, so say it with a toast too.
      const reportSaveProblem = (msg) => {
        setStatus(msg, "error");
        if ($("#add-sheet").hidden) toast(`${msg} The entry is still in the form.`, "error");
        else saveBtn.focus();
      };

      // Queues the entry; false when it could not be stored on the device.
      const tryQueueOffline = () => {
        if (!enqueueExpense(payload)) {
          reportSaveProblem(
            "Could not save offline (storage full). Remove photo or retry online."
          );
          return false;
        }
        finishSaved(
          navigator.onLine === false
            ? "Saved offline — will sync when reconnected."
            : "Saved on this device — will sync when the server responds."
        );
        return true;
      };

      // The request is attempted even when the browser reports no network:
      // that report is wrong whenever the server is on this machine, and a
      // request that cannot go out fails at once and is queued just the same.
      // Block a second tap while the request is in flight.
      // The fields are frozen too: an edit made now would be thrown away
      // when the form is reset after the save.
      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving…";
      form.inert = true;
      // Freezing the form drops focus from the Save button. Park it on the
      // dialog itself: on the Close button, a second Enter would close the sheet.
      if (!$("#add-sheet").hidden) $("#add-sheet .sheet").focus();
      let failure = null;
      try {
        await API.create(payload);
      } catch (err) {
        failure = err || new Error("Request failed");
      } finally {
        saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = "Save";
        form.inert = false;
      }

      if (!failure) {
        // Show the new entry (newest first), and since the server is clearly
        // answering, send anything still waiting in the queue as well.
        state.page = 1;
        notifyOtherTabs();
        finishSaved("Saved.");
        await syncAndRefresh();
      } else if (isRetryable(failure)) {
        // No usable answer (no response, 5xx, auth wall): the server may or
        // may not have stored it. Queue it with the same client_id so the
        // retry cannot create a duplicate.
        if (tryQueueOffline()) {
          // Try once more straight away: it is safe (same client_id), it
          // settles an entry the server did store, and for a 401/403 the pass
          // works out whether that was an auth wall or a refusal of this one
          // entry. If it fails again the retry timer takes over.
          flushOutbox().then((changed) => {
            if (!changed) return;
            // Only if this very entry was stored; a pass can also change the
            // queue by sending other entries or dropping this one as invalid.
            if (lastPassStored.has(payload.client_id)) toast("Saved.", "success");
            refreshAll();
          });
        }
      } else {
        console.error(failure);
        reportSaveProblem("Could not save. Try again.");
      }
    });
  }

  // ---------- navigation: tabs, add sheet, amount masking ----------
  function showView(view) {
    document.querySelectorAll(".view").forEach((el) => {
      const active = el.id === `view-${view}`;
      el.classList.toggle("is-active", active);
      el.hidden = !active;
    });
    document.querySelectorAll(".tab[data-view]").forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("#nav-accounts").classList.toggle("is-active", view === "deposits");
    $("#nav-reports").classList.toggle("is-active", view === "reports");

    if (view === "reports") {
      requestAnimationFrame(() => {
        if (state.categoryChart) state.categoryChart.resize();
        if (state.periodChart) state.periodChart.resize();
      });
    }
  }

  function initTabs() {
    document.querySelectorAll(".tab[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => showView(btn.dataset.view));
    });
    $("#nav-accounts").addEventListener("click", () => showView("deposits"));
    $("#nav-reports").addEventListener("click", () => showView("reports"));
  }

  // Keep Tab inside an open modal so focus cannot wander behind the backdrop.
  function trapFocus(e, container) {
    const focusable = [
      ...container.querySelectorAll("button, input, select, textarea, a[href], [tabindex]"),
    ].filter(
      (el) =>
        !el.disabled && el.tabIndex >= 0 && el.offsetParent !== null && !el.closest("[inert]")
    );
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!container.contains(active)) {
      e.preventDefault();
      first.focus();
    } else if (active === container) {
      // Focus is parked on the dialog itself: step into it, in either direction.
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function restoreFocus(el) {
    if (el && document.contains(el) && typeof el.focus === "function") el.focus();
  }

  let sheetOpener = null;

  function openSheet() {
    if (!$("#add-sheet").hidden) return;
    sheetOpener = document.activeElement;
    $("#add-sheet").hidden = false;
    setStatus("");
    syncFormDate();
    syncCategorySuggestions();
    // The form is frozen while a save is in flight; keep focus in the dialog.
    if ($("#expense-form").inert) $("#add-sheet .sheet").focus();
    else $("#amount").focus();
  }

  function closeSheet() {
    if ($("#add-sheet").hidden) return;
    $("#add-sheet").hidden = true;
    restoreFocus(sheetOpener);
    sheetOpener = null;
  }

  let lightboxOpener = null;

  function openLightbox(src) {
    lightboxOpener = document.activeElement;
    $("#lightbox-img").src = src;
    $("#photo-lightbox").hidden = false;
    $("#lightbox-close").focus();
  }

  function closeLightbox() {
    if ($("#photo-lightbox").hidden) return;
    $("#photo-lightbox").hidden = true;
    $("#lightbox-img").removeAttribute("src");
    restoreFocus(lightboxOpener);
    lightboxOpener = null;
  }

  function initSheet() {
    $("#add-btn").addEventListener("click", openSheet);
    $("#sheet-close").addEventListener("click", closeSheet);
    $("#add-sheet").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeSheet();
    });
    $("#photo-lightbox").addEventListener("click", closeLightbox);
    document.addEventListener("keydown", (e) => {
      const lightboxOpen = !$("#photo-lightbox").hidden;
      const sheetOpen = !$("#add-sheet").hidden;
      if (e.key === "Escape") {
        if (lightboxOpen) closeLightbox();
        else if (sheetOpen) closeSheet();
      } else if (e.key === "Tab") {
        if (lightboxOpen) trapFocus(e, $("#photo-lightbox"));
        else if (sheetOpen) trapFocus(e, $("#add-sheet .sheet"));
      }
    });
  }

  function initEyeToggle() {
    const btn = $("#toggle-amounts");
    if (!btn) return;
    btn.addEventListener("click", () => {
      const hidden = document.body.classList.toggle("amounts-hidden");
      btn.classList.toggle("is-off", hidden);
      btn.setAttribute("aria-pressed", hidden ? "true" : "false");
      btn.setAttribute("aria-label", hidden ? "Show amounts" : "Hide amounts");
      if (state.categoryChart) state.categoryChart.update("none");
      if (state.periodChart) state.periodChart.update("none");
    });
  }

  // ---------- period labels & controls ----------
  // Labels for the current period as of `now`: normally the present moment,
  // or the day the data on screen was fetched when that was an earlier day.
  function periodLabels(now = new Date()) {
    const isToday = localIsoDate(now) === localIsoDate();
    const longDate = now.toLocaleString(undefined, {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
    const monthYear = now.toLocaleString(undefined, {
      month: "long",
      year: "numeric",
    });
    const year = String(now.getFullYear());
    return {
      daily: {
        period: "Daily totals",
        category: `By category \u2014 ${longDate}`,
        total: isToday ? "Today's total" : `${longDate} total`,
      },
      monthly: {
        period: "Monthly totals",
        category: `By category \u2014 ${monthYear}`,
        total: `${monthYear} total`,
      },
      yearly: {
        period: "Yearly totals",
        category: `By category \u2014 ${year}`,
        total: `${year} total`,
      },
    };
  }

  // Title of the trend card. Like every label on the report it follows the
  // data on screen, not a period chip whose request is still pending.
  function applyPeriodLabels() {
    const period = (state.lastSummary && state.lastSummary.period) || state.period;
    const shown = shownWindow();
    const title = periodLabels()[period].period;
    $("#period-title").textContent = shown
      ? `${title} \u2014 ${windowLabel(shown.kind, shown.key)}`
      : title;
  }

  // ---------- the month or year a report covers ----------
  // The daily report shows the days of one month ("month" window) and the
  // monthly report the months of one year ("year" window). The yearly report
  // shows every year and has no window.
  function windowKind(period) {
    return { daily: "month", monthly: "year" }[period] || null;
  }

  function currentWindowKey(kind) {
    return localIsoDate().slice(0, kind === "month" ? 7 : 4);
  }

  function shiftWindow(kind, key, delta) {
    if (kind === "year") return String(Number(key) + delta).padStart(4, "0");
    const [y, m] = key.split("-").map(Number);
    const d = localDate(y, m - 1 + delta);
    return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }

  function windowLabel(kind, key) {
    return kind === "month" ? bucketLabel(key, "monthly") : key;
  }

  // The month or year the picker of `kind` points at.
  function pickedWindowKey(kind) {
    return state.picked[kind] || currentWindowKey(kind);
  }

  // The scope the controls currently ask for. `window` is set only when the
  // report is pointed at a month or year other than the current one; the
  // current one is always null, so it keeps following the calendar.
  function requestedScope() {
    const kind = state.rangePreset === "current" ? windowKind(state.period) : null;
    const picked = kind ? pickedWindowKey(kind) : null;
    return {
      period: state.period,
      rangePreset: state.rangePreset,
      rangeStart: state.rangeStart,
      rangeEnd: state.rangeEnd,
      window: picked && picked !== currentWindowKey(kind) ? picked : null,
    };
  }

  // What to send the API for a scope: the report of one month or year is
  // always asked for by name, the current one included.
  function windowParam(scope) {
    const kind = scope.rangePreset === "current" ? windowKind(scope.period) : null;
    return kind ? scope.window || currentWindowKey(kind) : null;
  }

  // The window of the report on screen as { kind, key, picked }, or null when
  // that report has none (the yearly report, or any date range). `picked` is
  // true when it is not the current month or year.
  function shownWindow() {
    const period = (state.lastSummary && state.lastSummary.period) || state.period;
    const kind = windowKind(period);
    if (!kind || lastCommittedScope.rangePreset !== "current") return null;
    return {
      kind,
      // "Current" is the month or year it was when the data was fetched, not
      // whatever the clock says now.
      key: lastCommittedScope.windowKey || currentWindowKey(kind),
      picked: Boolean(lastCommittedScope.window),
    };
  }

  // The picker is a control, so it shows what the user picked (state), even
  // while that request is pending.
  function syncWindowNav() {
    const nav = $("#window-nav");
    const select = $("#window-select");
    if (!nav || !select) return;
    const kind = state.rangePreset === "current" ? windowKind(state.period) : null;
    nav.hidden = !kind;
    if (!kind) return;

    const current = currentWindowKey(kind);
    const picked = pickedWindowKey(kind);
    // Newest first. Months or years after the current one appear only when
    // something is recorded in them (the API accepts future dates).
    const keys = [...new Set([current, picked, ...state.known[kind]])].sort().reverse();
    // Rebuilt only when the list changes, so a background refresh does not
    // close a picker the user has open.
    const signature = `${kind}:${keys.join(",")}`;
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature;
      select.innerHTML = "";
      for (const key of keys) {
        const opt = document.createElement("option");
        opt.value = key;
        opt.textContent = windowLabel(kind, key);
        select.appendChild(opt);
      }
      select.setAttribute(
        "aria-label",
        kind === "month" ? "Month shown in the daily report" : "Year shown in the monthly report"
      );
      $("#window-prev").setAttribute("aria-label", `Previous ${kind}`);
      $("#window-next").setAttribute("aria-label", `Next ${kind}`);
    }
    select.value = picked;
    // Stepping stops at the oldest and newest month or year that is listed;
    // empty ones in between are still reachable. Until the list has loaded
    // there is no "oldest" to stop at.
    $("#window-prev").disabled = state.knownLoaded && picked <= keys[keys.length - 1];
    $("#window-next").disabled = picked >= keys[0];
  }

  // Points the report in `state.period` at another month or year.
  function setReportWindow(key) {
    const kind = windowKind(state.period);
    if (!kind) return Promise.resolve();
    state.picked[kind] = key === currentWindowKey(kind) ? null : key;
    syncWindowNav();
    return refreshReport();
  }

  function currentBucketKey(period, now = new Date()) {
    if (period === "daily") return localIsoDate(now);
    if (period === "monthly") {
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    }
    return String(now.getFullYear());
  }

  function shortDateLabel(iso) {
    const d = new Date(`${iso}T00:00:00`);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, { month: "short", day: "numeric" });
  }

  function shortBucketLabel(bucket, period = (state.lastSummary && state.lastSummary.period) || state.period) {
    if (period === "daily") return shortDateLabel(bucket);
    if (period === "monthly") {
      const [y, m] = bucket.split("-");
      const d = localDate(Number(y), Number(m) - 1);
      if (Number.isNaN(d.getTime())) return bucket;
      return d.toLocaleString(undefined, { month: "short" }) + ` '${String(y).slice(-2)}`;
    }
    return bucket;
  }

  function bucketLabel(bucket, period = (state.lastSummary && state.lastSummary.period) || state.period) {
    if (period === "daily") {
      const d = new Date(`${bucket}T00:00:00`);
      if (Number.isNaN(d.getTime())) return bucket;
      return d.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric" });
    }
    if (period === "monthly") {
      const [y, m] = bucket.split("-");
      const d = localDate(Number(y), Number(m) - 1);
      if (Number.isNaN(d.getTime())) return bucket;
      return d.toLocaleString(undefined, { month: "long", year: "numeric" });
    }
    return bucket;
  }

  // Everything that describes the rendered report reads lastCommittedScope
  // (what the data on screen was fetched for), never the controls in `state`,
  // which may hold a selection whose request is still pending or has failed.

  // True when the report on screen is limited to a date range, in which case
  // the server filtered the trend too and "no rows" says nothing about history.
  function shownRangeIsFiltered() {
    return !["current", "all"].includes(lastCommittedScope.rangePreset);
  }

  // What to say when the trend on screen has no rows, given what it covers.
  function emptyTrendMessage(unscopedMessage) {
    if (shownRangeIsFiltered()) return "No spending recorded in this range.";
    const shown = shownWindow();
    if (shown) return `No spending recorded in ${windowLabel(shown.kind, shown.key)}.`;
    return unscopedMessage;
  }

  // Label for the range of the data on screen.

  function rangeLabel() {
    const shown = lastCommittedScope;
    if (shown.rangePreset === "7d") return "Last 7 days";
    if (shown.rangePreset === "30d") return "Last 30 days";
    if (shown.rangePreset === "all") return "All time";
    if (shown.rangePreset === "custom") {
      const s = shown.rangeStart ? shortDateLabel(shown.rangeStart) : "Start";
      const e = shown.rangeEnd ? shortDateLabel(shown.rangeEnd) : "Today";
      return `${s} – ${e}`;
    }
    return null;
  }

  function syncRangeUi() {
    const labelEl = $("#range-btn-label");
    const btn = $("#range-btn");
    const active = state.rangePreset !== "current";
    if (btn) btn.classList.toggle("is-active", active);
    if (labelEl) {
      if (state.rangePreset === "7d") labelEl.textContent = "7d";
      else if (state.rangePreset === "30d") labelEl.textContent = "30d";
      else if (state.rangePreset === "all") labelEl.textContent = "All";
      else if (state.rangePreset === "custom") labelEl.textContent = "Filtered";
      else labelEl.textContent = "Range";
    }
    document.querySelectorAll(".preset-pill[data-range-preset]").forEach((pill) => {
      pill.classList.toggle("is-active", pill.dataset.rangePreset === state.rangePreset);
    });
    const startEl = $("#report-start");
    const endEl = $("#report-end");
    if (startEl) startEl.value = state.rangeStart || "";
    if (endEl) endEl.value = state.rangeEnd || "";
    syncWindowNav();
  }

  function setPeriod(period) {
    state.period = period;
    document.querySelectorAll(".chip[data-period]").forEach((btn) => {
      const active = btn.dataset.period === period;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    syncWindowNav();
    return refreshReport();
  }

  function setReportForm(form) {
    state.reportForm = form;
    const isCharts = form === "charts";
    $("#report-form-charts").hidden = !isCharts;
    $("#report-form-table").hidden = isCharts;
    document.querySelectorAll(".form-toggle__btn[data-report-form]").forEach((btn) => {
      const active = btn.dataset.reportForm === form;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (isCharts) {
      requestAnimationFrame(() => {
        if (state.categoryChart) state.categoryChart.resize();
        if (state.periodChart) state.periodChart.resize();
      });
    }
  }

  function initReportControls() {
    document.querySelectorAll(".chip[data-period]").forEach((btn) => {
      btn.addEventListener("click", () => setPeriod(btn.dataset.period));
    });

    const windowSelect = $("#window-select");
    const stepWindow = (delta) =>
      setReportWindow(shiftWindow(windowKind(state.period), windowSelect.value, delta));
    windowSelect.addEventListener("change", () => setReportWindow(windowSelect.value));
    $("#window-prev").addEventListener("click", () => stepWindow(-1));
    $("#window-next").addEventListener("click", () => stepWindow(1));

    document.querySelectorAll(".form-toggle__btn[data-report-form]").forEach((btn) => {
      btn.addEventListener("click", () => setReportForm(btn.dataset.reportForm));
    });

    document.querySelectorAll(".mini-switch__btn[data-cat-chart]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.catChartType = btn.dataset.catChart;
        document.querySelectorAll(".mini-switch__btn[data-cat-chart]").forEach((b) => {
          const active = b.dataset.catChart === state.catChartType;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
        });
        renderFromState();
      });
    });

    document.querySelectorAll(".mini-switch__btn[data-trend-chart]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.trendChartType = btn.dataset.trendChart;
        document.querySelectorAll(".mini-switch__btn[data-trend-chart]").forEach((b) => {
          const active = b.dataset.trendChart === state.trendChartType;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
        });
        if (state.lastSummary) renderPeriodChart(state.lastSummary);
      });
    });

    const rangeBtn = $("#range-btn");
    const rangePanel = $("#range-panel");
    if (rangeBtn && rangePanel) {
      rangeBtn.addEventListener("click", () => {
        const nextHidden = !rangePanel.hidden;
        rangePanel.hidden = nextHidden;
        rangeBtn.setAttribute("aria-expanded", nextHidden ? "false" : "true");
      });
    }

    document.querySelectorAll(".preset-pill[data-range-preset]").forEach((pill) => {
      pill.addEventListener("click", async () => {
        const preset = pill.dataset.rangePreset;
        state.rangePreset = preset;
        // Rolling presets get their dates in refreshReport().
        state.rangeStart = null;
        state.rangeEnd = null;
        syncRangeUi();
        await refreshReport();
      });
    });

    const onCustomDate = async () => {
      const start = $("#report-start").value || null;
      const end = $("#report-end").value || null;
      if (start && end && start > end) {
        state.rangeStart = end;
        state.rangeEnd = start;
      } else {
        state.rangeStart = start;
        state.rangeEnd = end;
      }
      state.rangePreset = state.rangeStart || state.rangeEnd ? "custom" : "current";
      syncRangeUi();
      await refreshReport();
    };
    $("#report-start").addEventListener("change", onCustomDate);
    $("#report-end").addEventListener("change", onCustomDate);

    $("#reset-scope-btn").addEventListener("click", async () => {
      if (state.selectedBucket) {
        state.selectedBucket = null;
        renderFromState();
        if (state.lastSummary) renderPeriodChart(state.lastSummary);
        return;
      }
      state.rangePreset = "current";
      state.rangeStart = null;
      state.rangeEnd = null;
      syncRangeUi();
      await refreshReport();
    });

    $("#export-csv-btn").addEventListener("click", exportReportCsv);
  }

  // ---------- expense list ----------
  function formatReceiptDate(iso) {
    const d = new Date(`${iso}T00:00:00`);
    if (Number.isNaN(d.getTime())) return iso;
    const day = d.toLocaleString(undefined, { weekday: "short" }).toUpperCase();
    const dd = String(d.getDate()).padStart(2, "0");
    const mon = d.toLocaleString(undefined, { month: "short" }).toUpperCase();
    const yy = d.getFullYear();
    return `${day} ${dd} ${mon} ${yy}`;
  }

  // Which slice of the combined list (queued entries first, then server rows)
  // a page shows, given the number of rows on the server. Pure: it reads the
  // outbox but changes nothing. `page` is the requested page clamped to the
  // pages that exist.
  function computeListWindow(requestedPage, serverTotal) {
    const queued = readOutbox();
    const total = queued.length + serverTotal;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(Math.max(1, requestedPage), pageCount);
    const startIdx = (page - 1) * PAGE_SIZE;
    const pageQueued = queued.slice(startIdx, startIdx + PAGE_SIZE);
    return {
      page,
      total,
      pageCount,
      pageQueued,
      serverOffset: Math.max(0, startIdx - queued.length),
      serverCount: PAGE_SIZE - pageQueued.length,
    };
  }

  // The window for what is in `state` now; also clamps state.page to it.
  function listWindow() {
    const win = computeListWindow(state.page, state.listTotal);
    state.page = win.page;
    return win;
  }

  function useSavedList() {
    const snap = readSnapshot();
    if (!snap || !snap.list || !Array.isArray(snap.list.items)) return false;
    state.listItems = snap.list.items;
    state.listOffset = 0;
    state.listTotal = Number(snap.list.total) || snap.list.items.length;
    state.listLoaded = true;
    state.listFetchedAt = snap.list.savedAt || null;
    return true;
  }

  // The server-side total for a fetched page, as { total, end }. Normally
  // that is the header value. Without it, a short page marks the end of the
  // list (`end`); until the end is known, a full page claims one more row so
  // "Next" stays available.
  function resolveListTotal(page, offset, knownEnd) {
    if (Number.isFinite(page.total)) return { total: page.total, end: knownEnd };
    const seen = offset + page.items.length;
    if (page.items.length < PAGE_SIZE) return { total: seen, end: seen };
    return { total: knownEnd !== null && knownEnd >= seen ? knownEnd : seen + 1, end: knownEnd };
  }

  let listRequestSeq = 0;

  // Fetches the page in state.page. Everything is worked out in locals and
  // written to `state` only once the rows have arrived, so a failure part-way
  // leaves the list exactly as it was. state.page is re-read on every step:
  // it may change while a fetch is pending (a new entry jumps to page 1).
  async function refreshList() {
    const seq = ++listRequestSeq;
    try {
      let known = { total: state.listTotal, end: state.listEnd };
      let win = computeListWindow(state.page, known.total);
      let page = await API.list(PAGE_SIZE, win.serverOffset);
      if (seq !== listRequestSeq) return;
      known = resolveListTotal(page, win.serverOffset, known.end);
      // Rows may have gone since the last fetch, leaving the requested page
      // past the end; fetch the page that exists instead. Repeated because,
      // without a server total, each empty page only moves the known end back
      // by one page.
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const wanted = computeListWindow(state.page, known.total);
        if (wanted.serverOffset === win.serverOffset) {
          win = wanted;
          break;
        }
        win = wanted;
        page = await API.list(PAGE_SIZE, win.serverOffset);
        if (seq !== listRequestSeq) return;
        known = resolveListTotal(page, win.serverOffset, known.end);
      }
      state.listTotal = known.total;
      state.listEnd = known.end;
      state.page = win.page;
      state.listItems = page.items;
      state.listOffset = win.serverOffset;
      state.listLoaded = true;
      state.listFailed = false;
      state.loadedPage = state.page;
      state.listFetchedAt = new Date().toISOString();
      state.stale.list = null;
      if (win.serverOffset === 0) {
        // Photos stay out of the snapshot: they would eat the storage quota
        // that queued entries need.
        saveSnapshot({
          list: {
            savedAt: state.listFetchedAt,
            items: page.items.map(({ photo, ...rest }) => rest),
            total: known.total,
          },
        });
      }
    } catch (err) {
      if (seq !== listRequestSeq) return;
      console.error(err);
      const win = listWindow();
      const skip = win.serverOffset - state.listOffset;
      // Some of this page's rows are in memory, or the page is all queued entries.
      const showable =
        state.listLoaded &&
        (win.serverCount === 0 ||
          (skip < state.listItems.length && skip + win.serverCount > 0));
      if (showable) {
        // Show what we have; it is just not fresh (and possibly not complete).
        state.loadedPage = state.page;
      } else if (win.serverOffset === 0 && useSavedList()) {
        // First page restored from the snapshot.
        state.loadedPage = state.page;
      } else if (state.listLoaded) {
        // Nothing to show for the requested page; stay on the loaded one.
        state.page = state.loadedPage;
        toast("Can't load more entries right now.", "error");
      } else {
        state.listFailed = true;
      }
      if (state.listLoaded) state.stale.list = state.listFetchedAt || new Date().toISOString();
    }
    renderListPage();
    syncOfflineBanner();
    updateRetryTimer();
  }

  function renderListPage() {
    const win = listWindow();
    const queued = win.pageQueued.map((q) => ({
      ...q.payload,
      _localId: q.localId,
      _queued: true,
    }));
    // Only the in-memory server rows that belong on this page.
    const skip = win.serverOffset - state.listOffset;
    const server = state.listItems.slice(
      Math.max(0, skip),
      Math.max(0, skip + win.serverCount)
    );
    const pageItems = [...queued, ...server];

    const list = $("#expense-list");
    list.innerHTML = "";
    $("#empty-state").hidden = !(state.listLoaded && win.total === 0);
    const listStatus = $("#list-status");
    const failed = state.listFailed && !state.listLoaded;
    listStatus.hidden = !failed;
    listStatus.textContent = failed
      ? "Could not load your entries. Check the connection and try again."
      : "";

    for (const it of pageItems) {
      const card = document.createElement("div");
      card.className = "account-card" + (it._queued ? " account-card--queued" : "");
      card.innerHTML = `
        <button class="account-card__void" type="button"></button>
        <h3 class="account-card__name"></h3>
        <p class="account-card__sub"></p>
        <p class="account-card__note" hidden></p>
        <div class="account-card__photo" hidden>
          <button class="account-card__photo-btn" type="button" aria-label="View attached photo">
            <img alt="Attached photo" />
          </button>
        </div>
        <div class="account-card__amount">
          <span class="account-card__cur"></span><span class="account-card__value"></span>
          <span class="account-card__label">Amount spent</span>
        </div>
      `;
      const voidBtn = card.querySelector(".account-card__void");
      voidBtn.textContent = "✕";
      voidBtn.setAttribute(
        "aria-label",
        it._queued ? "Discard queued entry" : "Delete this entry"
      );

      card.querySelector(".account-card__name").textContent = it.category;
      const subEl = card.querySelector(".account-card__sub");
      subEl.textContent = formatReceiptDate(it.spent_at || localIsoDate());
      card.querySelector(".account-card__cur").textContent = CURRENCY_CODE;
      card.querySelector(".account-card__value").textContent = fmt(it.amount);

      if (it._queued) {
        const badge = document.createElement("span");
        badge.className = "queued-badge";
        badge.textContent = "Pending sync";
        subEl.after(badge);
      }

      const noteEl = card.querySelector(".account-card__note");
      if (it.note) {
        noteEl.textContent = it.note;
        noteEl.hidden = false;
      }

      const photoWrap = card.querySelector(".account-card__photo");
      if (typeof it.photo === "string" && /^data:image\/(?!svg\+xml)/i.test(it.photo)) {
        photoWrap.querySelector("img").src = it.photo;
        // Opened in-app: browsers block navigating a tab to a data: URL.
        photoWrap
          .querySelector("button")
          .addEventListener("click", () => openLightbox(it.photo));
        photoWrap.hidden = false;
      }

      voidBtn.addEventListener("click", async () => {
        if (it._queued) {
          // This is the only copy of an unsent entry, so ask first.
          if (confirm("Discard this unsent entry?")) removeOutboxItem(it._localId);
          return;
        }
        if (!confirm("Delete this entry?")) return;
        try {
          await API.remove(it.id);
          notifyOtherTabs();
          toast("Entry deleted.", "success");
          await refreshAll();
        } catch (err) {
          console.error(err);
          syncOfflineBanner();
          let why = "Could not delete. Check the connection and try again.";
          if (state.authRequired) why = "Sign in again to delete entries.";
          else if (err && err.status) why = "The server could not delete that entry. Try again.";
          else if (navigator.onLine === false) why = "You're offline. Reconnect to delete entries.";
          toast(why, "error");
        }
      });

      list.appendChild(card);
    }

    renderPagination(win.pageCount);
  }

  function renderPagination(pageCount) {
    const nav = $("#pagination");
    if (!nav) return;
    nav.hidden = pageCount <= 1;
    $("#page-info").textContent = `Page ${state.page} of ${pageCount}`;
    $("#page-prev").disabled = state.page <= 1;
    $("#page-next").disabled = state.page >= pageCount;
  }

  function initPagination() {
    const go = (delta) => {
      const target = state.page + delta;
      if (target < 1 || target > listWindow().pageCount) return;
      state.page = target;
      window.scrollTo({ top: 0, behavior: "smooth" });
      refreshList();
    };
    const prev = $("#page-prev");
    const next = $("#page-next");
    if (prev) prev.addEventListener("click", () => go(-1));
    if (next) next.addEventListener("click", () => go(1));
  }

  // ---------- reports aggregation & color map ----------
  function buildCategoryColorMap(summary) {
    const map = new Map();
    let idx = 0;
    const assign = (cat) => {
      if (!map.has(cat)) {
        map.set(cat, palette[idx % palette.length]);
        idx += 1;
      }
    };
    for (const row of summary.by_category || []) assign(row.category);

    const restTotals = new Map();
    for (const row of summary.by_period_category || []) {
      if (!map.has(row.category)) {
        restTotals.set(row.category, (restTotals.get(row.category) || 0) + row.total);
      }
    }
    const rest = [...restTotals.entries()].sort((a, b) => b[1] - a[1]);
    for (const [cat] of rest) assign(cat);
    return map;
  }

  function colorFor(cat) {
    return state.colorMap.get(cat) || palette[0];
  }

  function aggregatePeriodCategoryRows(rows) {
    const byCat = new Map();
    for (const row of rows) {
      const entry = byCat.get(row.category) || { category: row.category, total: 0, count: 0 };
      entry.total += row.total;
      entry.count += row.count || 0;
      byCat.set(row.category, entry);
    }
    return [...byCat.values()].sort(
      (a, b) => b.total - a.total || a.category.localeCompare(b.category)
    );
  }

  function categoriesForBucket(byPeriodCategory, bucket) {
    return aggregatePeriodCategoryRows(byPeriodCategory.filter((r) => r.period === bucket));
  }

  function resolveActiveScope(summary) {
    if (state.selectedBucket) {
      const categories = categoriesForBucket(summary.by_period_category, state.selectedBucket);
      const total = categories.reduce((acc, c) => acc + c.total, 0);
      const human = bucketLabel(state.selectedBucket);
      return {
        categories,
        total,
        label: `${human} total`,
        chartTitle: `By category \u2014 ${human}`,
        bannerText: `Inspecting ${human}`,
        tableCaption: `Showing ${human}`,
        compareBucket: state.selectedBucket,
      };
    }

    if (lastCommittedScope.rangePreset === "all") {
      const categories = aggregatePeriodCategoryRows(summary.by_period_category);
      const total = categories.reduce((acc, c) => acc + c.total, 0);
      return {
        categories,
        total,
        label: "All-time total",
        chartTitle: "By category \u2014 All time",
        bannerText: "Filtered: All time",
        tableCaption: "Showing all recorded history",
        compareBucket: null,
      };
    }

    const rLabel = rangeLabel();
    if (rLabel) {
      return {
        categories: summary.by_category,
        total: summary.grand_total,
        label: `${rLabel} total`,
        chartTitle: `By category \u2014 ${rLabel}`,
        bannerText: `Filtered: ${rLabel}`,
        tableCaption: `Showing ${rLabel}`,
        compareBucket: null,
      };
    }

    // A month or year other than the current one has no "today" or "this
    // month": the server sends that whole month's or year's totals, and the
    // labels name it.
    const shown = shownWindow();
    if (shown && shown.picked) {
      const human = windowLabel(shown.kind, shown.key);
      return {
        categories: summary.by_category,
        total: summary.grand_total,
        label: `${human} total`,
        chartTitle: `By category \u2014 ${human}`,
        bannerText: null,
        tableCaption: `Showing ${human}`,
        compareBucket: null,
      };
    }

    // "Current" is as of the day this data was fetched. That is today, except
    // in the rare case where a refresh after midnight could not be completed.
    const asOf = lastCommittedScope.day
      ? new Date(`${lastCommittedScope.day}T00:00:00`)
      : new Date();
    const labels = periodLabels(asOf)[summary.period || state.period];
    return {
      categories: summary.by_category,
      total: summary.grand_total,
      label: labels.total,
      chartTitle: labels.category,
      bannerText: null,
      tableCaption: `Showing ${labels.total}`,
      compareBucket: currentBucketKey(summary.period || state.period, asOf),
    };
  }

  function computeDelta(summary, targetBucket, activeTotal) {
    if (!targetBucket) return null;
    const sorted = [...(summary.by_period || [])].sort((a, b) => a.period.localeCompare(b.period));
    const idx = sorted.findIndex((p) => p.period === targetBucket);
    // The trend may cover only one month or year; its first bucket is then
    // compared with the last bucket before it, which the server reports.
    const before = summary.previous_period || null;
    let prev = null;
    if (idx > 0) prev = sorted[idx - 1];
    else if (idx === 0) prev = before;
    else {
      const earlier = sorted.filter((p) => p.period < targetBucket);
      if (earlier.length) prev = earlier[earlier.length - 1];
      else if (before && before.period < targetBucket) prev = before;
    }
    if (!prev || prev.total <= 0) return null;
    const pct = Math.round(((activeTotal - prev.total) / prev.total) * 100);
    return { pct, prevLabel: shortBucketLabel(prev.period) };
  }

  // ---------- charts ----------
  function renderCategoryChart(categories, total, summary) {
    const stage = $("#category-chart-stage");
    const empty = $("#category-empty");
    const emptyMsg = $("#category-empty-msg");
    const emptyBtn = $("#category-empty-action");
    const ctx = document.getElementById("chart-category");

    if (!categories.length) {
      if (state.categoryChart) {
        state.categoryChart.destroy();
        state.categoryChart = null;
      }
      stage.hidden = true;
      empty.hidden = false;

      const activePeriod = summary.period || state.period;
      const shown = shownWindow();
      // An empty trend means "nothing recorded yet" when it spans the whole
      // dataset, or when it is the current month or year and nothing is
      // recorded before it (the server says) or after it (the picker's list
      // says) either. It never means that for a date range or a picked month
      // or year.
      const laterKnown = shown
        ? state.known[shown.kind].some((key) => key > shown.key)
        : false;
      const nothingAtAll =
        (summary.by_period || []).length === 0 &&
        !shownRangeIsFiltered() &&
        (!shown || (!shown.picked && !summary.previous_period && !laterKnown));
      if (nothingAtAll) {
        emptyMsg.textContent = "No expenses logged yet.";
        emptyBtn.textContent = "Add spending";
        emptyBtn.hidden = false;
        emptyBtn.onclick = openSheet;
      } else if (shown && shown.picked) {
        emptyMsg.textContent = `No spending recorded in ${windowLabel(shown.kind, shown.key)}.`;
        emptyBtn.textContent = `Back to this ${shown.kind}`;
        emptyBtn.hidden = false;
        emptyBtn.onclick = () => {
          state.picked[shown.kind] = null;
          syncWindowNav();
          return refreshReport();
        };
      } else if (lastCommittedScope.rangePreset === "current" && activePeriod === "daily") {
        // "Today" only if the data on screen was fetched today (see asOf in
        // resolveActiveScope); otherwise name the day it is from.
        const day = lastCommittedScope.day;
        emptyMsg.textContent =
          !day || day === localIsoDate()
            ? "No spending recorded today yet."
            : `No spending recorded on ${bucketLabel(day, "daily")}.`;
        emptyBtn.textContent = "Switch to Monthly";
        emptyBtn.hidden = false;
        emptyBtn.onclick = () => setPeriod("monthly");
      } else if (lastCommittedScope.rangePreset === "current" && activePeriod === "monthly") {
        const month = (lastCommittedScope.day || localIsoDate()).slice(0, 7);
        emptyMsg.textContent =
          month === localIsoDate().slice(0, 7)
            ? "No spending recorded this month yet."
            : `No spending recorded in ${bucketLabel(month, "monthly")}.`;
        emptyBtn.textContent = "Switch to Yearly";
        emptyBtn.hidden = false;
        emptyBtn.onclick = () => setPeriod("yearly");
      } else if (lastCommittedScope.rangePreset !== "all") {
        emptyMsg.textContent = "No spending recorded in this period.";
        emptyBtn.textContent = "View All time";
        emptyBtn.hidden = false;
        emptyBtn.onclick = async () => {
          state.selectedBucket = null;
          state.rangePreset = "all";
          state.rangeStart = null;
          state.rangeEnd = null;
          syncRangeUi();
          await refreshReport();
        };
      } else {
        emptyMsg.textContent = "No spending recorded in this period.";
        emptyBtn.hidden = true;
      }
      return;
    }

    if (typeof Chart === "undefined") {
      stage.hidden = true;
      empty.hidden = true;
      return;
    }

    stage.hidden = false;
    empty.hidden = true;

    const labels = categories.map((r) => r.category);
    const data = categories.map((r) => r.total);
    const colors = labels.map((cat) => colorFor(cat));

    const cfg =
      state.catChartType === "bar"
        ? {
            type: "bar",
            data: {
              labels,
              datasets: [{
                data,
                backgroundColor: colors,
                borderRadius: 6,
                barPercentage: 0.72,
              }],
            },
            options: {
              indexAxis: "y",
              responsive: true,
              maintainAspectRatio: false,
              plugins: {
                legend: { display: false },
                tooltip: {
                  callbacks: {
                    label: (c) => `${fmtChart(c.parsed.x)} (${formatPct(c.parsed.x, total)})`,
                  },
                },
              },
              scales: {
                x: {
                  beginAtZero: true,
                  ticks: { color: "#66747d", callback: (v) => fmtChart(v) },
                  grid: { color: "rgba(22,49,63,0.08)" },
                },
                y: {
                  ticks: { color: "#16313f", font: { weight: "600" } },
                  grid: { display: false },
                },
              },
            },
          }
        : {
            type: "doughnut",
            data: {
              labels,
              datasets: [{
                data,
                backgroundColor: colors,
                borderColor: "#ffffff",
                borderWidth: 2,
                hoverOffset: 5,
              }],
            },
            options: {
              responsive: true,
              maintainAspectRatio: false,
              cutout: "62%",
              plugins: {
                legend: { display: false },
                tooltip: {
                  callbacks: {
                    label: (c) =>
                      `${c.label}: ${fmtChart(c.parsed)} (${formatPct(c.parsed, total)})`,
                  },
                },
              },
            },
          };

    if (state.categoryChart) state.categoryChart.destroy();
    state.categoryChart = new Chart(ctx, cfg);
  }

  function renderCategoryRankList(categories, total) {
    const list = $("#category-rank-list");
    list.innerHTML = "";
    for (const item of categories) {
      const color = colorFor(item.category);
      const pctNum = total > 0 ? Math.min(100, (item.total / total) * 100) : 0;

      const row = document.createElement("div");
      row.className = "cat-rank-row";

      const top = document.createElement("div");
      top.className = "cat-rank-row__top";

      const left = document.createElement("div");
      left.className = "cat-rank-row__left";
      const dot = document.createElement("span");
      dot.className = "cat-dot";
      dot.style.backgroundColor = color;
      const name = document.createElement("span");
      name.className = "cat-rank-row__name";
      name.textContent = item.category;
      const count = document.createElement("span");
      count.className = "cat-rank-row__count";
      const n = item.count || 0;
      count.textContent = n === 1 ? "1 entry" : `${n} entries`;
      left.append(dot, name, count);

      const right = document.createElement("div");
      right.className = "cat-rank-row__right";
      const pct = document.createElement("span");
      pct.className = "cat-rank-row__pct";
      pct.textContent = formatPct(item.total, total);
      const amt = document.createElement("span");
      amt.className = "cat-rank-row__amt maskable";
      amt.textContent = fmt(item.total);
      right.append(pct, amt);

      top.append(left, right);

      const track = document.createElement("div");
      track.className = "cat-rank-track";
      const fill = document.createElement("div");
      fill.className = "cat-rank-fill";
      fill.style.width = `${pctNum.toFixed(1)}%`;
      fill.style.backgroundColor = color;
      track.appendChild(fill);

      row.append(top, track);
      list.appendChild(row);
    }
  }

  function buildStackedDatasets(byPeriodCategory) {
    const buckets = [];
    const seenBucket = new Set();
    const cats = [];
    const seenCat = new Set();

    for (const row of byPeriodCategory) {
      if (!seenBucket.has(row.period)) { seenBucket.add(row.period); buckets.push(row.period); }
      if (!seenCat.has(row.category)) { seenCat.add(row.category); cats.push(row.category); }
    }
    buckets.sort();

    const catTotals = new Map();
    for (const row of byPeriodCategory) {
      catTotals.set(row.category, (catTotals.get(row.category) || 0) + row.total);
    }
    cats.sort((a, b) => (catTotals.get(b) || 0) - (catTotals.get(a) || 0));

    const lookup = new Map();
    for (const row of byPeriodCategory) {
      lookup.set(`${row.period}|${row.category}`, row.total);
    }

    const datasets = cats.map((cat) => {
      const base = colorFor(cat);
      return {
        label: cat,
        data: buckets.map((b) => lookup.get(`${b}|${cat}`) || 0),
        backgroundColor: buckets.map((b) =>
          state.selectedBucket && b !== state.selectedBucket ? hexWithAlpha(base, "55") : base
        ),
        borderWidth: 0,
        borderRadius: 4,
        stack: "spend",
      };
    });

    return { buckets, datasets };
  }

  function renderPeriodChart(summary) {
    const stage = $("#period-chart-stage");
    const empty = $("#period-empty");
    const ctx = document.getElementById("chart-period");
    const periods = [...(summary.by_period || [])].sort((a, b) => a.period.localeCompare(b.period));

    if (!periods.length) {
      if (state.periodChart) {
        state.periodChart.destroy();
        state.periodChart = null;
      }
      stage.hidden = true;
      empty.hidden = false;
      $("#period-empty-msg").textContent = emptyTrendMessage(
        "Add expenses to see your spending trend over time."
      );
      return;
    }

    if (typeof Chart === "undefined") {
      stage.hidden = true;
      empty.hidden = true;
      return;
    }

    stage.hidden = false;
    empty.hidden = true;

    const lineBuckets = periods.map((p) => p.period);
    const stacked = state.trendChartType === "line" ? null : buildStackedDatasets(summary.by_period_category);
    const activeBuckets = state.trendChartType === "line" ? lineBuckets : stacked.buckets;
    const displayLabels = activeBuckets.map((b) => shortBucketLabel(b, summary.period || state.period));

    const handleDrillClick = (evt, _elements, chart) => {
      const hits = chart.getElementsAtEventForMode(
        evt,
        "index",
        { intersect: false, axis: "x" },
        false
      );
      if (!hits.length) return;
      const bucket = activeBuckets[hits[0].index];
      if (bucket == null) return;
      state.selectedBucket = state.selectedBucket === bucket ? null : bucket;
      renderFromState();
      renderPeriodChart(state.lastSummary);
    };

    const tickColor = (ctx2) => {
      const raw = activeBuckets[ctx2.index];
      return raw && raw === state.selectedBucket ? "#16313f" : "#66747d";
    };
    const tickFont = (ctx2) => {
      const raw = activeBuckets[ctx2.index];
      return raw && raw === state.selectedBucket ? { weight: "700" } : { weight: "400" };
    };

    let cfg;
    if (state.trendChartType === "line") {
      cfg = {
        type: "line",
        data: {
          labels: displayLabels,
          datasets: [{
            label: "Total spend",
            data: periods.map((p) => p.total),
            borderColor: "#1f6f78",
            backgroundColor: "rgba(31, 111, 120, 0.14)",
            borderWidth: 2.5,
            fill: true,
            tension: 0.32,
            pointRadius: activeBuckets.map((b) => (b === state.selectedBucket ? 6 : 3.5)),
            pointHoverRadius: 6,
            pointBackgroundColor: activeBuckets.map((b) =>
              b === state.selectedBucket ? "#c8453f" : "#1f6f78"
            ),
            pointBorderColor: "#ffffff",
            pointBorderWidth: 1.5,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false, axis: "x" },
          onClick: handleDrillClick,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                title: (items) =>
                  items.length
                    ? bucketLabel(activeBuckets[items[0].dataIndex], summary.period || state.period)
                    : "",
                label: (c) => `Total: ${fmtChart(c.parsed.y)}`,
              },
            },
          },
          scales: {
            x: {
              ticks: { color: tickColor, font: tickFont },
              grid: { display: false },
            },
            y: {
              beginAtZero: true,
              ticks: { color: "#66747d", callback: (v) => fmtChart(v) },
              grid: { color: "rgba(22,49,63,0.08)" },
            },
          },
        },
      };
    } else {
      cfg = {
        type: "bar",
        data: { labels: displayLabels, datasets: stacked.datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false, axis: "x" },
          onClick: handleDrillClick,
          plugins: {
            legend: {
              position: "bottom",
              labels: { color: "#16313f", boxWidth: 10, padding: 12, font: { size: 11 } },
            },
            tooltip: {
              callbacks: {
                title: (items) =>
                  items.length
                    ? bucketLabel(activeBuckets[items[0].dataIndex], summary.period || state.period)
                    : "",
                label: (c) => `${c.dataset.label}: ${fmtChart(c.parsed.y)}`,
                footer: (items) => {
                  const sum = items.reduce((acc, it) => acc + (it.parsed.y || 0), 0);
                  return `Total: ${fmtChart(sum)}`;
                },
              },
            },
          },
          scales: {
            x: {
              stacked: true,
              ticks: { color: tickColor, font: tickFont },
              grid: { color: "rgba(22,49,63,0.06)" },
            },
            y: {
              stacked: true,
              beginAtZero: true,
              ticks: { color: "#66747d", callback: (v) => fmtChart(v) },
              grid: { color: "rgba(22,49,63,0.08)" },
            },
          },
        },
      };
    }

    if (state.periodChart) state.periodChart.destroy();
    state.periodChart = new Chart(ctx, cfg);
  }

  // ---------- statement / table view ----------
  function renderReportTables(summary, categories, total, entriesCount, caption) {
    $("#table-scope-caption").textContent = caption;

    const catBody = $("#table-category-body");
    const catFoot = $("#table-category-foot");
    catBody.innerHTML = "";
    catFoot.innerHTML = "";

    if (!categories.length) {
      const tr = document.createElement("tr");
      tr.className = "report-table__empty";
      const td = document.createElement("td");
      td.colSpan = 4;
      td.textContent = "No spending recorded in this period.";
      tr.appendChild(td);
      catBody.appendChild(tr);
    } else {
      for (const item of categories) {
        const tr = document.createElement("tr");

        const tdCat = document.createElement("td");
        const wrap = document.createElement("span");
        wrap.className = "report-table__cat";
        const dot = document.createElement("span");
        dot.className = "cat-dot";
        dot.style.backgroundColor = colorFor(item.category);
        const name = document.createElement("span");
        name.textContent = item.category;
        wrap.append(dot, name);
        tdCat.appendChild(wrap);

        const tdCount = document.createElement("td");
        tdCount.className = "num";
        tdCount.textContent = String(item.count || 0);

        const tdShare = document.createElement("td");
        tdShare.className = "num";
        tdShare.textContent = formatPct(item.total, total);

        const tdTotal = document.createElement("td");
        tdTotal.className = "num maskable";
        tdTotal.textContent = fmt(item.total);

        tr.append(tdCat, tdCount, tdShare, tdTotal);
        catBody.appendChild(tr);
      }

      const footTr = document.createElement("tr");
      const ftLabel = document.createElement("td");
      ftLabel.textContent = "Total";
      const ftCount = document.createElement("td");
      ftCount.className = "num";
      ftCount.textContent = String(entriesCount);
      const ftShare = document.createElement("td");
      ftShare.className = "num";
      ftShare.textContent = "100%";
      const ftTotal = document.createElement("td");
      ftTotal.className = "num maskable";
      ftTotal.textContent = fmt(total);
      footTr.append(ftLabel, ftCount, ftShare, ftTotal);
      catFoot.appendChild(footTr);
    }

    const perBody = $("#table-period-body");
    perBody.innerHTML = "";
    const chronological = [...(summary.by_period || [])].sort((a, b) =>
      a.period.localeCompare(b.period)
    );

    if (!chronological.length) {
      const tr = document.createElement("tr");
      tr.className = "report-table__empty";
      const td = document.createElement("td");
      td.colSpan = 5;
      td.textContent = emptyTrendMessage("No period history yet.");
      tr.appendChild(td);
      perBody.appendChild(tr);
      return;
    }

    const topByBucket = new Map();
    for (const p of chronological) {
      const cats = categoriesForBucket(summary.by_period_category, p.period);
      topByBucket.set(p.period, cats[0] ? cats[0].category : "—");
    }

    const prevMap = new Map();
    const firstPrev = summary.previous_period || null;
    for (let i = 0; i < chronological.length; i += 1) {
      const prev = i === 0 ? firstPrev : chronological[i - 1];
      const curr = chronological[i];
      if (!prev) continue;
      if (prev.total > 0) {
        prevMap.set(curr.period, Math.round(((curr.total - prev.total) / prev.total) * 100));
      }
    }

    for (const p of [...chronological].reverse()) {
      const tr = document.createElement("tr");
      tr.dataset.bucket = p.period;
      tr.tabIndex = 0;
      if (state.selectedBucket === p.period) tr.classList.add("is-selected");

      const tdPeriod = document.createElement("td");
      tdPeriod.textContent = shortBucketLabel(p.period, summary.period || state.period);

      const tdTop = document.createElement("td");
      tdTop.className = "report-table__top";
      const topName = topByBucket.get(p.period) || "—";
      tdTop.textContent = topName;
      tdTop.title = topName;

      const tdCount = document.createElement("td");
      tdCount.className = "num";
      tdCount.textContent = String(p.count || 0);

      const tdDelta = document.createElement("td");
      tdDelta.className = "num";
      if (prevMap.has(p.period)) {
        const pct = prevMap.get(p.period);
        const span = document.createElement("span");
        span.className = "report-table__delta" + (pct > 0 ? " is-up" : pct < 0 ? " is-down" : "");
        span.textContent = pct > 0 ? `+${pct}%` : `${pct}%`;
        tdDelta.appendChild(span);
      } else {
        tdDelta.textContent = "—";
      }

      const tdTotal = document.createElement("td");
      tdTotal.className = "num maskable";
      tdTotal.textContent = fmt(p.total);

      const toggleBucket = () => {
        state.selectedBucket = state.selectedBucket === p.period ? null : p.period;
        renderFromState();
        renderPeriodChart(state.lastSummary);
      };
      tr.addEventListener("click", toggleBucket);
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggleBucket();
        }
      });

      tr.append(tdPeriod, tdTop, tdCount, tdDelta, tdTotal);
      perBody.appendChild(tr);
    }
  }

  function csvCell(value, guardFormula = false) {
    let s = String(value ?? "");
    if (guardFormula && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  function exportReportCsv() {
    const r = state.lastSummary;
    if (!r) return;
    const activePeriod = r.period || state.period;
    const scope = resolveActiveScope(r);
    const total = scope.total;
    const lines = [
      ["Section", "Item", "Top Category", "Entries", "Share", `Total (${CURRENCY_CODE})`].join(","),
    ];
    for (const c of scope.categories) {
      lines.push(
        [
          "Category",
          csvCell(c.category, true),
          "",
          c.count || 0,
          formatPct(c.total, total),
          c.total.toFixed(2),
        ].join(",")
      );
    }
    const sorted = [...(r.by_period || [])].sort((a, b) => b.period.localeCompare(a.period));
    for (const p of sorted) {
      const cats = categoriesForBucket(r.by_period_category, p.period);
      lines.push(
        [
          `Period (${activePeriod})`,
          csvCell(p.period),
          csvCell(cats[0] ? cats[0].category : "", true),
          p.count || 0,
          "",
          p.total.toFixed(2),
        ].join(",")
      );
    }
    // The BOM makes Excel read the file as UTF-8 (category names can be any script).
    const blob = new Blob(["\ufeff", lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    // A picked month or year names the file, so two exports made on the same
    // day do not share a name.
    const shown = shownWindow();
    const stamp = shown && shown.picked ? shown.key : localIsoDate();
    a.download = `spendit-report-${activePeriod}-${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- main report render ----------
  function renderFromState() {
    const r = state.lastSummary;
    if (!r) return;

    state.colorMap = buildCategoryColorMap(r);
    const scope = resolveActiveScope(r);
    const { categories, total } = scope;
    const entriesCount = categories.reduce((acc, c) => acc + (c.count || 0), 0);
    const avgEntry = entriesCount > 0 ? total / entriesCount : null;
    const top = categories[0] || null;

    $("#grand-total").textContent = fmt(total);
    $("#grand-total-label").textContent = scope.label;
    $("#category-title").textContent = scope.chartTitle;
    $("#entries-count").textContent = String(entriesCount);
    $("#avg-entry").textContent = avgEntry !== null ? fmt(avgEntry) : "—";
    $("#top-category").textContent = top ? top.category : "—";
    $("#top-category-share").textContent = top && total > 0 ? formatPct(top.total, total) : "";

    const deltaEl = $("#period-delta");
    const delta = computeDelta(r, scope.compareBucket, total);
    if (delta) {
      const sign = delta.pct > 0 ? "+" : "";
      deltaEl.textContent = `${sign}${delta.pct}% vs ${delta.prevLabel}`;
      deltaEl.className = "delta-badge" + (delta.pct > 0 ? " is-up" : delta.pct < 0 ? " is-down" : "");
      deltaEl.hidden = false;
    } else {
      deltaEl.hidden = true;
    }

    const banner = $("#active-scope-banner");
    if (scope.bannerText) {
      $("#active-scope-text").textContent = scope.bannerText;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }

    renderCategoryChart(categories, total, r);
    renderCategoryRankList(categories, total);
    renderReportTables(r, categories, total, entriesCount, scope.tableCaption);
  }

  let reportRequestSeq = 0;
  let lastCommittedScope = {
    period: "daily",
    rangePreset: "current",
    rangeStart: null,
    rangeEnd: null,
    window: null,
    // Filled in on commit: the month or year the data covers (also when
    // `window` is null, i.e. "current"), and the day it was committed.
    windowKey: null,
    day: null,
  };

  function restoreScopeUi(scope) {
    state.period = scope.period;
    state.rangePreset = scope.rangePreset;
    state.rangeStart = scope.rangeStart;
    state.rangeEnd = scope.rangeEnd;
    // Only a scope that has a window says anything about which one was picked.
    const kind = scope.rangePreset === "current" ? windowKind(scope.period) : null;
    if (kind) state.picked[kind] = scope.window || null;
    document.querySelectorAll(".chip[data-period]").forEach((btn) => {
      const active = btn.dataset.period === state.period;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    syncRangeUi();
    applyPeriodLabels();
  }

  // Whether two scopes are the same selection by the user. The dates of
  // "Last 7 / 30 days" follow the calendar and only count for a custom range.
  function sameScope(a, b) {
    const datesMatter = a.rangePreset === "custom";
    return (
      a.period === b.period &&
      a.rangePreset === b.rangePreset &&
      (!datesMatter || (a.rangeStart === b.rangeStart && a.rangeEnd === b.rangeEnd)) &&
      (a.window || null) === (b.window || null)
    );
  }

  // What the report last rendered: scope, date and data. Refreshes also run in
  // the background (retry timer, resume), and those must not disturb what the
  // user is looking at when nothing has changed.
  let lastCommitKey = "";

  function commitSummary(summary, scope) {
    const sameAsBefore = Boolean(state.lastSummary) && sameScope(scope, lastCommittedScope);
    const key = JSON.stringify([scope, scope.day || localIsoDate(), summary]);
    lastCommittedScope = {
      ...scope,
      windowKey: scope.windowKey !== undefined ? scope.windowKey : windowParam(scope),
      day: scope.day || localIsoDate(),
    };
    state.lastSummary = summary;
    // Identical to what is on screen: leave the charts and any drill-in alone.
    if (sameAsBefore && key === lastCommitKey) return;
    lastCommitKey = key;
    // A drill-in survives new data for the same scope while its bucket exists.
    const bucketStillThere =
      sameAsBefore && (summary.by_period || []).some((p) => p.period === state.selectedBucket);
    if (!bucketStillThere) state.selectedBucket = null;
    applyPeriodLabels();
    renderFromState();
    renderPeriodChart(summary);
  }

  // "Last 7 days" / "Last 30 days" end today, whenever the request is made.
  function applyRollingPreset() {
    const days = { "7d": 7, "30d": 30 }[state.rangePreset];
    if (!days) return;
    const start = shiftDays(1 - days);
    const end = localIsoDate();
    if (state.rangeStart === start && state.rangeEnd === end) return;
    state.rangeStart = start;
    state.rangeEnd = end;
    // Only when the dates moved: rewriting the inputs on every background
    // refresh would wipe a date the user is part-way through typing.
    syncRangeUi();
  }

  // The day on which stale "current period" labels were last redrawn.
  let staleLabelsDrawnOn = null;

  async function refreshReport() {
    applyRollingPreset();
    const seq = ++reportRequestSeq;
    // What is asked for, and the month or year and day "current" means at the
    // moment of asking (the answer may arrive after midnight).
    const scope = requestedScope();
    const requested = { ...scope, windowKey: windowParam(scope), day: localIsoDate() };
    // "Current" in the picker moves with the calendar.
    syncWindowNav();
    try {
      const r = await API.summary(
        requested.period,
        requested.rangeStart,
        requested.rangeEnd,
        requested.windowKey
      );
      if (seq !== reportRequestSeq) return;
      state.stale.report = null;
      state.reportFailed = false;
      setReportStatus("");
      commitSummary(r, requested);
      if (requested.rangePreset === "current") patchSummarySnapshot(r, requested.windowKey);
    } catch (err) {
      if (seq !== reportRequestSeq) return;
      console.error(err);
      // The copy is cut for the moment of falling back, which may be past
      // midnight of the day the request was made on; label it accordingly.
      let shownScope = { ...scope, windowKey: windowParam(scope), day: localIsoDate() };
      let saved =
        requested.rangePreset === "current"
          ? summaryFromSnapshot(requested.period, requested.window)
          : null;
      // The picker for this report is only on screen while the report itself
      // is: same period, no date range.
      const pickerWasOnScreen =
        lastCommittedScope.rangePreset === "current" &&
        lastCommittedScope.period === requested.period;
      if (!saved && requested.window && !pickerWasOnScreen) {
        // The user came here from another period or from a date range, and
        // this report's picker was left on another month or year. That one
        // cannot be loaded now, but the saved copy of the current one can be
        // shown, and has to be: the picker cannot be reached without opening
        // the report, so otherwise the report would be stuck.
        const current = summaryFromSnapshot(requested.period);
        if (current) {
          const kind = windowKind(requested.period);
          toast(
            `${windowLabel(kind, requested.window)} can't be loaded right now. ` +
              `Showing this ${kind}.`,
            "error"
          );
          state.picked[kind] = null;
          syncWindowNav();
          shownScope = { ...shownScope, window: null, windowKey: currentWindowKey(kind) };
          saved = current;
        }
      }
      state.reportFailed = !saved;
      if (saved) {
        state.stale.report = saved.savedAt || new Date().toISOString();
        setReportStatus("");
        commitSummary(saved.summary, shownScope);
        // The copy was cut for "now", which may be a later month or year than
        // when the request (and the picker) started.
        syncWindowNav();
      } else if (state.lastSummary) {
        // Put the controls back only if the user had changed them; a failed
        // background refresh of the same scope has nothing to undo.
        if (!sameScope(requested, lastCommittedScope)) restoreScopeUi(lastCommittedScope);
        setReportStatus("Could not update report. Showing previous data.", "error");
        // What stays on screen may be from an earlier day. The labels of the
        // current period ("Today's total") are worded as of the day the data
        // was fetched, so draw them again, once; the retry timer brings the
        // data itself up to date. Date ranges are labelled by the range.
        const today = localIsoDate();
        if (
          lastCommittedScope.rangePreset === "current" &&
          lastCommittedScope.day !== today &&
          staleLabelsDrawnOn !== today
        ) {
          staleLabelsDrawnOn = today;
          applyPeriodLabels();
          renderFromState();
        }
      } else {
        // Nothing has ever loaded, so there is no data for the title to follow.
        applyPeriodLabels();
        setReportStatus("Could not load report data.", "error");
      }
    }
    syncOfflineBanner();
    updateRetryTimer();
  }

  async function refreshAll() {
    state.lastRefreshAt = Date.now();
    state.listEnd = null;
    await Promise.allSettled([refreshReport(), refreshList(), refreshCategories()]);
    syncOfflineBanner();
    if (!state.stale.report && !state.reportFailed) warmSummarySnapshots();
    updateRetryTimer();
  }

  // ---------- PWA helpers: greeting, install prompt, shortcuts, connectivity ----------
  function updateGreeting() {
    const el = $(".greet__hello");
    if (!el) return;
    const hour = new Date().getHours();
    if (hour < 12) el.textContent = "Good morning,";
    else if (hour < 18) el.textContent = "Good afternoon,";
    else el.textContent = "Good evening,";
  }

  function isStandalone() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: minimal-ui)").matches ||
      window.navigator.standalone === true
    );
  }

  function isIos() {
    const ua = window.navigator.userAgent || "";
    const touchMac =
      (window.navigator.platform === "MacIntel" || /Macintosh/i.test(ua)) &&
      window.navigator.maxTouchPoints > 1;
    return /iphone|ipad|ipod/i.test(ua) || touchMac;
  }

  function initInstallPrompt() {
    const installBtn = $("#install-btn");
    const iosTip = $("#ios-install-tip");
    const iosClose = $("#ios-tip-close");
    if (!installBtn) return;

    let deferredPrompt = null;

    if (iosClose && iosTip) {
      iosClose.addEventListener("click", () => {
        iosTip.hidden = true;
      });
    }

    if (isIos() && !isStandalone()) {
      installBtn.hidden = false;
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredPrompt = e;
      if (!isStandalone()) installBtn.hidden = false;
    });

    installBtn.addEventListener("click", async () => {
      if (deferredPrompt) {
        deferredPrompt.prompt();
        try {
          await deferredPrompt.userChoice;
        } catch (_err) {
          // Ignore dismissed prompt errors.
        }
        deferredPrompt = null;
        installBtn.hidden = true;
        return;
      }
      if (isIos() && !isStandalone() && iosTip) {
        iosTip.hidden = !iosTip.hidden;
      }
    });

    window.addEventListener("appinstalled", () => {
      deferredPrompt = null;
      installBtn.hidden = true;
      if (iosTip) iosTip.hidden = true;
    });
  }

  function applyLaunchParams() {
    const params = new URLSearchParams(window.location.search);
    const view = params.get("view");
    const action = params.get("action");
    if (!view && !action) return;

    if (view === "reports") showView("reports");
    if (action === "add") openSheet();
    params.delete("view");
    params.delete("action");
    const rest = params.toString();
    const nextUrl = `${window.location.pathname}${rest ? `?${rest}` : ""}${window.location.hash}`;
    window.history.replaceState({}, "", nextUrl);
  }

  // How long a resumed session trusts what is on screen before refetching.
  const RESUME_REFRESH_MS = 5 * 60 * 1000;

  // Runs when the app comes back to the foreground. Installed apps are resumed
  // far more often than they are reloaded, so anything tied to "now" is
  // re-evaluated here instead of only at startup.
  function handleResume() {
    const today = localIsoDate();
    const dayChanged = today !== state.today;
    state.today = today;
    updateGreeting();
    if (dayChanged) {
      if ($("#add-sheet").hidden) $("#spent_at").value = "";
      syncFormDate();
    }
    checkForAppUpdate();
    // No check of navigator.onLine here: with no network the requests fail at
    // once and the snapshot fallback recomputes "today" for the new date.
    if (dayChanged || needsData() || Date.now() - state.lastRefreshAt > RESUME_REFRESH_MS) {
      syncAndRefresh();
    } else {
      flushOutbox().then((changed) => changed && refreshAll());
    }
  }

  function initConnectivity() {
    const syncBtn = $("#sync-now-btn");
    if (syncBtn) {
      syncBtn.addEventListener("click", async () => {
        if (bannerBusy) return;
        bannerBusy = true;
        syncOfflineBanner();
        try {
          // Leaving the app only helps if the auth wall is really there and
          // answering right now, so ask once more before navigating.
          if (state.authRequired && (await probeServer()) === "auth") {
            // The service worker leaves this navigation to the browser, so the
            // auth proxy can redirect, prompt or show its login page natively.
            window.location.assign(`/?reauth=${Date.now()}`);
            return;
          }
          await syncAndRefresh();
        } finally {
          bannerBusy = false;
          syncOfflineBanner();
        }
      });
    }
    window.addEventListener("online", () => {
      syncOfflineBanner();
      syncAndRefresh();
    });
    // Find out what "offline" means for this server: if it is unreachable the
    // failed refresh puts up the banner; if it is on this machine nothing changes.
    window.addEventListener("offline", () => refreshAll());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") handleResume();
    });
    // Another tab queued, discarded or sent entries: the cards on screen and
    // the server rows behind them are out of date.
    let storageTimer = null;
    window.addEventListener("storage", (e) => {
      if (e.key === CHANGED_KEY) {
        clearTimeout(storageTimer);
        storageTimer = setTimeout(refreshAll, 400);
        return;
      }
      if (e.key !== OUTBOX_KEY) return;
      // A notice about entries the other tab has since dealt with is stale.
      if (!readOutbox().length) outboxNotice = "";
      // Whatever the other tab left queued is this tab's to send too, in case
      // that tab is closed; the refresh below arms the timer for it.
      queueNeedsRetry = readOutbox().length > 0;
      syncOfflineBanner();
      renderListPage();
      clearTimeout(storageTimer);
      storageTimer = setTimeout(refreshAll, 400);
    });
    // A window left visible across midnight gets no visibilitychange event.
    setInterval(() => {
      if (document.visibilityState === "visible" && localIsoDate() !== state.today) {
        handleResume();
      }
    }, 60 * 1000);
    syncOfflineBanner();
  }

  // ---------- service worker ----------
  // Browsers only look for a new worker on navigation, which a long-lived
  // installed app rarely does; handleResume() calls this to check explicitly.
  const UPDATE_CHECK_MS = 60 * 60 * 1000;
  let swRegistration = null;
  let lastUpdateCheck = Date.now();

  function checkForAppUpdate() {
    if (!swRegistration) return;
    if (Date.now() - lastUpdateCheck < UPDATE_CHECK_MS) return;
    lastUpdateCheck = Date.now();
    swRegistration.update().catch(() => {});
  }

  function registerSW() {
    if (!("serviceWorker" in navigator)) return;

    const banner = $("#sw-update-banner");
    const reloadBtn = $("#sw-reload-btn");
    const dismissBtn = $("#sw-dismiss-btn");
    let waitingWorker = null;
    let reloadOnControllerChange = false;

    const showUpdate = (worker) => {
      waitingWorker = worker;
      if (reloadBtn) reloadBtn.disabled = false;
      if (banner) banner.hidden = false;
    };

    const watchInstalling = (installing) => {
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          showUpdate(installing);
        }
      });
    };

    if (reloadBtn) {
      reloadBtn.addEventListener("click", () => {
        if (!waitingWorker) return;
        reloadBtn.disabled = true;
        reloadOnControllerChange = true;
        waitingWorker.postMessage({ type: "SKIP_WAITING" });
      });
    }
    if (dismissBtn && banner) {
      dismissBtn.addEventListener("click", () => {
        banner.hidden = true;
      });
    }

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (banner) banner.hidden = true;
      waitingWorker = null;
      if (reloadOnControllerChange) {
        reloadOnControllerChange = false;
        window.location.reload();
      }
    });

    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js", { scope: "/" })
        .then((reg) => {
          swRegistration = reg;
          if (reg.waiting && navigator.serviceWorker.controller) {
            showUpdate(reg.waiting);
          }
          if (reg.installing) {
            watchInstalling(reg.installing);
          }
          reg.addEventListener("updatefound", () => {
            watchInstalling(reg.installing);
          });
        })
        .catch((err) => {
          console.warn("Service worker registration failed:", err);
        });
    });
  }

  // ---------- bootstrap ----------
  document.addEventListener("DOMContentLoaded", async () => {
    // Back from the auth proxy (see the "Sign in" action). That navigation
    // skipped the service worker, so this document came from the network and
    // may be newer than the cached scripts; restart from the cached shell.
    if (new URLSearchParams(window.location.search).has("reauth")) {
      window.location.replace("/");
      return;
    }
    state.today = localIsoDate();
    document.querySelectorAll("[data-currency]").forEach((el) => {
      el.textContent = CURRENCY_CODE;
    });
    updateGreeting();
    initForm();
    initTabs();
    initSheet();
    initEyeToggle();
    initReportControls();
    initPagination();
    initInstallPrompt();
    initConnectivity();
    const savedMonthly = ((readSnapshot() || {}).summaries || {}).monthly;
    if (savedMonthly && Array.isArray(savedMonthly.by_period)) {
      state.known = knownWindowsFrom(savedMonthly);
      state.knownLoaded = true;
    }
    syncRangeUi();
    applyPeriodLabels();
    applyLaunchParams();
    registerSW();
    await refreshAll();
    if ((await flushOutbox()) > 0) await refreshAll();
  });
})();
