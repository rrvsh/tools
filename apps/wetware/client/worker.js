const assets = [
  "/",
  "/boot.js",
  "/chat.js",
  "/client.js",
  "/voice.js",
  "/interface.js",
  "/reader.js",
  "/data.js",
  "/screen.css",
  "/font.ttf",
  "/markdown.js",
  "/remend.js",
  "/manifest.webmanifest",
];
self.addEventListener("install", (e) =>
  e.waitUntil(
    caches
      .open("shell-5")
      .then((c) => c.addAll(assets))
      .then(() => self.skipWaiting()),
  ),
);
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (u.origin === location.origin && assets.includes(u.pathname))
    e.respondWith(fetch(e.request).catch(() => caches.match(u.pathname)));
});
