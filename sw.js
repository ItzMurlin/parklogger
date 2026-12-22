/* Service worker for Park Log.
   1. Offline: it keeps a copy of the app itself (index.html, the manifest and the icons), so the app opens without a connection.
      The app is always fetched from the network first, so a new index.html shows up as soon as you are online; the saved copy is only used
      when the network fails or takes more than a few seconds. Waiting times and other data are never cached here, the app keeps the last
      waits of the same day on its own and always shows the time they are from.
   2. Notifications: it receives push messages from your alerts server and brings the app to the front when a notification is tapped.
   Keep it in the same folder as index.html. */
var CACHE = "parklog-shell-v1";
var SHELL = ["index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png", "favicon-32.png"];
var HOME = new URL("index.html", self.location).href;
var SHELL_URLS = SHELL.map(function (p) { return new URL(p, self.location).href; });

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(SHELL.map(function (u) { return c.add(new Request(u, { cache: "reload" })).catch(function () {}); }));
    }).then(function () { return self.skipWaiting(); })
  );
});
self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      return Promise.all(ks.filter(function (k) { return k.indexOf("parklog-shell-") === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function fromCache(key) { return caches.open(CACHE).then(function (c) { return c.match(key); }); }
function shellFetch(r, e) {
  var nav = r.mode === "navigate", key = nav ? HOME : r.url;
  var net = (nav ? fetch(r) : fetch(new Request(r, { cache: "no-cache" }))).then(function (res) {
    if (res && res.ok && res.type === "basic" && !res.redirected) {
      var cp = res.clone();
      var p = caches.open(CACHE).then(function (c) { return c.put(key, cp); }).catch(function () {});
      try { e.waitUntil(p); } catch (x) {}
    }
    return res;
  });
  return new Promise(function (resolve) {
    var done = false;
    var t = setTimeout(function () {
      fromCache(key).then(function (c) { if (c && !done) { done = true; resolve(c); } });
    }, nav ? 3500 : 6000);
    net.then(function (res) {
      clearTimeout(t);
      if (done) return;
      if (res && res.ok) { done = true; resolve(res); return; }
      fromCache(key).then(function (c) { done = true; resolve(c || res); });
    }, function () {
      clearTimeout(t);
      if (done) return;
      fromCache(key).then(function (c) { done = true; resolve(c || Response.error()); });
    });
  });
}
self.addEventListener("fetch", function (e) {
  var r = e.request;
  if (r.method !== "GET") return;
  var u = new URL(r.url);
  if (u.origin !== self.location.origin) return;
  if (r.mode === "navigate" || SHELL_URLS.indexOf(u.href) >= 0) e.respondWith(shellFetch(r, e));
});

self.addEventListener("push", function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title || "Park Log", {
    body: d.body || "One of your queue alerts was reached.",
    tag: d.tag || "parklog",
    icon: "icon-192.png"
  }));
});
self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (l) {
    for (var i = 0; i < l.length; i++) { if ("focus" in l[i]) return l[i].focus(); }
    if (self.clients.openWindow) return self.clients.openWindow("./");
  }));
});
