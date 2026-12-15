/* Small service worker for Park Log. It lets the app show notifications,
   receives push messages from your alerts server, and brings the app to the
   front when a notification is tapped. It does not cache or fetch anything.
   Keep it in the same folder as index.html. */
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });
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
