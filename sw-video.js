/* 2026-12-01: on for every visitor. It no longer downloads anything by itself: the homepage posts
   {type:'cs-save', urls:[...]} once it has loaded and been idle on a FAST line, and the clips are saved one at a
   time. Slow lines never pay for an extra download; any later visit plays saved clips from the device.
   CastSlate video cache (2026-11-17). Registered ONLY for visitors who opened the hidden ?videos=new switch;
   ?videos=old unregisters it. It touches nothing but the homepage's .mp4 clips: everything else passes
   straight to the network untouched.
   First time a clip is requested it goes to the network as normal (nothing waits) and the WHOLE file is
   fetched once in the background and saved; from then on the browser's byte-range requests are answered
   from the saved copy, so return visits play every clip from the device, even on terrible wifi or none. */
var CACHE = 'cs-video-v1';
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
var pending = {};
function saveWhole(url) {
  if (pending[url]) return;
  pending[url] = fetch(url, { credentials: 'omit' }).then(function (r) {
    if (r.ok && r.status === 200) return caches.open(CACHE).then(function (c) { return c.put(url, r); });
  }).catch(function () {}).then(function () { delete pending[url]; });
}
/* 2026-12-19 (owner: "iPhone freeze"): every byte-range request used to read the WHOLE saved clip into memory
   (arrayBuffer) and copy out a slice, so on an iPhone each of Safari's many range requests for the banner cost a full
   1-2 MB read before any bytes came back. The admin stats showed the cosmonaut freezing on iPhone mostly on return
   visits, i.e. when it plays from this cache. Now the saved clip is opened once as a Blob (a handle to the stored
   file, nothing copied) and kept for the life of the worker; a range is a lazy slice of it, so answers start at once. */
var blobs = {}, blobOrder = [];
function blobFor(key, resp) {
  if (blobs[key]) return Promise.resolve(blobs[key]);
  return resp.blob().then(function (b) {
    blobs[key] = b; blobOrder.push(key);
    while (blobOrder.length > 6) { delete blobs[blobOrder.shift()]; }
    return b;
  });
}
function rangeFrom(key, resp, rangeHeader) {
  return blobFor(key, resp).then(function (blob) {
    var size = blob.size, m = /bytes=(\d*)-(\d*)/.exec(rangeHeader || '');
    var start = m && m[1] ? parseInt(m[1], 10) : 0, end = m && m[2] ? parseInt(m[2], 10) : size - 1;
    if (m && !m[1] && m[2]) { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
    end = Math.min(end, size - 1);
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    return new Response(blob.slice(start, end + 1, 'video/mp4'), { status: 206, statusText: 'Partial Content', headers: {
      'Content-Type': 'video/mp4', 'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
      'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } });
  });
}
self.addEventListener('fetch', function (e) {
  var req = e.request, u = req.url;
  if (req.method !== 'GET') return;
  if (!/\/(video-formats\/reel[567](-lite)?|assets\/banner|assets\/video)\/[^?]+\.mp4(\?|$)/.test(u)) return;
  var key = u.split('?')[0];
  e.respondWith(caches.open(CACHE).then(function (c) {
    return saved(c, key).then(function (hit) {
      if (hit) return req.headers.get('range') ? rangeFrom(key, hit, req.headers.get('range')) : hit;
      return fetch(req);
    });
  }));
});

/* 2026-12-30: the homepage clips were re-indexed under new names (tools/media/rechunk.py), pictures identical. A visitor who
   already has the old copy keeps using it, so nobody downloads the same film twice. */
function oldName(u) {
  var o = u.replace('/video-formats/reel7-lite/', '/video-formats/reel5-lite/').replace('/video-formats/reel7/', '/video-formats/reel6/');
  return o !== u ? o : u.replace(/-c\.mp4$/, '.mp4');
}
function saved(c, key) {
  return c.match(key).then(function (hit) { if (hit) return hit; var o = oldName(key); return o === key ? undefined : c.match(o); });
}
var saveQ = [], saving = false;
function saveNext() {
  if (saving || !saveQ.length) return;
  saving = true;
  var u = saveQ.shift();
  caches.open(CACHE).then(function (c) { return saved(c, u).then(function (hit) {
    if (hit) return;
    return fetch(u, { credentials: 'omit' }).then(function (r) { if (r.ok && r.status === 200) return c.put(u, r); });
  }); }).catch(function () {}).then(function () { saving = false; saveNext(); });
}
self.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.type !== 'cs-save' || !Array.isArray(d.urls)) return;
  d.urls.forEach(function (u) {
    var key = String(u).split('?')[0];
    if (/\/(video-formats\/reel[567](-lite)?|assets\/banner|assets\/video)\/[^?]+\.mp4$/.test(key) && saveQ.indexOf(key) < 0) saveQ.push(key);
  });
  saveNext();
});
