/* Paints the surface texture for one time step: height colours, hill shading,
 * country borders and plate boundaries. Shared by the main page and paint-worker.js,
 * so it only uses things that exist in both (OffscreenCanvas or a canvas factory). */
(function (root) {
  "use strict";

  const MANTLE_RGB = [92, 28, 12];
  const BOUNDARY_COLORS = { ridge: "#ff5a4e", subduction: "#4ea3ff", transform: "#7be08a", other: "rgba(220,220,220,0.55)" };
  const OCEAN_STOPS = [[-7000, [8, 24, 58]], [-4500, [18, 52, 104]], [-2500, [34, 92, 158]], [-200, [72, 150, 204]], [0, [140, 206, 226]]];
  const LAND_STOPS = [[0, [86, 128, 70]], [400, [126, 150, 84]], [1200, [176, 160, 108]], [2500, [150, 114, 80]], [4000, [128, 104, 92]], [5500, [236, 234, 230]]];
  const isCrust = (e) => e >= -1500; // continents plus their shelves

  function ramp(stops, v) {
    if (v <= stops[0][0]) return stops[0][1];
    for (let i = 1; i < stops.length; i++) {
      if (v <= stops[i][0]) {
        const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (v - a) / (b - a);
        return [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f, ca[2] + (cb[2] - ca[2]) * f];
      }
    }
    return stops[stops.length - 1][1];
  }

  function isRemoved(mode, v) {
    return (mode === "crust" && !isCrust(v)) || (mode === "ocean" && v >= 0);
  }

  // Elevation resampled `up` times finer with bilinear interpolation, so coastlines follow
  // the smooth sea-level contour instead of the 0.5° cells' staircase.
  function upsample(elev, w, h, up) {
    const W = w * up, H = h * up, out = new Float32Array(W * H);
    for (let Y = 0; Y < H; Y++) {
      const gy = Math.min(h - 1, Math.max(0, (Y + 0.5) / up - 0.5));
      const y0 = Math.floor(gy), y1 = Math.min(h - 1, y0 + 1), fy = gy - y0;
      for (let X = 0; X < W; X++) {
        const gx = Math.min(w - 1, Math.max(0, (X + 0.5) / up - 0.5));
        const x0 = Math.floor(gx), x1 = Math.min(w - 1, x0 + 1), fx = gx - x0;
        const a = elev[y0 * w + x0], b = elev[y0 * w + x1], c = elev[y1 * w + x0], d = elev[y1 * w + x1];
        out[Y * W + X] = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
      }
    }
    return out;
  }

  // Slope terms for hill shading on the elevation grid itself (later smoothed when resampled)
  function slopes(elev, T) {
    const { width: w, height: h } = T;
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const lat = T.north - y * T.resolutionDegrees;
      const kx = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
      for (let x = 0; x < w; x++) {
        const xl = elev[y * w + Math.max(0, x - 1)], xr = elev[y * w + Math.min(w - 1, x + 1)];
        const yu = elev[Math.max(0, y - 1) * w + x], yd = elev[Math.min(h - 1, y + 1) * w + x];
        out[y * w + x] = -(xr - xl) / (2 * kx) - (yd - yu) / 2;
      }
    }
    return out;
  }

  // Colour + hill shade, `up` times finer than the elevation grid: heights and slopes are
  // interpolated, so coastlines follow the smooth sea-level contour, not the cells' staircase.
  function baseImage(elevIn, Tin, mode, seaLevel, up = 1) {
    const sl = seaLevel || 0;
    const slope0 = slopes(elevIn, Tin);
    const elev = up > 1 ? upsample(elevIn, Tin.width, Tin.height, up) : elevIn;
    const slope = up > 1 ? upsample(slope0, Tin.width, Tin.height, up) : slope0;
    const w = Tin.width * up, h = Tin.height * up;
    const img = new ImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const v = elev[i] - sl; // height above the sea level of the time
      const removed = isRemoved(mode, v);
      const c = removed ? MANTLE_RGB : v < 0 ? ramp(OCEAN_STOPS, v) : ramp(LAND_STOPS, v);
      const shade = removed ? 1 : Math.max(0.55, Math.min(1.35, 1 + slope[i] * (v < 0 ? 0.00025 : 0.0007)));
      img.data[i * 4] = Math.min(255, c[0] * shade);
      img.data[i * 4 + 1] = Math.min(255, c[1] * shade);
      img.data[i * 4 + 2] = Math.min(255, c[2] * shade);
      img.data[i * 4 + 3] = 255;
    }
    return img;
  }

  function tracer(texW, texH) {
    const px = (lon) => ((lon + 180) / 360) * texW;
    const py = (lat) => ((90 - lat) / 180) * texH;
    return {
      polygon(ctx, ring) {
        ctx.moveTo(px(ring[0][0]), py(ring[0][1]));
        for (let i = 1; i < ring.length; i++) ctx.lineTo(px(ring[i][0]), py(ring[i][1]));
        ctx.closePath();
      },
      line(ctx, line) {
        ctx.moveTo(px(line[0][0]), py(line[0][1]));
        for (let i = 1; i < line.length; i++) ctx.lineTo(px(line[i][0]), py(line[i][1]));
      },
    };
  }

  /** Paint the static layer. makeCanvas(w, h) returns a canvas (Offscreen or DOM). */
  function paintStatic(opts, makeCanvas) {
    const { elev, countries, boundaries, T, mode, borders, showBoundaries, texW, seaLevel } = opts;
    const up = opts.up || 1;
    const texH = texW / 2;
    const small = makeCanvas(T.width * up, T.height * up);
    small.getContext("2d").putImageData(baseImage(elev, T, mode, seaLevel, up), 0, 0);
    const canvas = makeCanvas(texW, texH);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(small, 0, 0, texW, texH);

    const scale = texW / 4096;
    const tr = tracer(texW, texH);
    if (mode !== "ocean" && borders) {
      ctx.beginPath();
      for (const f of countries.features) for (const poly of f.geometry.coordinates) tr.polygon(ctx, poly[0]);
      ctx.strokeStyle = "rgba(30, 24, 16, 0.45)";
      ctx.lineWidth = 1.1 * scale;
      ctx.stroke();
    }
    if (boundaries && mode !== "crust" && showBoundaries) {
      ctx.lineCap = "round";
      for (const type of ["other", "transform", "subduction", "ridge"]) {
        ctx.beginPath();
        for (const f of boundaries.features) {
          if (f.properties.type !== type) continue;
          const g = f.geometry;
          for (const line of g.type === "LineString" ? [g.coordinates] : g.coordinates) tr.line(ctx, line);
        }
        ctx.strokeStyle = BOUNDARY_COLORS[type];
        ctx.lineWidth = (type === "other" ? 2 : 3.5) * scale;
        ctx.stroke();
      }
    }
    return canvas;
  }

  /** Draw highlighted countries (fill only) over a static layer. */
  function paintSelection(ctx, countries, selected, texW) {
    const tr = tracer(texW, texW / 2);
    for (const f of countries.features) {
      const css = selected.get(f.properties.id);
      if (!css) continue;
      ctx.beginPath();
      for (const poly of f.geometry.coordinates) tr.polygon(ctx, poly[0]);
      // Fill only: countries are split into pieces along plate edges, and
      // stroking every piece would draw those internal edges too.
      ctx.globalAlpha = 0.6;
      ctx.fillStyle = css;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  root.EarthPaint = { paintStatic, paintSelection, isCrust, isRemoved };
})(typeof self !== "undefined" ? self : window);
