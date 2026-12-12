// Re:Earth inline adaptation layer for kasugai_canvas/web/shared/qml-style.js.
// The Canvas qml-style module is ESM and imports kasc/spatial helpers. The
// Re:Earth UI iframe is a classic inline script, so build_qml_inline.js removes
// those imports and injects this shim before the vendored module.

// kasczip://<zipId>/<path> resolver backed by the panel iframe's _zipCache.
// Raster/SVG resources referenced from a QML inside a ZIP can therefore be
// turned into same-document blob: URLs without crossing the extension context.
var __qmlReearthObjectUrls = {};
var __qmlReearthLogicalUrls = {};
function __qmlReearthZipParts(url) {
  var m = /^kasczip:\/\/([A-Za-z0-9_-]+)\/(.+)$/i.exec(String(url || ""));
  if (!m) return null;
  var path = m[2];
  try { path = decodeURIComponent(path); } catch (e) {}
  return { zipId: m[1], path: path, encodedPath: m[2] };
}
function kascZipLogicalUrl(url) {
  var u = String(url || "");
  return __qmlReearthLogicalUrls[u] || (/^kasczip:\/\//i.test(u) ? u : null);
}
function resolveKascUrl(url) {
  var u = String(url || "");
  if (!/^kasczip:\/\//i.test(u)) return u;
  if (__qmlReearthObjectUrls[u]) return __qmlReearthObjectUrls[u];
  try {
    var parts = __qmlReearthZipParts(u);
    if (!parts || typeof _zipCache === "undefined" || !_zipCache) return u;
    var cache = _zipCache[parts.zipId];
    var zfiles = cache && cache.zfiles;
    var bytes = zfiles && (zfiles[parts.path] || zfiles[parts.encodedPath]);
    if (!bytes) return u;
    var ext = (parts.path.match(/\.([A-Za-z0-9]+)(?:[?#].*)?$/) || [null, ""])[1].toLowerCase();
    var mime = ext === "svg" ? "image/svg+xml" : ext === "png" ? "image/png"
      : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp"
      : ext === "gif" ? "image/gif" : "application/octet-stream";
    var objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    __qmlReearthObjectUrls[u] = objectUrl;
    __qmlReearthLogicalUrls[objectUrl] = u;
    return objectUrl;
  } catch (e) {
    return u;
  }
}

// Minimal spatial-ops subset required by qml-style.js GeometryGenerator support.
var __qmlReearthTurfPromise = null;
var __qmlReearthTurfModule = null;
function turfSync() { return __qmlReearthTurfModule; }
function ensureTurf() {
  if (!__qmlReearthTurfPromise) {
    __qmlReearthTurfPromise = import("https://cdn.jsdelivr.net/npm/@turf/turf@7.4.0/+esm")
      .then(function(m) { __qmlReearthTurfModule = (m.default && m.default.buffer ? m.default : m); return __qmlReearthTurfModule; })
      .catch(function(e) { __qmlReearthTurfPromise = null; throw e; });
  }
  return __qmlReearthTurfPromise;
}
function qmlSpatialGeomBbox(geom) {
  // Canvas spatial-ops returns a numeric array, while qml-style's envelope
  // generation reads named west/south/east/north properties. Provide both.
  var box = [Infinity, Infinity, -Infinity, -Infinity];
  var walk = function(c) {
    if (typeof c?.[0] === "number") {
      if (c[0] < box[0]) box[0] = c[0];
      if (c[1] < box[1]) box[1] = c[1];
      if (c[0] > box[2]) box[2] = c[0];
      if (c[1] > box[3]) box[3] = c[1];
    } else if (Array.isArray(c)) c.forEach(walk);
  };
  walk(geom && geom.coordinates);
  if (box[0] === Infinity) return null;
  box.west = box[0]; box.south = box[1]; box.east = box[2]; box.north = box[3];
  return box;
}
function geomCentroid(geom) {
  var box = qmlSpatialGeomBbox(geom);
  return box ? { lng: (box[0] + box[2]) / 2, lat: (box[1] + box[3]) / 2 } : null;
}
function destinationPoint(p, bearingDeg, distM) {
  var RAD = Math.PI / 180, DEG = 180 / Math.PI, R = 6378137.0;
  var d = distM / R, th = bearingDeg * RAD;
  var f1 = p.lat * RAD, l1 = p.lng * RAD;
  var f2 = Math.asin(Math.sin(f1) * Math.cos(d) + Math.cos(f1) * Math.sin(d) * Math.cos(th));
  var l2 = l1 + Math.atan2(Math.sin(th) * Math.sin(d) * Math.cos(f1), Math.cos(d) - Math.sin(f1) * Math.sin(f2));
  return { lng: ((l2 * DEG + 540) % 360) - 180, lat: f2 * DEG };
}
