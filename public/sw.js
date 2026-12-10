const CACHE='santtos-intercom-v19';
const ASSETS=['/','/style.css','/reply.css','/touch-fix.css','/ar.css','/console.css','/native.js','/media-client.js','/vendor/mediasoup-client.min.js','/app.js','/manifest.json','/icon.svg','/icon-192.png'];
self.addEventListener('install',event=>{self.skipWaiting();event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(ASSETS)))});
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{if(event.request.method!=='GET'||new URL(event.request.url).pathname.startsWith('/api/'))return;event.respondWith(fetch(event.request).catch(()=>caches.match(event.request)))});
self.addEventListener('notificationclick',event=>{event.notification.close();event.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(windows=>{for(const window of windows){if('focus'in window)return window.focus()}return clients.openWindow('/')}))});
