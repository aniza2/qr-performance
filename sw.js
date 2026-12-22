// Service worker: офлайн-оболочка приложения.
// Кэширует только файлы страницы (same-origin GET). Запросы к Яндекс OAuth,
// Яндекс Диску и ссылкам на скачивание идут напрямую в сеть и не кэшируются.

const CACHE_NAME = "perf-web-shell-v5";

const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./js/config.js",
  "./js/app.js",
  "./js/oauth.js",
  "./js/yadisk.js",
  "./js/db.js",
  "./js/perf.js",
  "./js/chart.js",
  "./js/cache.js",
  "./js/vendor/sql-wasm.js",
  "./js/vendor/sql-wasm.wasm",
  "./icons/favicon-32.png",
  "./icons/favicon-64.png",
  "./icons/logo.png",
  "./icons/apple-touch-icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  // Всё, что не наш сайт (Яндекс API, OAuth, downloader), — напрямую, без перехвата.
  if (url.origin !== self.location.origin) return;

  // Страницы: сначала сеть (свежая версия), при отсутствии сети — кэш.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./index.html", copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("./index.html").then((r) => r || caches.match("./")))
        .then((r) => r || Response.error())
    );
    return;
  }

  // Скрипты и стили: сначала сеть (чтобы обновления применялись с первой перезагрузки),
  // при отсутствии сети — из кэша.
  if (/\.(?:js|css)$/i.test(url.pathname)) {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || Response.error()))
    );
    return;
  }

  // Остальные файлы страницы (иконки и т. п.): из кэша мгновенно + фоновое обновление из сети.
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      return network.then((res) => res || Response.error());
    })
  );
});
