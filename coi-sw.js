// Cross-origin-isolation service worker for static hosts (GitHub Pages).
// Static hosting cannot set response headers, so this worker re-serves every
// same-scope response with COOP/COEP/CORP attached; the page then becomes
// crossOriginIsolated on its next load. Servers that already send the
// headers (serve.py) never register this worker.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
  // Same-origin GETs must revalidate with the server (a 304 when unchanged):
  // the module graph is un-versioned, so heuristic freshness can pair an old
  // module with a new importer across an edit or a redeploy. Passing the
  // original request keeps its headers and redirect mode — a navigation's
  // redirect:'manual' surfaces as an opaqueredirect (status 0), which the
  // guard below passes through so the browser performs the redirect itself.
  const revalidate = request.method === 'GET'
    && new URL(request.url).origin === self.location.origin
    && request.cache !== 'only-if-cached';
  event.respondWith(
    (revalidate ? fetch(request, { cache: 'no-cache' }) : fetch(request)).then((response) => {
      if (response.status === 0 || response.type === 'opaque') return response;
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});
