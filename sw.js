const CACHE = "practice-app-v3"; // 2026-09-29 手續費+停損補檢查:改版務必進版號,否則已安裝的 PWA 會繼續用舊 app.js
const ASSETS = ["./", "./index.html", "./style.css", "./app.js", "./manifest.json", "./icon.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  if (e.request.url.includes("coinbase.com")) return;
  e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
});
