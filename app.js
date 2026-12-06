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
  const BOUNDARY_COLORS = { ridge: "#ff5a4e", subduction: "#4ea3ff", transform: "#7be08a", other: "rgba(220,220,220,0.55)" };
  const MANTLE_RGB = [92, 28, 12];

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
  const TEX_W = Math.min(4096, maxTex);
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
        // Bounding boxes for fast click lookup
        for (const f of countries.features) {
          let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
          for (const poly of f.geometry.coordinates) for (const [x, y] of poly[0]) {
            if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
          }
          f.bbox = [x0, y0, x1, y1];
        }
        return { elev, countries, boundaries, base: {} };
      }));
    }
    return dataCache.get(step.label);
  }

  // ---------- Terrain helpers ----------
  const isCrust = (e) => e >= -1500; // continents plus their shelves
  function shownHeight(e) {
    if (mode === "crust" && !isCrust(e)) return MANTLE_DEPTH;
    if (mode === "ocean" && e >= 0) return MANTLE_DEPTH;
    return e;
  }
  function elevAt(data, lon, lat) {
    const x = Math.round((lon - T.west) / T.resolutionDegrees);
    const y = Math.round((T.north - lat) / T.resolutionDegrees);
    return data.elev[Math.min(T.height - 1, Math.max(0, y)) * T.width + Math.min(T.width - 1, Math.max(0, x))];
  }

  // Hypsometric colours
  const OCEAN_STOPS = [[-7000, [8, 24, 58]], [-4500, [18, 52, 104]], [-2500, [34, 92, 158]], [-200, [72, 150, 204]], [0, [140, 206, 226]]];
  const LAND_STOPS = [[0, [86, 128, 70]], [400, [126, 150, 84]], [1200, [176, 160, 108]], [2500, [150, 114, 80]], [4000, [128, 104, 92]], [5500, [236, 234, 230]]];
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

  // Colour + hill-shade image at grid resolution, scaled up to the texture size.
  function baseTexture(data) {
    if (data.base[mode]) return data.base[mode];
    const { width: w, height: h } = T;
    const img = new ImageData(w, h);
    const e = data.elev;
    for (let y = 0; y < h; y++) {
      const lat = T.north - y * T.resolutionDegrees;
      const kx = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const v = e[i];
        const removed = (mode === "crust" && !isCrust(v)) || (mode === "ocean" && v >= 0);
        let c;
        if (removed) c = MANTLE_RGB;
        else c = v < 0 ? ramp(OCEAN_STOPS, v) : ramp(LAND_STOPS, v);
        // Hill shading from the north-west
        const xl = e[y * w + Math.max(0, x - 1)], xr = e[y * w + Math.min(w - 1, x + 1)];
        const yu = e[Math.max(0, y - 1) * w + x], yd = e[Math.min(h - 1, y + 1) * w + x];
        const dzdx = (xr - xl) / (2 * kx), dzdy = (yd - yu) / 2;
        const shade = removed ? 1 : Math.max(0.55, Math.min(1.35, 1 + (-dzdx - dzdy) * (v < 0 ? 0.00025 : 0.0007)));
        img.data[i * 4] = Math.min(255, c[0] * shade);
        img.data[i * 4 + 1] = Math.min(255, c[1] * shade);
        img.data[i * 4 + 2] = Math.min(255, c[2] * shade);
        img.data[i * 4 + 3] = 255;
      }
    }
    const small = document.createElement("canvas");
    small.width = w; small.height = h;
    small.getContext("2d").putImageData(img, 0, 0);
    const big = document.createElement("canvas");
    big.width = TEX_W; big.height = TEX_H;
    const ctx = big.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(small, 0, 0, TEX_W, TEX_H);
    data.base[mode] = big;
    return big;
  }

  const px = (lon) => ((lon + 180) / 360) * TEX_W;
  const py = (lat) => ((90 - lat) / 180) * TEX_H;
  function tracePolygon(ctx, ring) {
    ctx.moveTo(px(ring[0][0]), py(ring[0][1]));
    for (let i = 1; i < ring.length; i++) ctx.lineTo(px(ring[i][0]), py(ring[i][1]));
    ctx.closePath();
  }

  // Base image + borders + highlighted countries + plate boundaries
  function composeTexture(data) {
    const canvas = document.createElement("canvas");
    canvas.width = TEX_W; canvas.height = TEX_H;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(baseTexture(data), 0, 0);
    const scale = TEX_W / 4096;
    const showCountries = mode !== "ocean";

    if (showCountries && ui.borders.checked) {
      ctx.beginPath();
      for (const f of data.countries.features) for (const poly of f.geometry.coordinates) tracePolygon(ctx, poly[0]);
      ctx.strokeStyle = "rgba(30, 24, 16, 0.45)";
      ctx.lineWidth = 1.1 * scale;
      ctx.stroke();
    }
    if (showCountries) {
      for (const f of data.countries.features) {
        const css = selected.get(f.properties.id);
        if (!css) continue;
        ctx.beginPath();
        for (const poly of f.geometry.coordinates) tracePolygon(ctx, poly[0]);
        // Fill only: countries are split into pieces along plate edges, and
        // stroking every piece would draw those internal edges too.
        ctx.globalAlpha = 0.6;
        ctx.fillStyle = css;
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    if (data.boundaries && mode !== "crust" && ui.boundaries.checked) {
      ctx.lineCap = "round";
      for (const f of data.boundaries.features) {
        const g = f.geometry;
        const lines = g.type === "LineString" ? [g.coordinates] : g.coordinates;
        ctx.beginPath();
        for (const line of lines) {
          ctx.moveTo(px(line[0][0]), py(line[0][1]));
          for (let i = 1; i < line.length; i++) ctx.lineTo(px(line[i][0]), py(line[i][1]));
        }
        ctx.strokeStyle = BOUNDARY_COLORS[f.properties.type] || BOUNDARY_COLORS.other;
        ctx.lineWidth = (f.properties.type === "other" ? 2 : 3.5) * scale;
        ctx.stroke();
      }
    }
    return canvas;
  }

  // The 3D crust: one vertex per grid node, raised by elevation × exaggeration.
  function buildMesh(data) {
    const { width: w, height: h } = T;
    const n = w * h;
    const positions = new Float64Array(n * 3);
    const st = new Float32Array(n * 2);
    const ellipsoid = Cesium.Ellipsoid.WGS84;
    const carto = new Cesium.Cartographic();
    const out = new Cesium.Cartesian3();
    for (let y = 0; y < h; y++) {
      const lat = T.north - y * T.resolutionDegrees;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const lon = T.west + x * T.resolutionDegrees;
        carto.longitude = Cesium.Math.toRadians(lon);
        carto.latitude = Cesium.Math.toRadians(lat);
        carto.height = shownHeight(data.elev[i]) * exaggeration;
        ellipsoid.cartographicToCartesian(carto, out);
        positions[i * 3] = out.x; positions[i * 3 + 1] = out.y; positions[i * 3 + 2] = out.z;
        st[i * 2] = x / (w - 1);
        st[i * 2 + 1] = 1 - y / (h - 1);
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

  function render() {
    if (!current) return;
    const data = current.data;
    const prim = new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({ geometry: buildMesh(data), id: "crust" }),
      appearance: new Cesium.MaterialAppearance({
        material: Cesium.Material.fromType("Image", { image: composeTexture(data) }),
        flat: true,
        faceForward: false,
        closed: true,
        materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
      }),
      asynchronous: false,
      compressVertices: false,
    });
    scene.primitives.add(prim);
    if (crust) scene.primitives.remove(crust);
    crust = prim;
    drawTracks();
  }

  // Cheaper refresh when only the painted overlays change
  function repaint() {
    render();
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
    const loadingTimer = setTimeout(() => (ui.loading.style.display = "block"), 250);
    const data = await loadData(step);
    clearTimeout(loadingTimer);
    ui.loading.style.display = "none";
    if (wanted !== step.label) return; // user moved on
    current = { step, data };
    render();
    [index - 1, index + 1].forEach((j) => steps[j] && loadData(steps[j]));
  }
  ui.slider.addEventListener("input", () => showStep(Number(ui.slider.value)));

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
      color.addEventListener("input", () => { selected.set(cid, color.value); repaint(); });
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
    renderSelected(); repaint();
  }
  function removeCountry(cid) {
    selected.delete(cid);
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
