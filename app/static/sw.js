/* spend.it — service worker (offline-first shell, network-only API) */
const CACHE = "spendit-shell-v10";
const SHELL = [
  "/",
  "/static/styles.css",
  "/static/app.js",
  "/static/manifest.webmanifest",
  "/static/icons/icon.svg",
  "/static/icons/favicon-32.png",
  "/static/icons/apple-touch-icon.png",
  "/static/icons/icon-192.png",
  "/static/icons/icon-512.png",
  "/static/icons/icon-maskable-192.png",
  "/static/icons/icon-maskable-512.png",
];
const CDN_ASSETS = [
  "https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.min.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      await cache.addAll(SHELL.map((url) => new Request(url, { cache: "reload" })));
      await Promise.allSettled(CDN_ASSETS.map((url) => cache.add(url)));
    })
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Always go to network for API calls; never cache user data in SW Cache Storage.
  if (url.pathname.startsWith("/api/")) return;

  // Navigation requests: serve cached shell for root (including shortcut query params).
  // Non-root paths go to network first so real 404s remain 404 online.
  const offlineFallback = () =>
    caches
      .match("/")
      .then(
        (res) =>
          res ||
          new Response("Offline", {
            status: 503,
            headers: { "Content-Type": "text/plain" },
          })
      );

  if (req.mode === "navigate") {
    if (url.origin === self.location.origin && url.pathname === "/") {
      event.respondWith(
        caches.match("/").then(
          (cached) =>
            cached ||
            fetch(req)
              .then((res) => {
                if (res && res.ok) {
                  const copy = res.clone();
                  caches.open(CACHE).then((c) => c.put("/", copy)).catch(() => {});
                }
                return res;
              })
              .catch(offlineFallback)
        )
      );
      return;
    }
    event.respondWith(fetch(req).catch(offlineFallback));
    return;
  }

  // Cache-first for static assets and CDN scripts; never fall back to HTML for subresources.
  event.respondWith(
    caches.match(req).then(
      (cached) =>
        cached ||
        fetch(req).then((res) => {
          if (
            res &&
            res.ok &&
            (url.origin === self.location.origin || req.destination === "script")
          ) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
    )
  );
});
