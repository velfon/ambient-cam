/* 電波のない場所でも起動できるように、最後に開けた一式を控えておく。
   つながっているときは必ずネットワークから読むので、古い版が表示されることはない。 */
'use strict';

const CACHE = 'ambient-cam';
const ASSETS = [
  './', 'styles.css', 'app.js', 'manifest.webmanifest', 'icon.svg',
  'fonts/archivo-latin-v25.woff2', 'fonts/azeret-mono-latin-v21.woff2',
];

/* addAll は1つでも失敗すると何も書かないので、新旧のファイルが混ざらない */
async function refresh() {
  const cache = await caches.open(CACHE);
  await cache.addAll(ASSETS.map((u) => new Request(u, { cache: 'no-cache' })));
}

self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(refresh()); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  const page = req.mode === 'navigate';
  const net = fetch(req);
  e.respondWith(net.catch(async () => (await caches.match(page ? './' : req)) || Response.error()));
  if (page) e.waitUntil(net.then((res) => res.ok && refresh()).catch(() => {}));
});
