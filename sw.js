// Stock Philou — fonctionnement hors connexion. Changer VERSION à chaque mise à jour.
const VERSION = 'v85';
const CACHE = 'monstock-' + VERSION;
const SHELL = ['./', './index.html', './manifest.webmanifest', './icons/logo-32.png', './icons/logo-192.png', './icons/logo-512.png', './icons/logo-apple-180.png', './icons/badge-96.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin && url.pathname.includes('/boutique/')) return;   // vitrine publique : réseau direct
  // La page : réseau d'abord pour recevoir les mises à jour (requête conditionnelle : rien n'est retéléchargé si la page n'a pas changé).
  // Si le réseau met plus de 3 s (connexion faible), la copie locale s'affiche tout de suite et la nouvelle version est gardée pour la prochaine ouverture.
  if (req.mode === 'navigate') {
    const net = fetch(req.url, { cache: 'no-cache' }).then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); } return r; });
    e.waitUntil(net.then(() => {}, () => {}));
    e.respondWith(caches.match('./index.html').then(hit => {
      if (!hit) return net;
      const slow = new Promise(res => setTimeout(() => res(hit), 3000));
      return Promise.race([net.catch(() => hit), slow]);
    }));
    return;
  }
  // Polices Google : copie locale, rafraîchie en arrière-plan
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open(CACHE).then(c => c.match(req).then(hit => {
      const net = fetch(req).then(r => { c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    })));
    return;
  }
  // Fichiers du site : copie locale d'abord
  if (url.origin === location.origin) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok && url.pathname.includes('/data/')) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return r;
    })));
  }
});

// ---- Notifications push (v78) : affichées même appli fermée ; un appui ouvre la bonne page
const NOTIF_FN = 'https://xeptwyjpeidmfxqvbpay.supabase.co/functions/v1/notif';
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'Stock Philou', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'Stock Philou';
  const opts = { body: d.body || '', icon: 'icons/logo-192.png', badge: 'icons/badge-96.png', tag: d.tag || undefined, renotify: !!d.tag,
    timestamp: d.ts || Date.now(), data: { url: d.url || './', id: d.id || null, k: d.k || null }, lang: 'fr' };
  if (d.image) opts.image = d.image;
  e.waitUntil(Promise.all([
    self.registration.showNotification(title, opts),
    typeof d.badge === 'number' && self.navigator && self.navigator.setAppBadge ? self.navigator.setAppBadge(d.badge).catch(() => {}) : null,
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => cs.forEach(c => c.postMessage({ type: 'notif', id: d.id || null }))),
  ]));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const d = e.notification.data || {};
  const url = new URL(d.url || './', self.registration.scope).href;
  e.waitUntil((async () => {
    if (d.id && d.k) { try { await fetch(`${NOTIF_FN}?task=read&id=${encodeURIComponent(d.id)}&k=${encodeURIComponent(d.k)}`, { method: 'POST' }); } catch (_) { /* hors ligne */ } }
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const mine = cs.find(c => c.url.startsWith(self.registration.scope) && !c.url.includes('/boutique/'));
    if (mine) { try { await mine.focus(); } catch (_) { } mine.postMessage({ type: 'open', url }); return; }
    await self.clients.openWindow(url);
  })());
});
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    const old = e.oldSubscription;
    const key = old && old.options && old.options.applicationServerKey;
    if (!key) return;
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await fetch(`${NOTIF_FN}?task=resub`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ old: old.endpoint, sub: sub.toJSON() }) });
  })());
});
