const CACHE_NAME = "kernbox-shell-v43";
const SHELL_ASSETS = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache dynamic API, CLI download, auth, OAuth, MCP, WebSocket, preview, or health routes
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/cli/") ||
    url.pathname.startsWith("/auth/") ||
    url.pathname.startsWith("/oauth/") ||
    url.pathname.startsWith("/.well-known/") ||
    url.pathname.startsWith("/ws/") ||
    url.pathname.startsWith("/preview/") ||
    url.pathname.startsWith("/preview-cap/") ||
    url.pathname.startsWith("/share/") ||
    url.pathname.startsWith("/unkernel/") ||
    url.pathname === "/mcp" ||
    url.pathname === "/health"
  ) {
    return;
  }

  // Network-first for HTML navigation, cache-first with background refresh for hashed assets
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req, { cache: "no-store" })
        .then(async (res) => {
          if (res.ok && res.headers.get("X-Kernbox-Shell") === "1") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put("/", copy)).catch(() => {});
          } else if (url.pathname === "/" && !res.redirected) {
            return (await caches.match("/")) || res;
          }
          return res;
        })
        .catch(async () => (await caches.match("/")) || Response.error())
    );
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      caches.match(req).then(
        (cached) =>
          cached ||
          fetch(req).then((res) => {
            if (res.ok && !res.headers.get("Content-Type")?.includes("text/html")) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
            }
            return res;
          })
      )
    );
  }
});
