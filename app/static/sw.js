/* spend.it — service worker (cache-first shell, network-only API) */

// The server replaces the token below with a content hash of every static
// asset when it serves /sw.js (see shell_version() in app/main.py). Any change
// to the shell therefore yields a byte-different worker and a fresh cache;
// there is no version number to bump by hand.
const CACHE_PREFIX = "spendit-shell-";
const CACHE = CACHE_PREFIX + "__SHELL_VERSION__";

// Everything the app needs to start and run with no network.
const SHELL = [
  "/",
  "/static/styles.css",
  "/static/app.js",
  "/static/vendor/chart.umd.js",
  "/static/manifest.webmanifest",
  "/static/icons/icon.svg",
  "/static/icons/favicon-32.png",
  "/static/icons/apple-touch-icon.png",
  "/static/icons/icon-192.png",
  "/static/icons/icon-512.png",
  "/static/icons/icon-maskable-192.png",
  "/static/icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  // `cache: "reload"` bypasses the HTTP cache so a new worker never precaches
  // a stale copy. No skipWaiting here: the page asks for it from the update
  // banner, so a running session is never switched to new code mid-use.
  event.waitUntil(precacheShell());
});

async function precacheShell() {
  // Fetch everything before storing anything, and refuse answers that are not
  // the shell itself: a redirect followed to a proxy's login page is a 200
  // too, and caching it as "/" would break every later launch.
  const responses = await Promise.all(
    SHELL.map(async (url) => {
      const res = await fetch(new Request(url, { cache: "reload" }));
      if (!res.ok || res.redirected) throw new Error(`Precache failed: ${url}`);
      return res;
    })
  );
  const cache = await caches.open(CACHE);
  await Promise.all(SHELL.map((url, i) => cache.put(url, responses[i])));
}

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
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function offlineShell(cache) {
  return cache.match("/").then(
    (res) =>
      res ||
      new Response("Offline", {
        status: 503,
        headers: { "Content-Type": "text/plain" },
      })
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // User data always comes from the network and is never stored in Cache Storage.
  if (url.pathname.startsWith("/api/")) return;

  if (req.mode === "navigate") {
    // "Sign in" in the app navigates to /?reauth=… when an auth proxy in front
    // of the server wants a fresh login. The browser handles that navigation
    // itself (redirects, credential prompts, login pages); the app then
    // returns to the cached shell.
    if (url.pathname === "/" && url.searchParams.has("reauth")) return;

    event.respondWith(
      caches.open(CACHE).then((cache) => {
        // The app itself (including shortcut URLs such as /?action=add) starts
        // from the cached shell, so launch is instant and works offline.
        if (url.pathname === "/") {
          return cache.match("/").then((cached) => cached || fetch(req));
        }
        // Other documents (e.g. /docs) stay live so real 404s remain 404s;
        // the shell is only a last resort when the network is unreachable.
        return fetch(req).catch(() => offlineShell(cache));
      })
    );
    return;
  }

  // Only the static shell is cached. Anything else same-origin (for example
  // /openapi.json) goes straight to the network so it can never go stale.
  if (!url.pathname.startsWith("/static/")) return;

  event.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(req).then(
        (cached) =>
          cached ||
          fetch(req).then((res) => {
            // Same rule as the precache: a followed redirect is not the asset.
            if (res.ok && !res.redirected) cache.put(req, res.clone()).catch(() => {});
            return res;
          })
      )
    )
  );
});
