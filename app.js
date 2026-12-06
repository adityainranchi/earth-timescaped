/* Earth Timescaped: static CesiumJS viewer for pre-built plate reconstruction slices.
 *
 * The crust is a 3D mesh built from each time step's elevation grid (PALEOMAP PaleoDEMs
 * re-aligned to the Müller et al. 2022 plates). Colours, hill shading, country borders,
 * highlighted countries and plate boundaries are painted into one texture on that mesh.
 */
(async function () {
  "use strict";

  const MANTLE_DEPTH = -7000; // metres; where removed crust or ocean is cut down to
  const PALETTE = ["#f2b84b", "#e8505b", "#3fb6a8", "#8f6fff", "#ff8c42", "#4ea3ff", "#d65db1", "#9bd14b"];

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
  // Only redraw when something changes (camera, step, selection), not 60 times a second.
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
  const small = Math.min(window.innerWidth, window.innerHeight) < 700;
  const TEX_W = Math.min(small ? 2048 : 4096, maxTex);
  const TEX_H = TEX_W / 2;

  // ---------- UI ----------
  const $ = (id) => document.getElementById(id);
  const ui = {
    slider: $("time-slider"), label: $("time-label"), ticks: $("ticks"), play: $("play"), loading: $("loading"),
    search: $("country-search"), results: $("country-results"), selectedList: $("selected-countries"),
    hint: $("selected-hint"), borders: $("toggle-borders"), boundaries: $("toggle-boundaries"),
    legend: $("boundary-legend"), tracks: $("toggle-tracks"), relief: $("relief"), reliefValue: $("relief-value"),
  };

  const [manifest, countryIndex, tracks] = await Promise.all([
    fetch("data/manifest.json").then((r) => r.json()),
    fetch("data/countries_index.json").then((r) => r.json()),
    fetch("data/tracks.json").then((r) => r.json()),
  ]);
  const T = manifest.terrain; // grid description
  const steps = manifest.steps.slice().sort((a, b) => b.time - a.time); // 100 Ma … 0 … future
  const countryName = Object.fromEntries(countryIndex.map((c) => [c.id, c.name]));
  const selected = new Map(); // id -> CSS colour
  let mode = "both";
  let exaggeration = Number(ui.relief.value);
  let current = null; // { step, data }
  let crust = null; // the mesh primitive on screen
  const dataCache = new Map();
  const loaded = new Map(); // step label -> data, for freeing big canvases

  // ---------- Timeline ----------
  ui.slider.max = String(steps.length - 1);
  const todayIndex = steps.findIndex((s) => s.time === 0);
  ui.slider.value = String(todayIndex);
  steps.forEach((s, i) => {
    if (s.time % 20 !== 0 && s.time !== -50 && s.time !== -10) return;
    const t = document.createElement("span");
    t.style.left = `${(i / (steps.length - 1)) * 100}%`;
    t.textContent = s.time === 0 ? "Now" : s.time > 0 ? `${s.time} Ma` : `+${-s.time}`;
    if (s.time < 0) t.classList.add("future");
    ui.ticks.appendChild(t);
  });
  const describe = (s) =>
    s.time === 0 ? "Today" : s.time > 0 ? `${s.time} million years ago` : `${-s.time} million years from now<span class="proj">projection</span>`;

  // ---------- Data loading ----------
  function loadData(step) {
    if (!dataCache.has(step.label)) {
      const json = (k) => (step.files[k] ? fetch(`data/${step.files[k]}`).then((r) => r.json()) : null);
      dataCache.set(step.label, Promise.all([
        fetch(`data/${step.files.elevation}`).then((r) => r.arrayBuffer()).then((b) => new Int16Array(b)),
        json("countries"),
        json("boundaries"),
      ]).then(([elev, countries, boundaries]) => {
        const data = { elev, countries, boundaries, static: {} };
        loaded.set(step.label, data);
        // Bounding boxes for fast click lookup
        for (const f of countries.features) {
          let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
          for (const poly of f.geometry.coordinates) for (const [x, y] of poly[0]) {
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          }
          f.bbox = [x0, y0, x1, y1];
        }
        return data;
      }));
    }
    return dataCache.get(step.label);
  }

  // ---------- Terrain helpers ----------
  function shownHeight(e) {
    return EarthPaint.isRemoved(mode, e) ? MANTLE_DEPTH : e;
  }

  // ---------- Surface texture ----------
  // The heavy painting (colours, hill shade, borders, plate boundaries) runs in a
  // worker when the browser supports OffscreenCanvas, so the page never freezes.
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

  async function staticLayer(step, data) {
    const key = staticKey();
    data.static = data.static || {};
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

  // The 3D crust: a 1-degree mesh (the resolution of the source elevation data),
  // each vertex raised by elevation × exaggeration.
  const MESH_STRIDE = Math.max(1, Math.round(1 / T.resolutionDegrees));
  function buildMesh(data) {
    const xs = [], ys = [];
    for (let x = 0; x < T.width; x += MESH_STRIDE) xs.push(x);
    if (xs[xs.length - 1] !== T.width - 1) xs.push(T.width - 1);
    for (let y = 0; y < T.height; y += MESH_STRIDE) ys.push(y);
    if (ys[ys.length - 1] !== T.height - 1) ys.push(T.height - 1);
    const w = xs.length, h = ys.length, n = w * h;
    const positions = new Float64Array(n * 3);
    const st = new Float32Array(n * 2);
    const ellipsoid = Cesium.Ellipsoid.WGS84;
    const carto = new Cesium.Cartographic();
    const out = new Cesium.Cartesian3();
    for (let j = 0; j < h; j++) {
      const gy = ys[j];
      carto.latitude = Cesium.Math.toRadians(T.north - gy * T.resolutionDegrees);
      for (let i = 0; i < w; i++) {
        const gx = xs[i], k = j * w + i;
        carto.longitude = Cesium.Math.toRadians(T.west + gx * T.resolutionDegrees);
        carto.height = shownHeight(data.elev[gy * T.width + gx]) * exaggeration;
        ellipsoid.cartographicToCartesian(carto, out);
        positions[k * 3] = out.x; positions[k * 3 + 1] = out.y; positions[k * 3 + 2] = out.z;
        st[k * 2] = gx / (T.width - 1);
        st[k * 2 + 1] = 1 - gy / (T.height - 1);
      }
    }
    const indices = new Uint32Array((w - 1) * (h - 1) * 6);
    let k = 0;
    for (let y = 0; y < h - 1; y++) {
      for (let x = 0; x < w - 1; x++) {
        const a = y * w + x, b = a + 1, c = a + w, d = c + 1;
        indices[k++] = a; indices[k++] = c; indices[k++] = b;
        indices[k++] = b; indices[k++] = c; indices[k++] = d;
      }
    }
    return new Cesium.Geometry({
      attributes: {
        position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
        st: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: st }),
      },
      indices,
      primitiveType: Cesium.PrimitiveType.TRIANGLES,
      boundingSphere: new Cesium.BoundingSphere(Cesium.Cartesian3.ZERO, 6378137 + 9000 * exaggeration),
    });
  }

  // One ready-to-show 3D primitive per time step, kept for the current step and its
  // neighbours so moving the slider by a step or two is instant.
  const prims = new Map(); // step label -> { prim, key } or { pending, key }
  let selectionVersion = 0;
  const settingsKey = () => `${staticKey()}|${exaggeration}|${selectionVersion}`;

  function ensurePrimitive(step, data) {
    const key = settingsKey();
    const have = prims.get(step.label);
    if (have && have.key === key) return have.pending || Promise.resolve(have.prim);
    const pending = composeTexture(step, data).then((texture) => {
      const entry = prims.get(step.label);
      if (!entry || entry.key !== key) return null; // settings changed meanwhile
      const prim = new Cesium.Primitive({
        geometryInstances: new Cesium.GeometryInstance({ geometry: buildMesh(data), id: "crust" }),
        appearance: new Cesium.MaterialAppearance({
          material: Cesium.Material.fromType("Image", { image: texture }),
          flat: true,
          faceForward: false,
          closed: true,
          materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
        }),
        asynchronous: false,
        compressVertices: false,
        show: false,
      });
      scene.primitives.add(prim);
      if (have && have.prim) scene.primitives.remove(have.prim);
      prims.set(step.label, { prim, key });
      return prim;
    });
    prims.set(step.label, { pending, key, prim: have && have.prim });
    return pending;
  }

  function evictFar(index) {
    for (const [label, data] of loaded) {
      const i = steps.findIndex((s) => s.label === label);
      if (Math.abs(i - index) > 2) data.static = {};
    }
    for (const [label, entry] of prims) {
      const i = steps.findIndex((s) => s.label === label);
      if (Math.abs(i - index) > 2) {
        if (entry.prim) scene.primitives.remove(entry.prim);
        prims.delete(label);
      }
    }
  }

  let renderToken = 0;
  async function render() {
    if (!current) return;
    const token = ++renderToken;
    const { step, data } = current;
    const prim = await ensurePrimitive(step, data);
    if (token !== renderToken || !prim || prim.isDestroyed()) return;
    for (const entry of prims.values()) if (entry.prim && !entry.prim.isDestroyed()) entry.prim.show = entry.prim === prim;
    crust = prim;
    drawTracks();
    scene.requestRender();
    scheduleWarmup();
    window.__rendered = performance.now();
  }

  function repaint() {
    render();
  }

  // Prepare neighbouring steps (data, texture and mesh) in the background.
  let warmToken = 0;
  function scheduleWarmup() {
    const token = ++warmToken;
    const index = steps.indexOf(current.step);
    const order = [index + 1, index - 1, index + 2, index - 2].filter((j) => j >= 0 && j < steps.length);
    const next = () => {
      if (token !== warmToken || !order.length) return;
      const j = order.shift();
      loadData(steps[j])
        .then((data) => (token === warmToken ? ensurePrimitive(steps[j], data) : null))
        .then(() => setTimeout(next, 50));
    };
    setTimeout(next, 100);
  }

  // ---------- Tracks (country paths through time) ----------
  const trackLines = scene.primitives.add(new Cesium.PolylineCollection());
  const trackPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  // Labels are HTML elements placed over the globe (Cesium's LabelCollection
  // breaks the depth-range maths when the built-in globe is hidden).
  const labelLayer = document.createElement("div");
  labelLayer.id = "track-labels";
  document.body.appendChild(labelLayer);
  let labelItems = [];
  const trackLabels = {
    removeAll() { labelLayer.innerHTML = ""; labelItems = []; },
    add({ position, text, strong }) {
      const el = document.createElement("div");
      el.className = strong ? "track-label strong" : "track-label";
      el.textContent = text;
      labelLayer.appendChild(el);
      labelItems.push({ position, el });
    },
  };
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

  function drawTracks() {
    scene.requestRender();
    trackLines.removeAll(); trackPoints.removeAll(); trackLabels.removeAll();
    if (!ui.tracks.checked || !current) return;
    const lift = 9000 * exaggeration * 0.35 + 30000;
    for (const [cid, css] of selected) {
      const tr = tracks[cid];
      if (!tr) continue;
      const color = Cesium.Color.fromCssColorString(css);
      const pts = tr.slice().sort((a, b) => b[0] - a[0]);
      const pos = pts.map(([, lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, lift));
      trackLines.add({
        positions: pos,
        width: 3,
        material: Cesium.Material.fromType("PolylineOutline", { color, outlineColor: Cesium.Color.BLACK, outlineWidth: 1 }),
      });
      pts.forEach(([t], i) => {
        const isNow = t === current.step.time;
        trackPoints.add({
          position: pos[i],
          pixelSize: isNow ? 13 : 6,
          color: isNow ? Cesium.Color.WHITE : color,
          outlineColor: isNow ? color : Cesium.Color.BLACK,
          outlineWidth: isNow ? 4 : 1,
        });
        if (isNow || t === 100 || t === -50) {
          trackLabels.add({
            position: pos[i],
            text: isNow ? countryName[cid] || cid : t > 0 ? `${t} Ma` : `+${-t} Myr`,
            strong: isNow,
          });
        }
      });
    }
  }

  // ---------- Switching steps ----------
  let wanted = null;
  async function showStep(index) {
    const step = steps[index];
    wanted = step.label;
    ui.label.innerHTML = describe(step);
    const loadingTimer = setTimeout(() => (ui.loading.style.display = "block"), 300);
    const data = await loadData(step);
    if (wanted === step.label) {
      current = { step, data };
      await render();
      evictFar(index);
    }
    if (wanted === step.label) {
      clearTimeout(loadingTimer);
      ui.loading.style.display = "none";
    } else clearTimeout(loadingTimer);
  }
  // Update the label at once, but draw at most once per animation frame while dragging.
  let pendingIndex = null;
  ui.slider.addEventListener("input", () => {
    const index = Number(ui.slider.value);
    ui.label.innerHTML = describe(steps[index]);
    if (pendingIndex === null) {
      requestAnimationFrame(() => {
        const i = pendingIndex;
        pendingIndex = null;
        showStep(i);
      });
    }
    pendingIndex = index;
  });

  let timer = null;
  ui.play.addEventListener("click", () => {
    if (timer) {
      clearInterval(timer); timer = null;
      ui.play.textContent = "▶"; ui.play.setAttribute("aria-label", "Play");
      return;
    }
    if (Number(ui.slider.value) >= steps.length - 1) ui.slider.value = "0";
    ui.play.textContent = "❚❚"; ui.play.setAttribute("aria-label", "Pause");
    const tick = () => {
      const next = Number(ui.slider.value) + 1;
      if (next >= steps.length) return ui.play.click();
      ui.slider.value = String(next);
      showStep(next);
    };
    tick();
    timer = setInterval(tick, 1500);
  });

  // ---------- Layer controls ----------
  document.querySelectorAll(".segmented button").forEach((btn) =>
    btn.addEventListener("click", () => {
      mode = btn.dataset.mode;
      document.querySelectorAll(".segmented button").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-pressed", String(b === btn));
      });
      render();
    })
  );
  ui.borders.addEventListener("change", repaint);
  ui.boundaries.addEventListener("change", () => {
    ui.legend.style.display = ui.boundaries.checked ? "" : "none";
    repaint();
  });
  ui.tracks.addEventListener("change", drawTracks);
  let reliefTimer = null;
  ui.relief.addEventListener("input", () => {
    exaggeration = Number(ui.relief.value);
    ui.reliefValue.textContent = `${exaggeration}×`;
    clearTimeout(reliefTimer);
    reliefTimer = setTimeout(render, 120);
  });
  ui.reliefValue.textContent = `${exaggeration}×`;

  // ---------- Country selection ----------
  function renderSelected() {
    ui.selectedList.innerHTML = "";
    for (const [cid, css] of selected) {
      const li = document.createElement("li");
      const color = document.createElement("input");
      color.type = "color"; color.value = css; color.title = "Change colour";
      color.addEventListener("input", () => { selected.set(cid, color.value); selectionVersion++; repaint(); });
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
    selectionVersion++;
    renderSelected(); repaint();
  }
  function removeCountry(cid) {
    selected.delete(cid);
    selectionVersion++;
    renderSelected(); repaint();
  }
  function flyTo(cid) {
    const tr = tracks[cid];
    if (!tr || !current) return;
    const p = tr.find(([t]) => t === current.step.time);
    if (p) viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(p[1], p[2], 9000000), duration: 1.5 });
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
  function countryAt(lon, lat) {
    for (const f of current.data.countries.features) {
      const [x0, y0, x1, y1] = f.bbox;
      if (lon < x0 || lon > x1 || lat < y0 || lat > y1) continue;
      if (f.geometry.coordinates.some((poly) => inRing(poly[0], lon, lat))) return f.properties.id;
    }
    return null;
  }
  new Cesium.ScreenSpaceEventHandler(scene.canvas).setInputAction((click) => {
    if (!current || mode === "ocean" || !scene.pickPositionSupported) return;
    const picked = scene.pick(click.position);
    if (!picked || picked.id !== "crust") return;
    const pos = scene.pickPosition(click.position);
    if (!pos) return;
    const c = Cesium.Cartographic.fromCartesian(pos);
    const cid = countryAt(Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude));
    if (cid) (selected.has(cid) ? removeCountry : addCountry)(cid);
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // ---------- About ----------
  $("about-btn").addEventListener("click", () => $("about").showModal());

  // ---------- Start ----------
  const preset = new URLSearchParams(location.search).get("countries");
  (preset ? preset.split(",") : []).forEach((c) => countryName[c] && selected.set(c, PALETTE[selected.size % PALETTE.length]));
  renderSelected();
  await showStep(todayIndex);
  window.__ready = true;
})();
