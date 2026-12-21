const CACHE_NAME = "sanaru-trainer-shell-v39";
const SHELL_FILES = [
  "./",
  "./index.html",
  "./admin.html",
  "./manifest.json",
  "./css/common.css",
  "./css/app.css",
  "./css/admin.css",
  "./js/core.js",
  "./js/github.js",
  "./js/sound.js",
  "./js/app.js",
  "./js/admin.js",
  "./assets/icon.svg",
  "./assets/mascot.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Never cache GitHub API or Gemini API responses
  if (url.hostname.includes("github.com") || url.hostname.includes("googleapis.com")) {
    return;
  }
  const fetchPromise =
    event.request.method === "GET" && url.origin === self.location.origin
      ? fetch(event.request.url, { cache: "no-cache" })
      : fetch(event.request);
  event.respondWith(
    fetchPromise
      .then((res) => {
        if (event.request.method === "GET" && res.ok && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
