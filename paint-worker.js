/* Paints surface textures off the main thread so the slider and globe stay smooth. */
importScripts("paint.js");

const cache = new Map(); // url -> Promise of parsed data

function get(url, kind) {
  if (!url) return Promise.resolve(null);
  if (!cache.has(url)) {
    cache.set(url, fetch(url).then((r) => (kind === "bin" ? r.arrayBuffer().then((b) => new Int16Array(b)) : r.json())));
    if (cache.size > 30) cache.delete(cache.keys().next().value);
  }
  return cache.get(url);
}

self.onmessage = async (e) => {
  const { id, urls, T, mode, borders, showBoundaries, texW, seaLevel, up } = e.data;
  try {
    const [elev, countries, boundaries] = await Promise.all([
      get(urls.elevation, "bin"),
      get(urls.countries, "json"),
      get(urls.boundaries, "json"),
    ]);
    const canvas = EarthPaint.paintStatic(
      { elev, countries, boundaries, T, mode, borders, showBoundaries, texW, seaLevel, up },
      (w, h) => new OffscreenCanvas(w, h)
    );
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage({ id, bitmap }, [bitmap]);
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
