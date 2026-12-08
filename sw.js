// Lady Spice service worker — installability + static-asset cache only.
// Live data is NEVER cached: /api/* and /uploads/* always go to the network,
// so chat, approvals, music state and battles stay live. The app shell
// (index.html) is network-first, so a new deploy reaches installed apps.
const CACHE = 'lady-spice-v1';
const STATIC = [
  '/',
  '/index.html',
  '/manifest.json',
  '/assets/icon-192.png',
  '/assets/icon-512.png',
  '/assets/icon-maskable-512.png',
  '/assets/apple-touch-icon.png',
  '/assets/gold-chili.webp',
  '/assets/lady-spice-logo.jpg',
  '/assets/gold-chili-3d-ornate.png',
  '/assets/lady-spice-small-connected.png',
  '/assets/welcome-es.mp3',
  '/assets/welcome-en.mp3',
  '/assets/love-you.mp3'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(STATIC)).then(() => self.skipWaiting()).catch(() => {})
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return; // POSTs (all /api writes) go straight to the network
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return; // only our own files
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) return; // live data + user media: network only
  if (url.pathname === '/' || url.pathname.endsWith('/index.html')) {
    // App shell: network first so a new deploy reaches installed apps, cache as fallback.
    e.respondWith(
      fetch(e.request).then(res => {
        if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
        return res;
      }).catch(() => caches.match(e.request))
    );
    return;
  }
  // Static assets (icons, images, audio, manifest): cache first, network fills the cache.
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return res;
    }))
  );
});
