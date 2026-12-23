// Never put private transcripts, signed files or session lists into a cache.
// An offline launch only shows a local retry page. Online navigation stays fresh.
self.addEventListener("fetch", event => {
  if (event.request.mode !== "navigate" || new URL(event.request.url).pathname !== "/") return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>Offline</title><body style="background:black;color:white;font:20px monospace"><p>Cannot reach this host.</p><a style="color:#e0b468" href="/">Retry</a><script>addEventListener("online",()=>location.reload())</script></body></html>',
    {headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}}
  )));
});
