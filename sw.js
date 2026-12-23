// Lady Spice service worker — installability + static-asset cache + Web Push
// knock alerts for the owner. Live data is NEVER cached: /api/* and
// /uploads/* always go to the network, so chat, approvals, music state and
// battles stay live. The app shell (index.html) is network-first, so a new
// deploy reaches installed apps.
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

// ----- Web Push: knock alerts for the owner -----
// When someone knocks, the server sends a push (see server.js
// notifyOwnerKnock); the service worker shows it as a phone notification,
// even with the app closed. Nothing else pushes — only knocks.
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) {}
  const title = data.title || 'Lady Spice 🌶️';
  const body = data.body || 'Alguien está tocando en Lady Spice.';
  e.waitUntil(
    self.registration.showNotification(title, {
      body: body,
      icon: '/assets/icon-192.png',
      badge: '/assets/icon-192.png',
      tag: 'lady-spice-knock', // one notification at a time — a new knock replaces the old one
      data: { url: (data.url || '/') }
    })
  );
});

// Tapping the notification opens Lady Spice (or brings the open app forward)
// so the owner can approve the knock right away.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      const target = new URL(url, self.location.origin).href;
      const open = list.find(c => c.url === target);
      if (open) return open.focus();
      return clients.openWindow(url);
    })
  );
});
