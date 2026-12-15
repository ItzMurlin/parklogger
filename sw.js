/* Tiny service worker for Park Log. It only lets the app show notifications
   and bring the app to the front when one is tapped. It does not cache or
   fetch anything. Keep it in the same folder as index.html. */
self.addEventListener("install",function(){self.skipWaiting()});
self.addEventListener("activate",function(e){e.waitUntil(self.clients.claim())});
self.addEventListener("notificationclick",function(e){
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(function(l){
    for(var i=0;i<l.length;i++){if("focus" in l[i])return l[i].focus()}
    if(self.clients.openWindow)return self.clients.openWindow("./");
  }));
});
