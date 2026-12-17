/**
 * Lina Manufacturing · Enterprise Stock Verification
 * Progressive Web Application (PWA) Service Worker
 */

const CACHE_NAME = 'lina-stock-cache-v10';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/404.html',
  '/lina-logo.png',
  '/manifest.webmanifest',
  '/vendor/lucide.min.js',
  '/vendor/xlsx.full.min.js',
  '/vendor/html5-qrcode.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const asset of STATIC_ASSETS) {
        try {
          await cache.add(asset);
        } catch (err) {
          console.warn(`[PWA SW] Pre-caching warning for ${asset}:`, err.message);
        }
      }
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg && msg.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (msg && msg.type === 'PURGE_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests
  if (event.request.method !== 'GET') return;

  let url;
  try {
    url = new URL(event.request.url);
  } catch (_) {
    return;
  }

  // Strictly ignore non-http/https requests (e.g. chrome-extension://, moz-extension://, data:, blob:)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return;
  }

  // Network-only for API requests (never serve stale version/health/data snapshots)
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' }).catch(() => {
        return new Response(JSON.stringify({ error: 'Network offline. Operating in local cache mode.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        });
      })
    );
    return;
  }

  // Network-first for navigation / HTML requests so installed APK and PWA users immediately receive live updates
  if (event.request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('.html')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' }).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache).catch(() => { });
          }).catch(() => { });
        }
        if (networkResponse && networkResponse.status === 404) {
          return caches.match('/404.html').then((cached404) => cached404 || networkResponse);
        }
        return networkResponse;
      }).catch(() => {
        return caches.match(event.request).then((cached) => {
          return cached || caches.match('/index.html') || caches.match('./index.html') || caches.match('/404.html');
        });
      })
    );
    return;
  }

  // Cache-first, network fallback for static resources (scripts, images, stylesheets)
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then((networkResponse) => {
        if (!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic') {
          return networkResponse;
        }
        if (event.request.url.startsWith('http://') || event.request.url.startsWith('https://')) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache).catch(() => { });
          }).catch(() => { });
        }
        return networkResponse;
      }).catch(() => {
        return caches.match('/404.html') || caches.match('./index.html');
      });
    })
  );
});
