/* spend.it — frontend logic */
(() => {
  "use strict";

  const API = {
    list: (params = "") => fetch(`/api/expenses${params}`).then(must2xx),
    create: (body) =>
      fetch("/api/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(must2xx),
    remove: (id) =>
      fetch(`/api/expenses/${id}`, { method: "DELETE" }).then((r) => {
        if (!r.ok && r.status !== 204) throw new Error("Delete failed");
      }),
    categories: () => fetch("/api/categories").then(must2xx),
    summary: (period, start = null, end = null) => {
      const qs = new URLSearchParams({ period });
      if (start) qs.set("start", start);
      if (end) qs.set("end", end);
      return fetch(`/api/reports/summary?${qs.toString()}`).then(must2xx);
    },
  };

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
    listItems: [],
    page: 1,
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

  function normalizeCategory(raw) {
    const cleaned = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!cleaned) return "";
    return cleaned
      .split(" ")
      .map((word) =>
        word
          .split("-")
          .map((part) => (part ? part[0].toUpperCase() + part.slice(1).toLowerCase() : ""))
          .join("-")
      )
      .join(" ");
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

  function setStatus(msg, kind = "") {
    const el = $("#form-status");
    if (!el) return;
    el.textContent = msg;
    el.className = "form-status" + (kind ? ` is-${kind}` : "");
    if (msg) setTimeout(() => { if (el.textContent === msg) setStatus(""); }, 2500);
  }

  function setReportStatus(msg, kind = "") {
    const el = $("#report-status");
    if (!el) return;
    el.textContent = msg;
    el.className = "report-status" + (kind ? ` is-${kind}` : "");
    el.hidden = !msg;
  }

  const OUTBOX_KEY = "spendit.outbox.v1";
  let flushingOutbox = false;
  let outboxNotice = "";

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
    try {
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(items));
      return true;
    } catch (err) {
      console.warn("Could not persist offline outbox:", err);
      return false;
    }
  }

  function enqueueExpense(payload) {
    const items = readOutbox();
    const localId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    items.unshift({ localId, payload, queuedAt: new Date().toISOString() });
    if (!writeOutbox(items)) return false;
    outboxNotice = "";
    state.page = 1;
    syncOfflineBanner();
    renderListPage();
    syncCategorySuggestions();
    return true;
  }

  function removeOutboxItem(localId) {
    const next = readOutbox().filter((it) => it.localId !== localId);
    if (!writeOutbox(next)) {
      outboxNotice = "Could not update offline queue storage.";
    }
    syncOfflineBanner();
    renderListPage();
    syncCategorySuggestions();
  }

  function syncOfflineBanner() {
    const banner = $("#offline-banner");
    const text = $("#offline-banner-text");
    const syncBtn = $("#sync-now-btn");
    if (!banner || !text || !syncBtn) return;

    const queued = readOutbox().length;
    const online = navigator.onLine !== false;
    const suffix = outboxNotice ? ` ${outboxNotice}` : "";
    if (!online) {
      text.textContent = (queued
        ? `Offline — ${queued} ${queued === 1 ? "entry" : "entries"} queued to sync.`
        : "You are offline. New entries will sync when reconnected.") + suffix;
      syncBtn.hidden = true;
      banner.hidden = false;
    } else if (queued > 0) {
      text.textContent =
        `${queued} queued ${queued === 1 ? "entry" : "entries"} waiting to sync.${suffix}`;
      syncBtn.hidden = false;
      syncBtn.disabled = flushingOutbox;
      syncBtn.textContent = flushingOutbox ? "Syncing…" : "Sync now";
      banner.hidden = false;
    } else if (outboxNotice) {
      text.textContent = outboxNotice;
      syncBtn.hidden = true;
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  async function runFlushPass() {
    if (flushingOutbox || navigator.onLine === false) {
      syncOfflineBanner();
      return;
    }
    // Snapshot oldest-first (FIFO) so SQLite id DESC preserves creation order.
    const toProcess = [...readOutbox()].reverse();
    if (!toProcess.length) {
      syncOfflineBanner();
      return;
    }

    flushingOutbox = true;
    outboxNotice = "";
    syncOfflineBanner();
    let synced = 0;
    let droppedInvalid = 0;

    for (const item of toProcess) {
      // Skip items discarded by the user while an earlier POST was in flight.
      if (!readOutbox().some((x) => x.localId === item.localId)) continue;
      try {
        await API.create(item.payload);
        const next = readOutbox().filter((x) => x.localId !== item.localId);
        if (!writeOutbox(next)) {
          outboxNotice = "Synced an entry, but storage update failed. Avoid reloading to prevent duplicates.";
          break;
        }
        synced += 1;
      } catch (err) {
        if (err && err.status === 422) {
          console.warn("Dropped invalid queued expense:", err);
          const next = readOutbox().filter((x) => x.localId !== item.localId);
          writeOutbox(next);
          droppedInvalid += 1;
          continue;
        }
        if (
          !err ||
          !err.status ||
          err.status >= 500 ||
          err.status === 401 ||
          err.status === 403
        ) {
          break;
        }
        console.error("Failed syncing queued expense:", err);
        outboxNotice = "Some queued entries could not sync yet.";
        break;
      }
    }

    if (droppedInvalid > 0) {
      outboxNotice = `Dropped ${droppedInvalid} invalid queued ${
        droppedInvalid === 1 ? "entry" : "entries"
      }.`;
    }

    flushingOutbox = false;
    syncOfflineBanner();
    if (synced > 0) {
      await refreshAll();
    } else {
      renderListPage();
    }
  }

  async function flushOutbox() {
    if (navigator.locks && typeof navigator.locks.request === "function") {
      await navigator.locks.request("spendit-outbox", { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        await runFlushPass();
      });
      return;
    }
    await runFlushPass();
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

  function syncCategorySuggestions() {
    const input = $("#category");
    const box = $("#category-suggestions");
    const hint = $("#category-hint");
    if (!input || !box || !hint) return;

    const activeChipName =
      document.activeElement &&
      box.contains(document.activeElement) &&
      document.activeElement.dataset.catName
        ? document.activeElement.dataset.catName
        : null;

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
    input.addEventListener("input", syncCategorySuggestions);
    input.addEventListener("blur", () => {
      const normalized = normalizeCategory(input.value);
      if (input.value !== normalized) input.value = normalized;
      syncCategorySuggestions();
    });
    syncCategorySuggestions();
  }

  async function refreshCategories() {
    const cats = await API.categories();
    state.categories = Array.isArray(cats) ? cats : [];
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

  function clearPhoto() {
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
    if (!input || !preview || !previewImg || !clearBtn) return;

    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (!file.type.startsWith("image/")) {
        setPhotoStatus("Pick an image file.", "error");
        input.value = "";
        return;
      }
      try {
        setPhotoStatus("Resizing…");
        const dataUrl = await resizeImageFile(file);
        pendingPhoto = dataUrl;
        previewImg.src = dataUrl;
        preview.hidden = false;
        const approxKb = Math.round((dataUrl.length * 0.75) / 1024);
        setPhotoStatus(`Attached (~${approxKb} KB)`);
      } catch (err) {
        console.error(err);
        clearPhoto();
        setPhotoStatus("Could not process image.", "error");
      }
    });

    clearBtn.addEventListener("click", clearPhoto);
  }

  function initForm() {
    const today = localIsoDate();
    $("#spent_at").value = today;
    $("#spent_at").max = today;

    initCategoryInput();
    initPhotoInput();

    $("#expense-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const categoryEl = $("#category");
      const normalizedCat = normalizeCategory(categoryEl.value);
      categoryEl.value = normalizedCat;

      const payload = {
        amount: parseFloat($("#amount").value),
        category: normalizedCat,
        note: $("#note").value.trim() || null,
        photo: pendingPhoto || null,
        spent_at: $("#spent_at").value || null,
      };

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
        form.reset();
        $("#spent_at").value = localIsoDate();
        clearPhoto();
        syncCategorySuggestions();
        setStatus(msg, "success");
        closeSheet();
      };

      const tryQueueOffline = () => {
        if (enqueueExpense(payload)) {
          finishSaved("Saved offline — queued to sync.");
        } else {
          setStatus(
            "Could not save offline (storage full). Remove photo or retry online.",
            "error"
          );
        }
      };

      if (navigator.onLine === false) {
        tryQueueOffline();
        return;
      }

      try {
        await API.create(payload);
        finishSaved("Saved.");
        await refreshAll();
      } catch (err) {
        if (!err || !err.status) {
          tryQueueOffline();
          return;
        }
        console.error(err);
        setStatus("Could not save. Try again.", "error");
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

  function openSheet() {
    $("#add-sheet").hidden = false;
    setStatus("");
    syncCategorySuggestions();
    const amount = $("#amount");
    if (amount) amount.focus();
  }

  function closeSheet() {
    $("#add-sheet").hidden = true;
  }

  function initSheet() {
    $("#add-btn").addEventListener("click", openSheet);
    $("#sheet-close").addEventListener("click", closeSheet);
    $("#add-sheet").addEventListener("click", (e) => {
      if (e.target === e.currentTarget) closeSheet();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("#add-sheet").hidden) closeSheet();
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
  function periodLabels() {
    const now = new Date();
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
        total: "Today's total",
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

  function applyPeriodLabels() {
    const labels = periodLabels()[state.period];
    $("#period-title").textContent = labels.period;
  }

  function currentBucketKey(period) {
    const now = new Date();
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
      const d = new Date(Number(y), Number(m) - 1, 1);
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
      const d = new Date(Number(y), Number(m) - 1, 1);
      if (Number.isNaN(d.getTime())) return bucket;
      return d.toLocaleString(undefined, { month: "long", year: "numeric" });
    }
    return bucket;
  }

  function rangeLabel() {
    if (state.rangePreset === "7d") return "Last 7 days";
    if (state.rangePreset === "30d") return "Last 30 days";
    if (state.rangePreset === "all") return "All time";
    if (state.rangePreset === "custom") {
      const s = state.rangeStart ? shortDateLabel(state.rangeStart) : "Start";
      const e = state.rangeEnd ? shortDateLabel(state.rangeEnd) : "Today";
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
  }

  function setPeriod(period) {
    state.period = period;
    document.querySelectorAll(".chip[data-period]").forEach((btn) => {
      const active = btn.dataset.period === period;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    applyPeriodLabels();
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
        if (preset === "7d") {
          state.rangeStart = shiftDays(-6);
          state.rangeEnd = localIsoDate();
        } else if (preset === "30d") {
          state.rangeStart = shiftDays(-29);
          state.rangeEnd = localIsoDate();
        } else {
          state.rangeStart = null;
          state.rangeEnd = null;
        }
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

  async function refreshList() {
    try {
      const items = await API.list("?limit=1000");
      state.listItems = items;
    } catch (err) {
      console.error(err);
    }
    const combinedLen = readOutbox().length + state.listItems.length;
    const pageCount = Math.max(1, Math.ceil(combinedLen / PAGE_SIZE));
    if (state.page > pageCount) state.page = pageCount;
    if (state.page < 1) state.page = 1;
    renderListPage();
  }

  function renderListPage() {
    const queued = readOutbox().map((q) => ({ ...q.payload, _localId: q.localId, _queued: true }));
    const items = [...queued, ...state.listItems];
    const list = $("#expense-list");
    list.innerHTML = "";
    $("#empty-state").hidden = items.length > 0;

    const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    if (state.page > pageCount) state.page = pageCount;
    const startIdx = (state.page - 1) * PAGE_SIZE;
    const pageItems = items.slice(startIdx, startIdx + PAGE_SIZE);

    for (const it of pageItems) {
      const card = document.createElement("div");
      card.className = "account-card" + (it._queued ? " account-card--queued" : "");
      card.innerHTML = `
        <button class="account-card__void" type="button"></button>
        <h3 class="account-card__name"></h3>
        <p class="account-card__sub"></p>
        <p class="account-card__note" hidden></p>
        <div class="account-card__photo" hidden>
          <a target="_blank" rel="noopener noreferrer">
            <img alt="Attached photo" />
          </a>
        </div>
        <div class="account-card__amount">
          <span class="account-card__cur">PHP</span><span class="account-card__value"></span>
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
        const link = photoWrap.querySelector("a");
        const img = photoWrap.querySelector("img");
        link.href = it.photo;
        img.src = it.photo;
        photoWrap.hidden = false;
      }

      voidBtn.addEventListener("click", async () => {
        if (it._queued) {
          removeOutboxItem(it._localId);
          return;
        }
        if (!confirm("Delete this entry?")) return;
        try {
          await API.remove(it.id);
          await refreshAll();
        } catch (err) {
          console.error(err);
          setStatus("Delete failed.", "error");
        }
      });

      list.appendChild(card);
    }

    renderPagination(pageCount);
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
    const prev = $("#page-prev");
    const next = $("#page-next");
    if (prev) {
      prev.addEventListener("click", () => {
        if (state.page > 1) {
          state.page -= 1;
          renderListPage();
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      });
    }
    if (next) {
      next.addEventListener("click", () => {
        const combinedLen = readOutbox().length + state.listItems.length;
        const pageCount = Math.max(1, Math.ceil(combinedLen / PAGE_SIZE));
        if (state.page < pageCount) {
          state.page += 1;
          renderListPage();
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      });
    }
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

    if (state.rangePreset === "all") {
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

    const labels = periodLabels()[summary.period || state.period];
    return {
      categories: summary.by_category,
      total: summary.grand_total,
      label: labels.total,
      chartTitle: labels.category,
      bannerText: null,
      tableCaption: `Showing ${labels.total}`,
      compareBucket: currentBucketKey(summary.period || state.period),
    };
  }

  function computeDelta(summary, targetBucket, activeTotal) {
    if (!targetBucket) return null;
    const sorted = [...(summary.by_period || [])].sort((a, b) => a.period.localeCompare(b.period));
    const idx = sorted.findIndex((p) => p.period === targetBucket);
    let prev = null;
    if (idx > 0) prev = sorted[idx - 1];
    else if (idx === -1) {
      const earlier = sorted.filter((p) => p.period < targetBucket);
      if (earlier.length) prev = earlier[earlier.length - 1];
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

      const hasHistory = (summary.by_period || []).length > 0;
      const activePeriod = summary.period || state.period;
      if (!hasHistory) {
        emptyMsg.textContent = "No expenses logged yet.";
        emptyBtn.textContent = "Add spending";
        emptyBtn.hidden = false;
        emptyBtn.onclick = openSheet;
      } else if (state.rangePreset === "current" && activePeriod === "daily") {
        emptyMsg.textContent = "No spending recorded today yet.";
        emptyBtn.textContent = "Switch to Monthly";
        emptyBtn.hidden = false;
        emptyBtn.onclick = () => setPeriod("monthly");
      } else if (state.rangePreset === "current" && activePeriod === "monthly") {
        emptyMsg.textContent = "No spending recorded this month yet.";
        emptyBtn.textContent = "Switch to Yearly";
        emptyBtn.hidden = false;
        emptyBtn.onclick = () => setPeriod("yearly");
      } else if (state.rangePreset !== "all") {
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
      td.textContent = "No period history yet.";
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
    for (let i = 1; i < chronological.length; i += 1) {
      const prev = chronological[i - 1];
      const curr = chronological[i];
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
      ["Section", "Item", "Top Category", "Entries", "Share", "Total (PHP)"].join(","),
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
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `spendit-report-${activePeriod}-${localIsoDate()}.csv`;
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
  };

  function restoreScopeUi(scope) {
    state.period = scope.period;
    state.rangePreset = scope.rangePreset;
    state.rangeStart = scope.rangeStart;
    state.rangeEnd = scope.rangeEnd;
    document.querySelectorAll(".chip[data-period]").forEach((btn) => {
      const active = btn.dataset.period === state.period;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    syncRangeUi();
    applyPeriodLabels();
  }

  async function refreshReport() {
    const seq = ++reportRequestSeq;
    const requested = {
      period: state.period,
      rangePreset: state.rangePreset,
      rangeStart: state.rangeStart,
      rangeEnd: state.rangeEnd,
    };
    try {
      const r = await API.summary(requested.period, requested.rangeStart, requested.rangeEnd);
      if (seq !== reportRequestSeq) return;
      lastCommittedScope = requested;
      state.lastSummary = r;
      state.selectedBucket = null;
      setReportStatus("");
      applyPeriodLabels();
      renderFromState();
      renderPeriodChart(r);
    } catch (err) {
      if (seq !== reportRequestSeq) return;
      console.error(err);
      if (state.lastSummary) {
        restoreScopeUi(lastCommittedScope);
        setReportStatus("Could not update report. Showing previous data.", "error");
      } else {
        setReportStatus("Could not load report data.", "error");
      }
    }
  }

  async function refreshAll() {
    await Promise.allSettled([refreshReport(), refreshList(), refreshCategories()]);
    syncOfflineBanner();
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

  function initConnectivity() {
    const syncBtn = $("#sync-now-btn");
    if (syncBtn) syncBtn.addEventListener("click", () => flushOutbox());
    window.addEventListener("online", () => {
      syncOfflineBanner();
      flushOutbox();
    });
    window.addEventListener("offline", syncOfflineBanner);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && navigator.onLine !== false) {
        flushOutbox();
      }
    });
    syncOfflineBanner();
  }

  // ---------- service worker ----------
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
    updateGreeting();
    initForm();
    initTabs();
    initSheet();
    initEyeToggle();
    initReportControls();
    initPagination();
    initInstallPrompt();
    initConnectivity();
    syncRangeUi();
    applyPeriodLabels();
    applyLaunchParams();
    registerSW();
    await refreshAll();
    if (navigator.onLine !== false && readOutbox().length > 0) {
      await flushOutbox();
    }
  });
})();
