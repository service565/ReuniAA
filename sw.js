// Service worker: permite instalar o app e abrir offline com os últimos dados.
// Estratégia: rede primeiro, cache como reserva (o site sempre mostra a versão mais nova quando há internet).
const CACHE = 'reuniaa-v4';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './script.js',
  './manifest.webmanifest',
  './icons/logo.png',
  './icons/icon-192.png',
  'https://cdnjs.cloudflare.com/ajax/libs/PapaParse/5.4.1/papaparse.min.js'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const cacheable = url.origin === self.location.origin ||
                    url.hostname === 'docs.google.com' ||
                    url.hostname === 'cdnjs.cloudflare.com';
  if (!cacheable) return;

  // Planilha: a URL muda a cada acesso (nocache), então guardamos sem a query de cache.
  const cacheKey = url.hostname === 'docs.google.com'
    ? url.origin + url.pathname + '?sheet=' + (url.searchParams.get('sheet') || '')
    : req;

  event.respondWith(
    fetch(req)
      .then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(cacheKey, copy));
        }
        return res;
      })
      .catch(() => caches.match(cacheKey).then(hit => hit || caches.match(req, { ignoreSearch: true })))
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = event.notification.data && event.notification.data.url;
  // Com link da sala: abre a sala direto. Sem link: volta para o app.
  if (target) {
    event.waitUntil(self.clients.openWindow(target));
    return;
  }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      const client = list.find(c => 'focus' in c);
      return client ? client.focus() : self.clients.openWindow('./');
    })
  );
});
