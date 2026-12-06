/* Earth Timescaped: static CesiumJS viewer for pre-built plate reconstruction slices.
 *
 * Keyframes (every 5 Myr in the past, 10 Myr in the future) hold an elevation grid
 * (PALEOMAP PaleoDEMs re-aligned to the Müller et al. 2022 plates), the plate under every
 * mesh vertex, countries and plate boundaries. Between keyframes the crust moves smoothly:
 * the mesh is split into one piece per plate, and each piece is rotated with its plate's
 * real rotation for the exact time on the slider. Colours, hill shading, borders, chosen
 * countries and plate boundaries are painted into a texture that moves with the crust.
 */
(async function () {
  "use strict";

  const MANTLE_DEPTH = -7000; // metres; where removed crust or ocean is cut down to
  const PALETTE = ["#f2b84b", "#e8505b", "#3fb6a8", "#8f6fff", "#ff8c42", "#4ea3ff", "#d65db1", "#9bd14b"];
  const PLAY_SPEED = 6; // million years per second

  // ---------- Viewer ----------
  const viewer = new Cesium.Viewer("globe", {
    baseLayer: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    animation: false,
    timeline: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    terrainProvider: new Cesium.EllipsoidTerrainProvider(),
  });
  const scene = viewer.scene;
  window.__viewer = viewer;
  scene.globe.show = false; // our own crust mesh replaces the globe surface
  // Only redraw when something changes (camera, time, selection), not 60 times a second.
  scene.requestRenderMode = true;
  scene.maximumRenderTimeChange = Infinity;
  scene.fog.enabled = false;
  scene.highDynamicRange = false;
  scene.screenSpaceCameraController.minimumZoomDistance = 400000;
  scene.logarithmicDepthBuffer = true;
  // With the built-in globe hidden, Cesium can't stop the camera at the ground,
  // so keep it above the highest (exaggerated) mountains ourselves.
  const MIN_ALTITUDE = 500000;
  const exaggerationNow = () => Number(document.getElementById("relief").value);
  // Cesium's zoom can produce an invalid camera when there is no globe under the
  // cursor (e.g. zooming while tilted). Restore the last good view if that happens.
  let goodView = null;
  scene.preRender.addEventListener(() => {
    const cam = viewer.camera;
    const p = cam.positionWC;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z) || !Number.isFinite(cam.pitch)) {
      if (goodView) cam.setView(goodView);
      return;
    }
    goodView = {
      destination: Cesium.Cartesian3.clone(cam.position),
      orientation: { direction: Cesium.Cartesian3.clone(cam.direction), up: Cesium.Cartesian3.clone(cam.up) },
    };
  });
  scene.preRender.addEventListener(() => {
    const c = viewer.camera.positionCartographic;
    if (!c) return;
    const floor = Math.max(MIN_ALTITUDE, 9000 * exaggerationNow() + 150000);
    if (c.height < floor) {
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, floor),
        orientation: { heading: viewer.camera.heading, pitch: viewer.camera.pitch, roll: viewer.camera.roll },
      });
    }
  });
  viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(70, 15, 22000000) });
  const maxTex = scene.context._gl.getParameter(scene.context._gl.MAX_TEXTURE_SIZE);
  const smallScreen = Math.min(window.innerWidth, window.innerHeight) < 700;
  const TEX_W = Math.min(smallScreen ? 2048 : 4096, maxTex);
  const TEX_H = TEX_W / 2;

  // ---------- UI ----------
  const $ = (id) => document.getElementById(id);
  const ui = {
    slider: $("time-slider"), label: $("time-label"), ticks: $("ticks"), play: $("play"), loading: $("loading"),
    search: $("country-search"), results: $("country-results"), selectedList: $("selected-countries"),
    hint: $("selected-hint"), borders: $("toggle-borders"), boundaries: $("toggle-boundaries"),
    legend: $("boundary-legend"), tracks: $("toggle-tracks"), relief: $("relief"), reliefValue: $("relief-value"),
  };

  const [manifest, countryIndex, tracks, rotations] = await Promise.all([
    fetch("data/manifest.json").then((r) => r.json()),
    fetch("data/countries_index.json").then((r) => r.json()),
    fetch("data/tracks.json").then((r) => r.json()),
    fetch("data/rotations.bin").then((r) => r.arrayBuffer()).then((b) => new Float32Array(b)),
  ]);
  const T = manifest.terrain;
  const M = manifest.motion;
  const steps = manifest.steps.slice().sort((a, b) => b.time - a.time); // 100 Ma … 0 … future
  const T_OLD = steps[0].time, T_NEW = steps[steps.length - 1].time; // 100, -50
  const countryName = Object.fromEntries(countryIndex.map((c) => [c.id, c.name]));
  const selected = new Map(); // id -> CSS colour
  let mode = "both";
  let exaggeration = Number(ui.relief.value);
  let time = 0; // Ma; negative = future
  let current = null; // { step, data, bundle }
  let selectionVersion = 0;

  // ---------- Timeline ----------
  const SPAN = T_OLD - T_NEW;
  ui.slider.min = "0";
  ui.slider.max = String(SPAN);
  ui.slider.step = "0.5";
  ui.slider.value = String(T_OLD - time);
  [100, 80, 60, 40, 20, 0, -10, -20, -40, -50].forEach((t) => {
    const el = document.createElement("span");
    el.style.left = `${((T_OLD - t) / SPAN) * 100}%`;
    el.textContent = t === 0 ? "Now" : t > 0 ? `${t} Ma` : `+${-t}`;
    if (t < 0) el.classList.add("future");
    ui.ticks.appendChild(el);
  });
  function describe(t) {
    const r = Math.round(t * 2) / 2;
    if (Math.abs(r) < 0.25) return "Today";
    if (r > 0) return `${r} million years ago`;
    return `${-r} million years from now<span class="proj">projection</span>`;
  }

  // ---------- Plate rotations ----------
  const NT = M.times[1] - M.times[0] + 1;
  function quatAt(pi, t, out) {
    const f = Math.min(Math.max(t, M.times[0]), M.times[1]) - M.times[0];
    const i = Math.min(Math.floor(f), NT - 2), u = f - i;
    const a = (pi * NT + i) * 4, b = a + 4;
    let x = rotations[a] * (1 - u) + rotations[b] * u;
    let y = rotations[a + 1] * (1 - u) + rotations[b + 1] * u;
    let z = rotations[a + 2] * (1 - u) + rotations[b + 2] * u;
    let w = rotations[a + 3] * (1 - u) + rotations[b + 3] * u;
    const n = Math.hypot(x, y, z, w) || 1;
    out.x = x / n; out.y = y / n; out.z = z / n; out.w = w / n;
    return out;
  }
  const qa = new Cesium.Quaternion(), qb = new Cesium.Quaternion(), qr = new Cesium.Quaternion();
  const m3 = new Cesium.Matrix3();
  // Rotation moving material on plate pi from its keyframe position (tk) to time t
  function plateMatrix(pi, t, tk, result) {
    quatAt(pi, t, qa);
    quatAt(pi, tk, qb);
    Cesium.Quaternion.conjugate(qb, qb);
    Cesium.Quaternion.multiply(qa, qb, qr);
    Cesium.Matrix3.fromQuaternion(qr, m3);
    return Cesium.Matrix4.fromRotationTranslation(m3, Cesium.Cartesian3.ZERO, result);
  }

  // ---------- Data loading ----------
  const dataCache = new Map();
  function loadData(step) {
    if (!dataCache.has(step.label)) {
      const json = (k) => (step.files[k] ? fetch(`data/${step.files[k]}`).then((r) => r.json()) : null);
      const bin = (k, Type) => fetch(`data/${step.files[k]}`).then((r) => r.arrayBuffer()).then((b) => new Type(b));
      dataCache.set(step.label, Promise.all([bin("elevation", Int16Array), bin("plates", Uint16Array), json("countries"), json("boundaries")])
        .then(([elev, plates, countries, boundaries]) => {
          for (const f of countries.features) {
            let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
            for (const poly of f.geometry.coordinates) for (const [x, y] of poly[0]) {
              if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
            f.bbox = [x0, y0, x1, y1];
          }
          return { elev, plates, countries, boundaries, static: {} };
        }));
    }
    return dataCache.get(step.label);
  }

  // ---------- Surface texture (painted in a worker when possible) ----------
  const worker = typeof OffscreenCanvas !== "undefined" && window.Worker ? new Worker("paint-worker.js") : null;
  let jobId = 0;
  const jobs = new Map();
  if (worker) {
    worker.onmessage = (e) => {
      const job = jobs.get(e.data.id);
      jobs.delete(e.data.id);
      if (!job) return;
      if (e.data.error) job.reject(new Error(e.data.error));
      else job.resolve(e.data.bitmap);
    };
  }
  const staticKey = () => `${mode}|${ui.borders.checked}|${ui.boundaries.checked}`;
  function staticLayer(step, data) {
    const key = staticKey();
    if (!data.static[key]) {
      const opts = { T, mode, borders: ui.borders.checked, showBoundaries: ui.boundaries.checked, texW: TEX_W };
      data.static = {
        [key]: worker
          ? new Promise((resolve, reject) => {
              const id = ++jobId;
              jobs.set(id, { resolve, reject });
              const url = (k) => (step.files[k] ? new URL(`data/${step.files[k]}`, location.href).href : null);
              worker.postMessage({ id, urls: { elevation: url("elevation"), countries: url("countries"), boundaries: url("boundaries") }, ...opts });
            })
          : Promise.resolve(EarthPaint.paintStatic({ ...opts, elev: data.elev, countries: data.countries, boundaries: data.boundaries }, (w, h) => {
              const c = document.createElement("canvas");
              c.width = w; c.height = h;
              return c;
            })),
      };
    }
    return data.static[key];
  }
  async function composeTexture(step, data) {
    const base = await staticLayer(step, data);
    const canvas = document.createElement("canvas");
    canvas.width = TEX_W; canvas.height = TEX_H;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(base, 0, 0);
    if (selected.size && mode !== "ocean") EarthPaint.paintSelection(ctx, data.countries, selected, TEX_W);
    return canvas;
  }

  // ---------- 3D crust, one piece per plate ----------
  const shownHeight = (e) => (EarthPaint.isRemoved(mode, e) ? MANTLE_DEPTH : e);
  const stride = M.meshStride, MW = M.meshWidth, MH = M.meshHeight;

  function buildPieces(data) {
    const n = MW * MH;
    const pos = new Float64Array(n * 3);
    const st = new Float32Array(n * 2);
    const ellipsoid = Cesium.Ellipsoid.WGS84;
    const carto = new Cesium.Cartographic();
    const out = new Cesium.Cartesian3();
    for (let j = 0; j < MH; j++) {
      const gy = Math.min(j * stride, T.height - 1);
      carto.latitude = Cesium.Math.toRadians(T.north - gy * T.resolutionDegrees);
      for (let i = 0; i < MW; i++) {
        const gx = Math.min(i * stride, T.width - 1), k = j * MW + i;
        carto.longitude = Cesium.Math.toRadians(T.west + gx * T.resolutionDegrees);
        carto.height = shownHeight(data.elev[gy * T.width + gx]) * exaggeration;
        ellipsoid.cartographicToCartesian(carto, out);
        pos[k * 3] = out.x; pos[k * 3 + 1] = out.y; pos[k * 3 + 2] = out.z;
        st[k * 2] = gx / (T.width - 1);
        st[k * 2 + 1] = 1 - gy / (T.height - 1);
      }
    }
    // Group triangles by the plate of their first corner
    const groups = new Map();
    const push = (pi, a, b, c) => {
      let g = groups.get(pi);
      if (!g) groups.set(pi, (g = []));
      g.push(a, b, c);
    };
    for (let y = 0; y < MH - 1; y++) {
      for (let x = 0; x < MW - 1; x++) {
        const a = y * MW + x, b = a + 1, c = a + MW, d = c + 1;
        push(data.plates[a], a, c, b);
        push(data.plates[d], b, c, d);
      }
    }
    const pieces = [];
    for (const [pi, tri] of groups) {
      const remap = new Map();
      const idx = new Uint32Array(tri.length);
      const ps = [], ss = [];
      for (let i = 0; i < tri.length; i++) {
        const v = tri[i];
        let r = remap.get(v);
        if (r === undefined) {
          r = remap.size;
          remap.set(v, r);
          ps.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
          ss.push(st[v * 2], st[v * 2 + 1]);
        }
        idx[i] = r;
      }
      const positions = new Float64Array(ps);
      pieces.push({
        pi,
        geometry: new Cesium.Geometry({
          attributes: {
            position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
            st: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: new Float32Array(ss) }),
          },
          indices: idx,
          primitiveType: Cesium.PrimitiveType.TRIANGLES,
          boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
        }),
      });
    }
    return pieces;
  }

  // Bundles: everything needed to draw one keyframe, kept for the current keyframe and
  // its neighbours. Rebuilt when display settings change.
  const bundles = new Map(); // label -> { key, ready: Promise<bundle>, prims, appearance }
  const settingsKey = () => `${staticKey()}|${exaggeration}|${selectionVersion}`;
  const collection = scene.primitives.add(new Cesium.PrimitiveCollection());

  function destroyBundle(b) {
    if (!b.prims) return;
    for (const { prim } of b.prims) collection.remove(prim);
    if (b.appearance && b.appearance.material && !b.appearance.material.isDestroyed()) b.appearance.material.destroy();
    b.prims = null;
  }

  function ensureBundle(step, data) {
    const key = settingsKey();
    const have = bundles.get(step.label);
    if (have && have.key === key) return have.ready;
    const entry = { key, step, prims: null, appearance: null };
    entry.ready = composeTexture(step, data).then((texture) => {
      if (bundles.get(step.label) !== entry) return null; // superseded
      const appearance = new Cesium.MaterialAppearance({
        material: Cesium.Material.fromType("Image", { image: texture }),
        flat: true,
        faceForward: false,
        closed: false,
        materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
      });
      entry.appearance = appearance;
      entry.prims = buildPieces(data).map(({ pi, geometry }) => ({
        pi,
        prim: collection.add(new Cesium.Primitive({
          geometryInstances: new Cesium.GeometryInstance({ geometry, id: `crust|${pi}` }),
          appearance,
          asynchronous: false,
          compressVertices: false,
          show: false,
        })),
      }));
      if (have) destroyBundle(have);
      return entry;
    });
    bundles.set(step.label, entry);
    if (have && !have.prims) have.ready.then(() => destroyBundle(have));
    return entry.ready;
  }

  // Seen through gaps where plates have pulled apart between keyframes: new ocean floor.
  let backdrop = null;
  function updateBackdrop() {
    if (backdrop) scene.primitives.remove(backdrop);
    const depth = -3500 * exaggeration;
    const r = Cesium.Ellipsoid.WGS84.radii;
    const color = mode === "both" ? "#1f4f8c" : mode === "crust" ? "#4a1608" : "#1f4f8c";
    backdrop = scene.primitives.add(new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({
        geometry: new Cesium.EllipsoidGeometry({
          radii: new Cesium.Cartesian3(r.x + depth, r.y + depth, r.z + depth),
          vertexFormat: Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
          stackPartitions: 64,
          slicePartitions: 64,
        }),
        attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(color)) },
      }),
      appearance: new Cesium.PerInstanceColorAppearance({ flat: true }),
      asynchronous: false,
    }));
    scene.primitives.lowerToBottom(backdrop);
  }

  // ---------- Placing everything at the current time ----------
  const nearestStepIndex = (t) => {
    let best = 0;
    for (let i = 1; i < steps.length; i++) if (Math.abs(steps[i].time - t) < Math.abs(steps[best].time - t)) best = i;
    return best;
  };
  let shown = null; // bundle on screen

  function placeBundle(b) {
    const tk = b.step.time;
    for (const { pi, prim } of b.prims) {
      prim.modelMatrix = plateMatrix(pi, time, tk, prim.modelMatrix || new Cesium.Matrix4());
    }
  }

  function showBundle(b) {
    if (shown && shown !== b && shown.prims) for (const { prim } of shown.prims) prim.show = false;
    shown = b;
    for (const { prim } of b.prims) prim.show = true;
    placeBundle(b);
  }

  let wantedLabel = null;
  async function setTime(t) {
    time = Math.min(T_OLD, Math.max(T_NEW, t));
    ui.label.innerHTML = describe(time);
    const index = nearestStepIndex(time);
    const step = steps[index];
    // Keep moving whatever is on screen right away; it stays correct, just from a farther keyframe.
    if (shown && shown.prims) placeBundle(shown);
    updateTrackMarkers();
    scene.requestRender();
    if (shown && shown.step === step && shown.key === settingsKey()) return;
    wantedLabel = step.label;
    const loadingTimer = !shown ? setTimeout(() => (ui.loading.style.display = "block"), 300) : null;
    const data = await loadData(step);
    const bundle = await ensureBundle(step, data);
    clearTimeout(loadingTimer);
    ui.loading.style.display = "none";
    if (!bundle || wantedLabel !== step.label || !bundle.prims) return;
    current = { step, data, bundle };
    showBundle(bundle);
    scene.requestRender();
    scheduleWarmup(index);
    evictFar(index);
    window.__rendered = performance.now();
  }

  // Rebuild what's on screen after a display setting changes
  function refresh() {
    drawTracks();
    setTime(time);
  }

  let warmToken = 0;
  function scheduleWarmup(index) {
    const token = ++warmToken;
    const order = [index + 1, index - 1, index + 2, index - 2].filter((j) => j >= 0 && j < steps.length);
    const next = () => {
      if (token !== warmToken || !order.length) return;
      const j = order.shift();
      loadData(steps[j])
        .then((data) => (token === warmToken ? ensureBundle(steps[j], data) : null))
        .then(() => setTimeout(next, 50));
    };
    setTimeout(next, 150);
  }

  function evictFar(index) {
    for (const [label, b] of bundles) {
      const i = steps.findIndex((s) => s.label === label);
      if (Math.abs(i - index) > 2 && b !== shown) {
        destroyBundle(b);
        bundles.delete(label);
        dataCache.get(label) && dataCache.get(label).then((d) => (d.static = {}));
      }
    }
  }

  // ---------- Tracks (country paths through time) ----------
  const trackLines = scene.primitives.add(new Cesium.PolylineCollection());
  const trackPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const markerPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  // Labels are HTML elements placed over the globe (Cesium's LabelCollection
  // breaks the depth-range maths when the built-in globe is hidden).
  const labelLayer = document.createElement("div");
  labelLayer.id = "track-labels";
  document.body.appendChild(labelLayer);
  let labelItems = [];
  function addLabel(position, text, strong) {
    const el = document.createElement("div");
    el.className = strong ? "track-label strong" : "track-label";
    el.textContent = text;
    labelLayer.appendChild(el);
    const item = { position, el };
    labelItems.push(item);
    return item;
  }
  const scratch = new Cesium.Cartesian2();
  scene.postRender.addEventListener(() => {
    if (!labelItems.length) return;
    const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, viewer.camera.positionWC);
    for (const { position, el } of labelItems) {
      const win = Cesium.SceneTransforms.worldToWindowCoordinates(scene, position, scratch);
      const visible = win && occluder.isPointVisible(position);
      el.style.display = visible ? "block" : "none";
      if (visible) el.style.transform = `translate(${win.x + 10}px, ${win.y - 22}px)`;
    }
  });
  const trackLift = () => 9000 * exaggeration * 0.35 + 30000;

  function trackPosition(tr, t) {
    // tr: [[time, lon, lat], ...] sorted old -> new; interpolate on the sphere
    let i = 0;
    while (i < tr.length - 2 && tr[i + 1][0] > t) i++;
    const [t0, lon0, lat0] = tr[i], [t1, lon1, lat1] = tr[i + 1];
    const u = t0 === t1 ? 0 : Math.min(1, Math.max(0, (t0 - t) / (t0 - t1)));
    const a = Cesium.Cartesian3.fromDegrees(lon0, lat0, 0), b = Cesium.Cartesian3.fromDegrees(lon1, lat1, 0);
    const p = Cesium.Cartesian3.lerp(a, b, u, new Cesium.Cartesian3());
    const c = Cesium.Cartographic.fromCartesian(p);
    return Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, trackLift());
  }
  const sortedTrack = (cid) => (tracks[cid] ? tracks[cid].slice().sort((a, b) => b[0] - a[0]) : null);

  let markerLabels = [];
  function drawTracks() {
    trackLines.removeAll(); trackPoints.removeAll();
    labelLayer.innerHTML = ""; labelItems = []; markerLabels = [];
    if (ui.tracks.checked) {
      for (const [cid, css] of selected) {
        const pts = sortedTrack(cid);
        if (!pts) continue;
        const color = Cesium.Color.fromCssColorString(css);
        const pos = pts.map(([, lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, trackLift()));
        trackLines.add({
          positions: pos,
          width: 3,
          material: Cesium.Material.fromType("PolylineOutline", { color, outlineColor: Cesium.Color.BLACK, outlineWidth: 1 }),
        });
        pts.forEach(([t], i) => {
          if (t % 10 !== 0) return;
          trackPoints.add({ position: pos[i], pixelSize: 6, color, outlineColor: Cesium.Color.BLACK, outlineWidth: 1 });
          if (t === 100 || t === -50) addLabel(pos[i], t > 0 ? `${t} Ma` : `+${-t} Myr`, false);
        });
      }
    }
    updateTrackMarkers();
    scene.requestRender();
  }

  function updateTrackMarkers() {
    markerPoints.removeAll();
    for (const item of markerLabels) { item.el.remove(); labelItems.splice(labelItems.indexOf(item), 1); }
    markerLabels = [];
    if (!ui.tracks.checked) return;
    for (const [cid, css] of selected) {
      const pts = sortedTrack(cid);
      if (!pts) continue;
      const position = trackPosition(pts, time);
      markerPoints.add({ position, pixelSize: 13, color: Cesium.Color.WHITE, outlineColor: Cesium.Color.fromCssColorString(css), outlineWidth: 4 });
      markerLabels.push(addLabel(position, countryName[cid] || cid, true));
    }
  }

  // ---------- Slider and play ----------
  let pending = null;
  ui.slider.addEventListener("input", () => {
    const t = T_OLD - Number(ui.slider.value);
    ui.label.innerHTML = describe(t);
    if (pending === null) requestAnimationFrame(() => { const v = pending; pending = null; setTime(v); });
    pending = t;
  });

  let playing = false, lastFrame = 0;
  function stopPlaying() {
    playing = false;
    ui.play.textContent = "▶";
    ui.play.setAttribute("aria-label", "Play");
  }
  function playFrame(now) {
    if (!playing) return;
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    const t = time - PLAY_SPEED * dt;
    if (t <= T_NEW) { setTime(T_NEW); ui.slider.value = String(SPAN); return stopPlaying(); }
    ui.slider.value = String(T_OLD - t);
    setTime(t);
    requestAnimationFrame(playFrame);
  }
  ui.play.addEventListener("click", () => {
    if (playing) return stopPlaying();
    if (time <= T_NEW + 0.5) setTime(T_OLD);
    playing = true;
    ui.play.textContent = "❚❚";
    ui.play.setAttribute("aria-label", "Pause");
    lastFrame = performance.now();
    requestAnimationFrame(playFrame);
  });

  // ---------- Layer controls ----------
  document.querySelectorAll(".segmented button").forEach((btn) =>
    btn.addEventListener("click", () => {
      mode = btn.dataset.mode;
      document.querySelectorAll(".segmented button").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-pressed", String(b === btn));
      });
      updateBackdrop();
      refresh();
    })
  );
  ui.borders.addEventListener("change", refresh);
  ui.boundaries.addEventListener("change", () => {
    ui.legend.style.display = ui.boundaries.checked ? "" : "none";
    refresh();
  });
  ui.tracks.addEventListener("change", drawTracks);
  let reliefTimer = null;
  ui.relief.addEventListener("input", () => {
    exaggeration = Number(ui.relief.value);
    ui.reliefValue.textContent = `${exaggeration}×`;
    clearTimeout(reliefTimer);
    reliefTimer = setTimeout(() => { updateBackdrop(); refresh(); }, 150);
  });
  ui.reliefValue.textContent = `${exaggeration}×`;

  // ---------- Country selection ----------
  function selectionChanged() {
    selectionVersion++;
    renderSelected();
    refresh();
  }
  function renderSelected() {
    ui.selectedList.innerHTML = "";
    for (const [cid, css] of selected) {
      const li = document.createElement("li");
      const color = document.createElement("input");
      color.type = "color"; color.value = css; color.title = "Change colour";
      color.addEventListener("change", () => { selected.set(cid, color.value); selectionChanged(); });
      const name = document.createElement("span");
      name.className = "name"; name.textContent = countryName[cid] || cid;
      const fly = document.createElement("button");
      fly.textContent = "Go to"; fly.title = "Fly to this country at the current time";
      fly.addEventListener("click", () => flyTo(cid));
      const rm = document.createElement("button");
      rm.textContent = "✕"; rm.setAttribute("aria-label", `Remove ${name.textContent}`);
      rm.addEventListener("click", () => removeCountry(cid));
      li.append(color, name, fly, rm);
      ui.selectedList.appendChild(li);
    }
    ui.hint.style.display = selected.size ? "none" : "";
  }
  function addCountry(cid) {
    if (selected.has(cid)) return;
    const used = new Set(selected.values());
    selected.set(cid, PALETTE.find((c) => !used.has(c)) || PALETTE[selected.size % PALETTE.length]);
    selectionChanged();
  }
  function removeCountry(cid) {
    selected.delete(cid);
    selectionChanged();
  }
  function flyTo(cid) {
    const pts = sortedTrack(cid);
    if (!pts) return;
    const p = Cesium.Cartographic.fromCartesian(trackPosition(pts, time));
    viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromRadians(p.longitude, p.latitude, 9000000), duration: 1.5 });
  }

  // Search box with keyboard support
  let matches = [], active = -1;
  function renderResults() {
    ui.results.innerHTML = "";
    matches.forEach((c, i) => {
      const li = document.createElement("li");
      li.textContent = c.name;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === active));
      li.addEventListener("mousedown", (e) => { e.preventDefault(); choose(c); });
      ui.results.appendChild(li);
    });
    ui.results.style.display = matches.length ? "block" : "none";
  }
  function choose(c) { addCountry(c.id); ui.search.value = ""; matches = []; renderResults(); }
  ui.search.addEventListener("input", () => {
    const q = ui.search.value.trim().toLowerCase();
    matches = q
      ? countryIndex.filter((c) => c.name.toLowerCase().includes(q) && !selected.has(c.id))
          .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q)).slice(0, 12)
      : [];
    active = matches.length ? 0 : -1;
    renderResults();
  });
  ui.search.addEventListener("keydown", (e) => {
    if (!matches.length) return;
    if (e.key === "ArrowDown") active = (active + 1) % matches.length;
    else if (e.key === "ArrowUp") active = (active - 1 + matches.length) % matches.length;
    else if (e.key === "Enter") return choose(matches[active]);
    else if (e.key === "Escape") matches = [];
    else return;
    e.preventDefault();
    renderResults();
  });
  ui.search.addEventListener("blur", () => setTimeout(() => { matches = []; renderResults(); }, 100));

  // Click a country on the globe to add or remove it
  function inRing(ring, x, y) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function countryAt(data, lon, lat) {
    for (const f of data.countries.features) {
      const [x0, y0, x1, y1] = f.bbox;
      if (lon < x0 || lon > x1 || lat < y0 || lat > y1) continue;
      if (f.geometry.coordinates.some((poly) => inRing(poly[0], lon, lat))) return f.properties.id;
    }
    return null;
  }
  new Cesium.ScreenSpaceEventHandler(scene.canvas).setInputAction((click) => {
    if (!shown || mode === "ocean" || !scene.pickPositionSupported) return;
    const picked = scene.pick(click.position);
    const id = picked && typeof picked.id === "string" ? picked.id : "";
    if (!id.startsWith("crust|")) return;
    const pos = scene.pickPosition(click.position);
    if (!pos) return;
    // Undo the plate's motion since the keyframe to find the spot on the keyframe map
    const pi = Number(id.split("|")[1]);
    const inv = Cesium.Matrix4.inverseTransformation(plateMatrix(pi, time, shown.step.time, new Cesium.Matrix4()), new Cesium.Matrix4());
    const back = Cesium.Matrix4.multiplyByPoint(inv, pos, new Cesium.Cartesian3());
    const c = Cesium.Cartographic.fromCartesian(back);
    if (!c) return;
    loadData(shown.step).then((data) => {
      const cid = countryAt(data, Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude));
      if (cid) (selected.has(cid) ? removeCountry : addCountry)(cid);
    });
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // ---------- About ----------
  $("about-btn").addEventListener("click", () => $("about").showModal());

  // ---------- Start ----------
  const preset = new URLSearchParams(location.search).get("countries");
  (preset ? preset.split(",") : []).forEach((c) => countryName[c] && selected.set(c, PALETTE[selected.size % PALETTE.length]));
  renderSelected();
  updateBackdrop();
  drawTracks();
  await setTime(0);
  window.__setTime = setTime;
  window.__ready = true;
})();
