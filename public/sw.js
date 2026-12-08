// Service worker della web app: l'app si apre all'istante con i file salvati sul dispositivo e funziona
// anche senza connessione. I dati (/api) non vengono mai messi in cache.
// VERSION e SHELL vengono inseriti dal server: la versione cambia a ogni aggiornamento del sito.
const VERSION = '__VERSION__';
const SHELL = '__SHELL__';
const CACHE = `appunti-${VERSION}`;

self.addEventListener('install', (event) => {
  // tutti i file della nuova versione vengono scaricati insieme, così non si mischiano mai versioni diverse
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('appunti-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function fromNetwork(request, cache) {
  const res = await fetch(request);
  if (res.ok && res.type === 'basic') cache.put(request, res.clone());
  return res;
}

// ---------- Notifiche push ----------
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: event.data?.text() }; }
  const title = data.title || 'Appunti del Senato';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/monochrome-512.png',
    tag: data.tag,
    data: { url: typeof data.url === 'string' && data.url.startsWith('#/') ? data.url : '#/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const hash = event.notification.data?.url || '#/';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (win) {
      await win.focus().catch(() => {});
      win.postMessage({ type: 'open-url', url: hash });
      return;
    }
    await self.clients.openWindow(`/${hash}`);
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // l'app (pagina principale): subito dalla copia salvata
    if (request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const shell = await cache.match('/');
      if (shell) return shell;
      try {
        return await fromNetwork(request, cache);
      } catch {
        return (await cache.match('/offline.html')) || Response.error();
      }
    }
    // altre pagine (privacy, termini…): dalla rete, con la copia salvata se manca la connessione
    if (request.mode === 'navigate') {
      try {
        return await fromNetwork(request, cache);
      } catch {
        return (await cache.match(request)) || (await cache.match('/offline.html')) || Response.error();
      }
    }
    // script, stili, icone: dalla copia salvata di questa versione, altrimenti dalla rete
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      return await fromNetwork(request, cache);
    } catch {
      return Response.error();
    }
  })());
});
