importScripts('firebase-config.js', 'sync.js');
const CACHE = 'flu-stats-v4';
const FILES = ['./', 'base.css', 'data.js', 'sync.js', 'firebase-config.js', 'logo.png', 'family.svg', 'wave.svg', 'manifest.json', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys()
  .then(ks => Promise.all(ks.filter(k => k.startsWith('flu-stats-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url), scope = new URL(self.registration.scope);
  if (e.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const name = url.pathname.slice(scope.pathname.length), key = name === '' || name === 'index.html' ? './' : name;
  if (!FILES.includes(key)) return;
  const saved = () => caches.open(CACHE).then(c => c.match(key));
  const fresh = fetch(url.href, { cache: 'no-cache' }).then(async r => { if (r.ok) await (await caches.open(CACHE)).put(key, r.clone()); return r; });
  e.waitUntil(fresh.catch(() => {}));
  const slow = new Promise(ok => setTimeout(ok, 3500)).then(saved).then(r => r || fresh);
  e.respondWith(Promise.race([fresh, slow]).catch(async () => (await saved()) || Response.error()));
});

// عند عودة الإنترنت يرسل أندرويد التقارير المحفوظة حتى لو كان التطبيق مغلقًا
self.addEventListener('sync', e => {
  if (e.tag !== 'reports') return;
  e.waitUntil(Sync.flush().then(async r => {
    for (const c of await self.clients.matchAll()) c.postMessage('synced');
    if (r.failed) throw r.failed;
  }));
});
