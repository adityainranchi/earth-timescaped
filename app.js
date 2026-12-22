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
  const PLAY_SPEED = 11; // slider units per second (the whole timeline is 1000 units)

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
    skyBox: false, // our own star field replaces it (and its six images needn't download)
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
    if (document.body.classList.contains("ground-mode")) return;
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
  const startedWithLink = location.search.length > 1; // a shared link (the URL is rewritten later)
  const ui = {
    slider: $("time-slider"), label: $("time-label"), ticks: $("ticks"), play: $("play"), loading: $("loading"),
    search: $("country-search"), results: $("country-results"), selectedList: $("selected-countries"),
    hint: $("selected-hint"), borders: $("toggle-borders"), boundaries: $("toggle-boundaries"),
    legend: $("boundary-legend"), tracks: $("toggle-tracks"), relief: $("relief"), reliefValue: $("relief-value"),
  };

  const [manifest, countryIndex] = await Promise.all([
    fetch("data/manifest.json").then((r) => r.json()),
    fetch("data/countries_index.json").then((r) => r.json()),
  ]);
  // Country paths through time are only needed once a country is picked.
  let tracks = {}, tracksLoad = null;
  function ensureTracks() {
    if (tracksLoad || !selected.size) return;
    tracksLoad = fetch("data/tracks.json").then((r) => r.json()).then((j) => {
      tracks = j;
      drawTracks(); updateTrackMarkers(); updateStats();
      scene.requestRender();
    }, (e) => { console.error(e); tracksLoad = null; });
  }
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
  // Two timescales. "deep": 1 billion years ago to +50 Myr, stretched so recent times get more
  // room. "near": 49,800 years ago to 49,800 years ahead in 600-year steps.
  let scale = "deep";
  const SPAN = 1000;
  const NEAR_STEP = 600 / 1e6, NEAR_N = 83; // Ma per step, steps each side
  const NEAR_MAX = NEAR_STEP * NEAR_N;
  const KNOTS = [[T_OLD, 0], [540, 130], [250, 290], [100, 490], [0, 830], [-50, 880], [T_NEW, SPAN]].filter(([t]) => t <= T_OLD && t >= T_NEW);
  const tMax = () => (scale === "near" ? NEAR_MAX : T_OLD);
  const tMin = () => (scale === "near" ? -NEAR_MAX : T_NEW);
  const sliderMax = () => (scale === "near" ? 2 * NEAR_N : SPAN);
  function toPos(t) {
    if (scale === "near") return Math.min(2 * NEAR_N, Math.max(0, NEAR_N - t / NEAR_STEP));
    for (let i = 0; i < KNOTS.length - 1; i++) {
      const [ta, pa] = KNOTS[i], [tb, pb] = KNOTS[i + 1];
      if (t >= tb) return pa + ((ta - t) / (ta - tb)) * (pb - pa);
    }
    return SPAN;
  }
  function toTime(p) {
    if (scale === "near") return (NEAR_N - p) * NEAR_STEP;
    for (let i = 0; i < KNOTS.length - 1; i++) {
      const [ta, pa] = KNOTS[i], [tb, pb] = KNOTS[i + 1];
      if (p <= pb) return ta - ((p - pa) / (pb - pa)) * (ta - tb);
    }
    return T_NEW;
  }
  const pct = (t) => `${(toPos(t) / sliderMax()) * 100}%`;
  function drawTicks() {
    ui.slider.min = "0";
    ui.slider.max = String(sliderMax());
    ui.slider.step = scale === "near" ? "1" : "0.25";
    ui.slider.value = String(toPos(time));
    ui.ticks.innerHTML = "";
    const list = scale === "near"
      ? [[0.04, "40,000 ya"], [0.02, "20,000 ya"], [0, "Now"], [-0.02, "+20,000"], [-0.04, "+40,000"]]
      : window.innerWidth <= 720
        ? [[1000, "1 bn"], [540, "540 Ma"], [250, "250 Ma"], [100, "100 Ma"], [0, "Now"], [-250, "+250"]]
        : [[1000, "1 bn yrs"], [540, "540 Ma"], [250, "250 Ma"], [100, "100 Ma"], [0, "Now"], [-100, "+100"], [-250, "+250"]];
    for (const [t, text] of list) {
      if (t > tMax() || t < tMin()) continue;
      const el = document.createElement("span");
      el.style.left = pct(t);
      el.textContent = text;
      if (t < 0) el.classList.add("future");
      ui.ticks.appendChild(el);
    }
  }
  drawTicks();
  const yearsFmt = (n) => Math.round(n).toLocaleString("en-IN");
  // Calendar label for a time given in years before today (2026)
  function calendar(yearsAgo) {
    const ce = 2026 - yearsAgo;
    const r = (n) => (Math.abs(yearsAgo) >= 1000 ? Math.round(n / 100) * 100 : n);
    return ce >= 1 ? `${yearsFmt(r(ce))} CE` : `${yearsFmt(r(1 - ce))} BCE`;
  }
  function describe(t) {
    if (scale === "near" || Math.abs(t) < 0.1) {
      const y = Math.round((t * 1e6) / 100) * 100;
      if (Math.abs(y) < 50) return "Today";
      if (y > 0) return `${yearsFmt(y)} years ago <span class="cal">${calendar(y)}</span>`;
      return `${yearsFmt(-y)} years from now <span class="cal">${calendar(y)}</span>`;
    }
    const r = Math.round(t * 2) / 2;
    if (Math.abs(r) < 0.25) return "Today";
    if (r >= 1000) return "1 billion years ago";
    if (r > 0) return `${r >= 100 ? Math.round(r) : r} million years ago`;
    if (r < -50) return `${Math.round(-r)} million years from now<span class="proj spec">speculation</span>`;
    return `${-r} million years from now<span class="proj">projection</span>`;
  }

  // ---------- Key events on the timeline ----------
  const EVENTS = [
    [1000, "Rodinia: almost all land is joined in one supercontinent"],
    [900, "Rodinia is complete; life is still mostly single-celled and in the sea"],
    [800, "Rodinia starts to tear apart"],
    [717, "Snowball Earth: ice reaches close to the equator (Sturtian glaciation)"],
    [650, "A second Snowball Earth (Marinoan glaciation)"],
    [570, "Ediacaran life: the first large, soft-bodied animals"],
    [539, "Cambrian explosion: most animal groups appear; Gondwana is assembling"],
    [445, "End-Ordovician extinction during a short ice age"],
    [420, "Plants and animals spread onto land; Iapetus Ocean closes"],
    [372, "Late Devonian extinction hits reefs and fish"],
    [335, "Pangaea comes together as Gondwana collides with Laurussia"],
    [300, "Coal forests cover the tropics; the Central Pangaean Mountains rise"],
    [252, "End-Permian mass extinction, the largest in Earth's history, as Pangaea is assembled"],
    [230, "The first dinosaurs appear on Pangaea"],
    [201, "Central Atlantic starts to open as Pangaea begins to split; end-Triassic extinction"],
    [180, "Gondwana starts to break apart: Africa pulls away from Antarctica"],
    [150, "Archaeopteryx, one of the earliest birds, lives in what is now Germany"],
    [130, "South Atlantic begins to open between Africa and South America"],
    [88, "India and Madagascar separate; India races north"],
    [83, "The Tasman Sea opens as Zealandia splits from Australia"],
    [66, "Asteroid impact at Chicxulub (Mexico) ends the age of dinosaurs"],
    [55, "North Atlantic opens between Greenland and Europe"],
    [50, "India starts colliding with Asia, raising the Himalaya and Tibet"],
    [34, "Ice sheets start to cover Antarctica"],
    [25, "The Red Sea and Gulf of Aden start to open"],
    [5.3, "The Atlantic floods the dried-out Mediterranean through Gibraltar"],
    [2.8, "The Isthmus of Panama closes, joining North and South America"],
    [-30, "Projection: Australia keeps drifting north towards Southeast Asia"],
    [-50, "Projection: Africa keeps pushing into Europe, squeezing the Mediterranean"],
    [-60, "Speculation from here on: plates simply keep today's motion, with no collisions or new subduction"],
    [-100, "Speculation: the Atlantic keeps widening; in reality it may start to close as new trenches form"],
    [-150, "Speculation: real continents would collide and stop; here they slide over one another"],
    [-200, "Scientists expect a new supercontinent around now (Pangaea Proxima, Amasia or Novopangaea)"],
    [-250, "Speculation: by now a new supercontinent has likely formed; this simple projection can't show it"],
  ];
  const eventLabel = $("event-label");
  // Events in years before today, for the ±50,000-year scale
  const NEAR_EVENTS = [
    [49000, "Modern humans have reached Australia, walking much of the way over land bridges"],
    [45000, "Modern humans spread across Europe and Asia; Neanderthals still live in Europe"],
    [41000, "Laschamp excursion: Earth's magnetic field weakens to a few percent and briefly flips"],
    [39000, "Neanderthals disappear; the earliest known cave art is painted"],
    [26000, "Last Glacial Maximum begins: ice sheets cover Canada and northern Europe, sea level about 120 m lower"],
    [20000, "Coldest part of the Ice Age; you could walk from Siberia to Alaska, Britain to Europe and Sri Lanka to India"],
    [16000, "People reach the Americas"],
    [14500, "The ice melts fast: sea level rises by about 20 m in a few centuries (Meltwater Pulse 1A)"],
    [12900, "Younger Dryas: a sudden return to near-glacial cold for about 1,200 years"],
    [11700, "The Holocene begins; the Ice Age ends"],
    [11000, "The Bering land bridge floods; farming begins in the Fertile Crescent"],
    [8200, "Doggerland, the land between Britain and Europe, is drowned"],
    [5000, "Thuban in Draco is the pole star while the Egyptian pyramids are planned"],
    [4500, "Indus Valley cities such as Mohenjo-daro and Harappa flourish"],
    [-100, "Polaris comes closest to the celestial north pole (around 2100 CE)"],
    [-3000, "Earth's axis has moved on: Polaris is no longer the pole star (Errai in Cepheus takes over)"],
    [-12000, "Vega is the bright pole star (around 14,000 CE)"],
    [-26000, "Precession completes one cycle: Polaris is the pole star again"],
    [-50000, "The next ice age is not expected for about 50,000 years, later if CO2 stays high"],
  ];
  const eventMarks = $("event-marks");
  function drawEventMarks() {
    eventMarks.innerHTML = "";
    const list = scale === "near" ? NEAR_EVENTS.map(([y, text]) => [y / 1e6, text]) : EVENTS;
    for (const [t, text] of list) {
      if (t > tMax() || t < tMin()) continue;
      const dot = document.createElement("span");
      dot.style.left = pct(t);
      dot.title = `${scale === "near" ? describe(t).replace(/<[^>]+>/g, " ") : t > 0 ? t + " Ma" : "+" + -t + " Myr"}: ${text}`;
      eventMarks.appendChild(dot);
    }
  }
  drawEventMarks();
  function updateEvent(t) {
    let best = null;
    if (scale === "near") {
      for (const [y, text] of NEAR_EVENTS) {
        const e = [y / 1e6, text];
        if (Math.abs(e[0] - t) <= 0.0015 && (!best || Math.abs(e[0] - t) < Math.abs(best[0] - t))) best = e;
      }
      setEventText(best ? best[1] : "");
      return;
    }
    if (Math.abs(t) < 0.25) { setEventText(""); return; } // "Today" has no event of its own
    const win = t > 540 ? 25 : t > 250 ? 10 : 3;
    for (const e of EVENTS) if (Math.abs(e[0] - t) <= win && (!best || Math.abs(e[0] - t) < Math.abs(best[0] - t))) best = e;
    setEventText(best ? best[1] : "");
  }
  // The timeline keeps a one-line event caption. When the slider settles on a new event, the
  // whole text shows in a readable bubble above the timeline for a few seconds; tapping the
  // caption (or its ⓘ) shows it again.
  const eventBubble = $("event-bubble");
  let eventText = "", bubbleTimer = null, settleTimer = null, bubbleArmed = false; // armed once the page has started
  function showEventBubble() {
    if (!eventText || ground || document.body.classList.contains("tour-mode") || document.body.classList.contains("clean-view")) return;
    eventBubble.textContent = eventText;
    eventBubble.hidden = false;
    document.body.classList.add("bubble-on");
    eventBubble.classList.remove("fade");
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => { eventBubble.classList.add("fade"); bubbleTimer = setTimeout(() => { eventBubble.hidden = true; document.body.classList.remove("bubble-on"); }, 500); }, 5000);
  }
  function hideEventBubble() { clearTimeout(bubbleTimer); eventBubble.hidden = true; document.body.classList.remove("bubble-on"); }
  function setEventText(text) {
    if (text === eventText) return;
    eventText = text;
    eventLabel.textContent = text;
    eventLabel.classList.toggle("has-event", !!text);
    clearTimeout(settleTimer);
    if (!text) { hideEventBubble(); return; }
    if (!eventBubble.hidden) eventBubble.textContent = text;
    // only once the time stops moving (not while playing or dragging fast)
    settleTimer = setTimeout(() => { if (bubbleArmed && eventText === text && !playing && !journey) showEventBubble(); }, 700);
  }
  eventLabel.addEventListener("click", () => (eventBubble.hidden ? showEventBubble() : hideEventBubble()));
  eventBubble.addEventListener("click", hideEventBubble);

  const RADIUS_KM = 6371;
  function distanceKm(lon1, lat1, lon2, lat2) {
    const r = Math.PI / 180;
    const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
    return 2 * RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  const fmt = (n) => Math.round(n).toLocaleString("en-IN");
  function toast(text) {
    let el = document.getElementById("toast");
    if (!el) { el = document.createElement("div"); el.id = "toast"; document.body.appendChild(el); }
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (el.hidden = true), 2200);
  }

  // ---------- Plate rotations ----------
  // Each keyframe has its own table: rot.q = Float32 [plate][Myr from rot.t0 to rot.t1][x,y,z,w]
  function quatAt(rot, pi, t, out) {
    const f = Math.min(Math.max(t, rot.t0), rot.t1) - rot.t0;
    const i = Math.max(0, Math.min(Math.floor(f), rot.nt - 2)), u = rot.nt > 1 ? f - i : 0;
    const q = rot.q, a = (pi * rot.nt + i) * 4, b = rot.nt > 1 ? a + 4 : a;
    let x = q[a] * (1 - u) + q[b] * u;
    let y = q[a + 1] * (1 - u) + q[b + 1] * u;
    let z = q[a + 2] * (1 - u) + q[b + 2] * u;
    let w = q[a + 3] * (1 - u) + q[b + 3] * u;
    const n = Math.hypot(x, y, z, w) || 1;
    out.x = x / n; out.y = y / n; out.z = z / n; out.w = w / n;
    return out;
  }
  const qa = new Cesium.Quaternion(), qb = new Cesium.Quaternion(), qr = new Cesium.Quaternion();
  const m3 = new Cesium.Matrix3();
  // Rotation moving material on plate pi from its keyframe position (tk) to time t
  function plateMatrix(rot, pi, t, tk, result) {
    quatAt(rot, pi, t, qa);
    // tk === null: from today's position (the tables hold present-day -> time t)
    if (tk === null) Cesium.Quaternion.clone(Cesium.Quaternion.IDENTITY, qb);
    else quatAt(rot, pi, tk, qb);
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
      dataCache.set(step.label, Promise.all([bin("elevation", Int16Array), bin("plates", Uint16Array), json("countries"), json("boundaries"), bin("rotations", Float32Array)])
        .then(([elev, plates, countries, boundaries, q]) => {
          const rot = { q, t0: step.motion.t0, t1: step.motion.t1, nt: step.motion.t1 - step.motion.t0 + 1 };
          for (const f of countries.features) {
            let x0 = 180, y0 = 90, x1 = -180, y1 = -90;
            for (const poly of f.geometry.coordinates) for (const [x, y] of poly[0]) {
              if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
            f.bbox = [x0, y0, x1, y1];
          }
          return { elev, plates, countries, boundaries, rot, static: {} };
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
  // Sea level of the time (±50,000-year scale only), in 10 m bins so textures can be reused
  let seaLevels = null;
  fetch("data/sealevel.json").then((r) => r.json()).then((d) => { seaLevels = d.metres; if (scale === "near") refresh(); }).catch(() => {});
  function seaLevelAt(t) {
    if (scale !== "near" || !seaLevels || t <= 0) return 0;
    const k = (t * 1e6) / 1000, i = Math.min(seaLevels.length - 2, Math.floor(k)), f = k - i;
    return seaLevels[i] * (1 - f) + seaLevels[i + 1] * f;
  }
  const seaBin = () => Math.round(seaLevelAt(time) / 10) * 10;
  const staticKey = () => `${mode}|${ui.borders.checked}|${ui.boundaries.checked}|${seaBin()}`;
  function staticLayer(step, data) {
    const key = staticKey();
    if (!data.static[key]) {
      const opts = { T, mode, borders: ui.borders.checked, showBoundaries: ui.boundaries.checked, texW: TEX_W, seaLevel: seaBin(), up: TEX_W >= 4096 ? 4 : 2 };
      const keys = Object.keys(data.static);
      if (keys.length >= 3) delete data.static[keys[0]];
      Object.assign(data.static, {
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
      });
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
    // Triangles fully on one plate move rigidly with it. Triangles that straddle two
    // plates go into a "seam" mesh whose corners each follow their own plate, so it
    // stretches like new sea floor (or squeezes, where plates converge).
    const groups = new Map();
    const seamTris = [];
    const push = (a, b, c) => {
      const pa = data.plates[a];
      if (pa !== data.plates[b] || pa !== data.plates[c]) { seamTris.push(a, b, c); return; }
      let g = groups.get(pa);
      if (!g) groups.set(pa, (g = []));
      g.push(a, b, c);
    };
    for (let y = 0; y < MH - 1; y++) {
      for (let x = 0; x < MW - 1; x++) {
        const a = y * MW + x, b = a + 1, c = a + MW, d = c + 1;
        push(a, c, b);
        push(b, c, d);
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
    // Seam mesh: compact copy of its vertices with their plates
    const remap = new Map();
    const sIdx = new Uint32Array(seamTris.length);
    const sp = [], sst = [], spl = [];
    for (let i = 0; i < seamTris.length; i++) {
      const v = seamTris[i];
      let r = remap.get(v);
      if (r === undefined) {
        r = remap.size;
        remap.set(v, r);
        sp.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
        sst.push(st[v * 2], st[v * 2 + 1]);
        spl.push(data.plates[v]);
      }
      sIdx[i] = r;
    }
    const seam = { positions: new Float64Array(sp), st: new Float32Array(sst), plates: new Uint16Array(spl), indices: sIdx };
    return { pieces, seam };
  }

  // Bundles: everything needed to draw one keyframe, kept for the current keyframe and
  // its neighbours. Rebuilt when display settings change.
  const bundles = new Map(); // label -> { key, ready: Promise<bundle>, prims, appearance }
  const settingsKey = () => `${staticKey()}|${exaggeration}|${selectionVersion}`;
  const collection = scene.primitives.add(new Cesium.PrimitiveCollection());

  function destroyBundle(b) {
    if (!b.prims) return;
    for (const { prim } of b.prims) collection.remove(prim);
    if (b.seamPrim) { collection.remove(b.seamPrim); b.seamPrim = null; }
    if (b.appearance && b.appearance.material && !b.appearance.material.isDestroyed()) b.appearance.material.destroy();
    b.prims = null;
  }

  function ensureBundle(step, data) {
    const key = settingsKey();
    const have = bundles.get(step.label);
    if (have && have.key === key) return have.ready;
    const entry = { key, step, data, prims: null, appearance: null };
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
      const built = buildPieces(data);
      entry.seam = built.seam;
      entry.rot = data.rot;
      entry.seamPrim = null;
      entry.prims = built.pieces.map(({ pi, geometry }) => ({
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
        id: "newfloor",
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
      prim.modelMatrix = plateMatrix(b.rot, pi, time, tk, prim.modelMatrix || new Cesium.Matrix4());
    }
    scheduleSeam(b);
  }

  // Rebuild the stretchy seam mesh at most once per frame
  let seamQueued = null;
  function scheduleSeam(b) {
    if (seamQueued) { seamQueued = b; return; }
    seamQueued = b;
    requestAnimationFrame(() => {
      const bundle = seamQueued;
      seamQueued = null;
      if (bundle && bundle.prims) buildSeam(bundle);
    });
  }
  const seamMats = new Map();
  function buildSeam(b) {
    const { seam } = b;
    if (!seam || !seam.indices.length) return;
    seamMats.clear();
    const n = seam.plates.length;
    const out = new Float64Array(n * 3);
    const v = new Cesium.Cartesian3();
    for (let i = 0; i < n; i++) {
      const pi = seam.plates[i];
      let m = seamMats.get(pi);
      if (!m) seamMats.set(pi, (m = plateMatrix(b.rot, pi, time, b.step.time, new Cesium.Matrix4())));
      v.x = seam.positions[i * 3]; v.y = seam.positions[i * 3 + 1]; v.z = seam.positions[i * 3 + 2];
      Cesium.Matrix4.multiplyByPoint(m, v, v);
      out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z;
    }
    const prim = new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({
        id: "seam",
        geometry: new Cesium.Geometry({
          attributes: {
            position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: out }),
            st: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: seam.st }),
          },
          indices: seam.indices,
          primitiveType: Cesium.PrimitiveType.TRIANGLES,
          boundingSphere: new Cesium.BoundingSphere(Cesium.Cartesian3.ZERO, 6378137 + 9000 * exaggeration),
        }),
      }),
      appearance: b.appearance,
      asynchronous: false,
      compressVertices: false,
      releaseGeometryInstances: true,
      show: b === shown,
    });
    collection.add(prim);
    if (b.seamPrim) collection.remove(b.seamPrim);
    b.seamPrim = prim;
    scene.requestRender();
  }

  function showBundle(b) {
    if (shown && shown !== b && shown.prims) {
      for (const { prim } of shown.prims) prim.show = false;
      if (shown.seamPrim) shown.seamPrim.show = false;
    }
    shown = b;
    for (const { prim } of b.prims) prim.show = true;
    if (b.seamPrim) b.seamPrim.show = true;
    placeBundle(b);
    if (ground) placeObserver();
  }

  let wantedLabel = null;
  async function setTime(t) {
    time = Math.min(tMax(), Math.max(tMin(), t));
    if (Math.abs(toTime(Number(ui.slider.value)) - time) > (scale === "near" ? NEAR_STEP / 2 : 0.01)) ui.slider.value = String(toPos(time));
    ui.label.innerHTML = describe(time);
    updateEvent(time);
    updateMiniTime();
    saveStateSoon();
    // The click popup describes one moment; close it once the time moves on.
    if (scale === "near" && outlineToggle.checked) updateOutlines();
    else if (outlineToggle.checked) updateTodayBanner();
    const popup = document.getElementById("info");
    if (!popup.hidden && popup.dataset.t && Math.abs(Number(popup.dataset.t) - time) > 1e-6) popup.hidden = true;
    const index = nearestStepIndex(time);
    const step = steps[index];
    // Keep moving whatever is on screen right away; it stays correct, just from a farther keyframe.
    if (shown && shown.prims) placeBundle(shown);
    updateTrackMarkers();
    updateMagnetic(false);
    updateSkyForTime();
    if (home) updateHome();
    if (ground) placeObserver();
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

  // ---------- Today's countries, drawn where they are today ----------
  // Thin outlines fixed at today's latitude and longitude, so while the plates move
  // underneath you can see what lies at that spot now. They are drawn on top of the
  // terrain (no depth test); the material drops the far side of the Earth itself.
  const outlineToggle = $("toggle-outlines");
  let outlinePrim = null, outlineLoad = null;
  const OUTLINE_COLOR = "#4b0a80"; // dark purple: contrasts with the green, tan and blue map
  function outlineMaterial(alpha, css = OUTLINE_COLOR) {
    return new Cesium.Material({
      translucent: true,
      fabric: {
        uniforms: { color: Cesium.Color.fromCssColorString(css).withAlpha(alpha) },
        source: `czm_material czm_getMaterial(czm_materialInput materialInput) {
          czm_material m = czm_getDefaultMaterial(materialInput);
          // Work in thousands of km: phone GPUs may use 16-bit floats here, and the
          // squares of distances in metres would overflow them (the far side then shows through).
          highp vec3 p = -materialInput.positionToEyeEC * 1.0e-6;
          highp vec3 o = (czm_view * vec4(0.0, 0.0, 0.0, 1.0)).xyz * 1.0e-6;
          if (dot(p - o, p) > 0.0) discard; // behind the Earth
          m.diffuse = color.rgb;
          m.alpha = color.a;
          return m;
        }`,
      },
    });
  }
  function outlinePrimitive(lines, width, alpha, css) {
    return new Cesium.Primitive({
      geometryInstances: lines.map((line) => new Cesium.GeometryInstance({
        geometry: new Cesium.PolylineGeometry({
          positions: Cesium.Cartesian3.fromDegreesArray(line.flat()),
          width,
          arcType: Cesium.ArcType.NONE,
          vertexFormat: Cesium.PolylineMaterialAppearance.VERTEX_FORMAT,
        }),
      })),
      appearance: new Cesium.PolylineMaterialAppearance({
        material: outlineMaterial(alpha, css),
        translucent: true,
        renderState: { depthTest: { enabled: false }, depthMask: false, blending: Cesium.BlendingState.ALPHA_BLEND },
      }),
      asynchronous: false, // small groups, built when first in view
    });
  }
  // The lines are cut into short pieces and grouped by area, so whole groups on the far
  // side of the Earth can be switched off each frame (the shader test alone isn't
  // reliable on every phone GPU).
  const OUTLINE_BIN = 20; // degrees
  function outlineLayer(lines, width, alpha, css) {
    const bins = new Map();
    for (const line of lines) {
      for (let i = 0; i < line.length - 1; i += 15) {
        const piece = line.slice(i, i + 16);
        const [lon, lat] = piece[0];
        const key = `${Math.floor((lon + 180) / OUTLINE_BIN)}|${Math.floor((lat + 90) / OUTLINE_BIN)}`;
        if (!bins.has(key)) bins.set(key, []);
        bins.get(key).push(piece);
      }
    }
    const layer = new Cesium.PrimitiveCollection();
    for (const pieces of bins.values()) {
      const pts = pieces.flat().map(([lon, lat]) => Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(lon, lat, 0), new Cesium.Cartesian3()));
      const centre = Cesium.Cartesian3.normalize(pts.reduce((acc, v) => Cesium.Cartesian3.add(acc, v, acc), new Cesium.Cartesian3()), new Cesium.Cartesian3());
      const radius = Math.max(...pts.map((v) => Math.acos(Math.min(1, Cesium.Cartesian3.dot(v, centre)))));
      const prim = layer.add(outlinePrimitive(pieces, width, alpha, css));
      prim.cap = { centre, radius };
    }
    return layer;
  }
  const camUnit = new Cesium.Cartesian3();
  scene.preRender.addEventListener(() => {
    if (!outlinePrim || !outlinePrim.show) return;
    const c = viewer.camera.positionWC;
    const dist = Cesium.Cartesian3.magnitude(c);
    if (!Number.isFinite(dist) || dist === 0) return;
    Cesium.Cartesian3.divideByScalar(c, dist, camUnit);
    // Points more than this angle from below the camera are beyond the horizon
    const horizon = Math.acos(Math.min(1, 6378137 / dist)) + 0.02;
    for (let l = 0; l < outlinePrim.length; l++) {
      const layer = outlinePrim.get(l);
      for (let i = 0; i < layer.length; i++) {
        const prim = layer.get(i);
        const angle = Math.acos(Math.max(-1, Math.min(1, Cesium.Cartesian3.dot(prim.cap.centre, camUnit))));
        prim.show = angle - prim.cap.radius < horizon;
      }
    }
  });
  async function loadOutlines() {
    const data = await fetch("data/outlines_today.json").then((r) => r.json());
    // One colour for the whole overlay: coastlines bold, land borders thinner
    outlinePrim = scene.primitives.add(new Cesium.PrimitiveCollection());
    const thin = smallScreen ? 0.7 : 1; // the globe is small on phones
    // (a light halo under the lines was tried: wide lines get spiky joins on this mesh)
    outlinePrim.add(outlineLayer(data.borders, 2.0 * thin, 1.0));
    outlinePrim.add(outlineLayer(data.coast, 3.0 * thin, 1.0));
    scene.requestRender();
  }
  const todayMapBtn = $("today-map-btn"), todayBanner = $("today-banner");
  todayMapBtn.addEventListener("click", () => { outlineToggle.checked = !outlineToggle.checked; updateOutlines(); saveStateSoon(); if (outlineToggle.checked) flashBanner(); });
  // The banner explaining the purple lines shows for 3 seconds when they're turned on, then fades
  let bannerTimer = null, bannerOn = false;
  function flashBanner() {
    clearTimeout(bannerTimer);
    bannerOn = true; todayBanner.classList.remove("fade");
    updateTodayBanner();
    bannerTimer = setTimeout(() => {
      todayBanner.classList.add("fade");
      bannerTimer = setTimeout(() => { bannerOn = false; todayBanner.classList.remove("fade"); updateTodayBanner(); }, 600);
    }, 3000);
  }
  function updateTodayBanner() {
    todayMapBtn.setAttribute("aria-pressed", String(outlineToggle.checked));
    todayBanner.hidden = !bannerOn || !outlineToggle.checked || !!ground;
    todayMapBtn.querySelector(".state").textContent = outlineToggle.checked ? "On" : "";
    const same = scale === "near" && Math.abs(seaLevelAt(time)) < 10;
    $("today-banner-where").textContent = same ? "." : ", where they are now.";
    $("today-banner-what").textContent = same ? "Today's coastlines match the map right now" : scale === "near" ? "Purple lines = today's coastlines" : "Purple lines = today's countries";
    const when = whenText(time);
    $("today-banner-past").textContent = scale === "near" && Math.abs(seaLevelAt(time)) < 10 ? "Hidden for now: the sea is at today's level, so they'd sit on the map's own coast."
      : when === "today" ? "The map underneath is also today, so they match." : `The land and sea underneath are the world ${when}.`;
  }
  function updateOutlines() {
    updateTodayBanner();
    // On the ±50,000-year scale only the coastlines are drawn, and only while the sea is
    // more than 10 m from today's level; otherwise they'd sit exactly on the map's own.
    const sameCoast = scale === "near" && Math.abs(seaLevelAt(time)) < 10;
    const want = outlineToggle.checked && !ground && !sameCoast;
    document.getElementById("outline-legend").hidden = !outlineToggle.checked;
    if (want && !outlinePrim) {
      if (!outlineLoad) outlineLoad = loadOutlines().then(updateOutlines, (e) => { console.error(e); outlineLoad = null; });
      return;
    }
    if (outlinePrim) {
      outlinePrim.show = want;
      // On the ±50,000-year scale the plates barely move, so today's borders would sit
      // right on the map's own; only the coastlines differ (sea level), so show just those.
      outlinePrim.get(0).show = scale !== "near";
    }
    const near = scale === "near";
    document.getElementById("outline-legend-today").textContent = sameCoast
      ? "Today's coastlines: hidden while the sea is near today's level, as they match the map"
      : near
      ? "Today's coastlines (the sea was lower in ice ages)"
      : "Today's coastlines and borders (fixed, don't move)";
    document.getElementById("outline-legend-map").style.display = near ? "none" : "";
    scene.requestRender();
  }
  outlineToggle.addEventListener("change", () => { updateOutlines(); saveStateSoon(); if (outlineToggle.checked) flashBanner(); });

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
  // Paths through time: one solid, high-contrast line per place (magenta stands out against the
  // greens, yellows and blues of the map), with an arrowhead at the latest time.
  const TRACK_COLORS = ["#ff2bd6", "#ff4040", "#b45cff", "#ffffff"];
  const trackColor = (k) => Cesium.Color.fromCssColorString(TRACK_COLORS[k % TRACK_COLORS.length]);
  function addArrowPath(collection, pos, color, width = 4.5) {
    if (pos.length < 2) return;
    collection.add({ positions: pos, width, material: Cesium.Material.fromType("PolylineOutline", { color, outlineColor: Cesium.Color.BLACK, outlineWidth: 1.5 }) });
    // arrowhead: the last ~600 km of the path drawn with an arrow material
    let k = pos.length - 1, d = 0;
    while (k > 0 && d < 600000) { d += Cesium.Cartesian3.distance(pos[k], pos[k - 1]); k--; }
    collection.add({ positions: pos.slice(k), width: 28, material: Cesium.Material.fromType("PolylineArrow", { color }) });
  }
  function drawTracks() {
    trackLines.removeAll(); trackPoints.removeAll();
    labelLayer.innerHTML = ""; labelItems = []; markerLabels = [];
    if (ui.tracks.checked) {
      let n = 0;
      for (const [cid] of selected) {
        const pts = sortedTrack(cid);
        if (!pts) continue;
        const color = trackColor(n++);
        const pos = pts.map(([, lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, trackLift()));
        addArrowPath(trackLines, pos, color);
        pts.forEach(([t], i) => {
          if (t === 100 || t === T_OLD || t === T_NEW) addLabel(pos[i], t >= 1000 ? "1 bn yrs" : t > 0 ? `${t} Ma` : `+${-t} Myr`, false);
        });
      }
    }
    updateTrackMarkers();
    scene.requestRender();
  }

  function updateStats() {
    for (const [cid] of selected) {
      const el = document.getElementById(`stats-${cid}`);
      const pts = sortedTrack(cid);
      if (!el || !pts) continue;
      const here = Cesium.Cartographic.fromCartesian(trackPosition(pts, time));
      const today = Cesium.Cartographic.fromCartesian(trackPosition(pts, 0));
      const deg = Cesium.Math.toDegrees;
      const dist = distanceKm(deg(here.longitude), deg(here.latitude), deg(today.longitude), deg(today.latitude));
      // speed over the surrounding million years; 1 km per million years = 0.1 cm per year
      const a = Cesium.Cartographic.fromCartesian(trackPosition(pts, time + 0.5));
      const b = Cesium.Cartographic.fromCartesian(trackPosition(pts, time - 0.5));
      const speed = distanceKm(deg(a.longitude), deg(a.latitude), deg(b.longitude), deg(b.latitude)) / 10;
      if (Math.abs(time) < 0.25) el.textContent = `Moving about ${speed.toFixed(1)} cm per year today`;
      else el.textContent = `${fmt(dist)} km ${time > 0 ? "from where it is today" : "from today's position"} · moving ${speed.toFixed(1)} cm/yr`;
    }
  }

  function updateTrackMarkers() {
    updateStats();
    markerPoints.removeAll();
    for (const item of markerLabels) { item.el.remove(); labelItems.splice(labelItems.indexOf(item), 1); }
    markerLabels = [];
    if (!ui.tracks.checked) return;
    let n = 0;
    for (const [cid] of selected) {
      const pts = sortedTrack(cid);
      if (!pts) continue;
      const position = trackPosition(pts, time);
      markerPoints.add({ position, pixelSize: 13, color: Cesium.Color.WHITE, outlineColor: trackColor(n++), outlineWidth: 4 });
      markerLabels.push(addLabel(position, countryName[cid] || cid, true));
    }
  }


  // ---------- Magnetic field: pole positions and polarity reversals ----------
  const magToggle = $("toggle-magnetic"), magStatus = $("mag-status");
  const magLines = scene.primitives.add(new Cesium.PolylineCollection());
  const magPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const poleLayer = document.createElement("div");
  poleLayer.id = "pole-labels";
  document.body.appendChild(poleLayer);
  const poleEls = [0, 1].map(() => { const el = document.createElement("div"); el.className = "pole-label"; poleLayer.appendChild(el); return el; });
  let poleItems = [];
  let magnetic = null;
  fetch("data/magnetic.json").then((r) => r.json()).then((m) => { magnetic = m; drawPolarityStrip(); updateMagnetic(true); }).catch(() => {});

  // +1 normal, -1 reversed, 0 not known
  // Laschamp excursion: the field nearly vanished and briefly reversed around 41,000 years ago
  const EXCURSIONS = [[0.0410, 0.0420, "Laschamp excursion"]];
  const excursionAt = (t) => EXCURSIONS.find(([a, b]) => t >= a && t <= b);
  function polarityAt(t) {
    if (!magnetic || t < 0 || t > magnetic.recordEnds) return 0;
    if (excursionAt(t)) return -1;
    for (const [a, b] of magnetic.normal) if (t >= a && t <= b) return 1;
    return -1;
  }
  function chronAt(t) {
    if (!magnetic) return "";
    for (const [a, b, n] of magnetic.normal) if (t >= a && t <= b) return n.replace(/^C(?=M)/, "");
    return "";
  }
  function drawPolarityStrip() {
    const cv = $("polarity-strip"), ctx = cv.getContext("2d");
    const W = cv.width, H = cv.height;
    const x = (t) => (toPos(t) / sliderMax()) * W;
    // unknown: striped
    ctx.fillStyle = "#555"; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#777";
    for (let i = -H; i < W; i += 4) { ctx.beginPath(); ctx.moveTo(i, H); ctx.lineTo(i + H, 0); ctx.lineTo(i + H + 1.5, 0); ctx.lineTo(i + 1.5, H); ctx.fill(); }
    ctx.fillStyle = "#1a1a1a"; ctx.fillRect(x(magnetic.recordEnds), 0, x(0) - x(magnetic.recordEnds), H);
    ctx.fillStyle = "#f2f2f2";
    for (const [a, b] of magnetic.normal) ctx.fillRect(x(b), 0, Math.max(0.6, x(a) - x(b)), H);
    ctx.fillStyle = "#1a1a1a";
    for (const [a, b] of EXCURSIONS) ctx.fillRect(x(b), 0, Math.max(1.5, x(a) - x(b)), H);
  }
  function poleAt(t) {
    const P = magnetic.poles;
    if (t <= 0) return [90, 0];
    const i = Math.min(P.length - 2, Math.floor(t)), f = t - i;
    const a = Cesium.Cartesian3.fromDegrees(P[i][2], P[i][1], 0), b = Cesium.Cartesian3.fromDegrees(P[i + 1][2], P[i + 1][1], 0);
    const v = Cesium.Cartesian3.lerp(a, b, f, new Cesium.Cartesian3());
    const c = Cesium.Cartographic.fromCartesian(v);
    return [Cesium.Math.toDegrees(c.latitude), Cesium.Math.toDegrees(c.longitude)];
  }
  let magKey = "";
  const magPoleToggle = $("toggle-magpoles"), truePoleToggle = $("toggle-truepoles"), trueStatus = $("true-status");
  const poleLines = scene.primitives.add(new Cesium.PolylineCollection());
  const CURRENT_YEAR = new Date().getUTCFullYear();
  // IGRF dip pole for a calendar year (1900-2030), interpolated
  function dipPolesAt(year) {
    const D = magnetic && magnetic.dipPoles;
    if (!D) return null;
    const y = Math.min(D[D.length - 1][0], Math.max(D[0][0], year));
    const i = Math.min(D.length - 2, Math.floor(y - D[0][0])), f = y - D[0][0] - i;
    const lerp = (k) => D[i][k] * (1 - f) + D[i + 1][k] * f;
    const lon = (k) => { let a = D[i][k], b = D[i + 1][k]; if (b - a > 180) b -= 360; if (a - b > 180) b += 360; return a * (1 - f) + b * f; };
    return { n: [lerp(1), lon(2)], s: [lerp(3), lon(4)] };
  }
  // "Now" = within half a 600-year step of today: real measured poles can be used
  const isNow = () => Math.abs(time) < 0.0003;
  // IGRF-14 2025 centred dipole: geomagnetic north pole (axis of the best-fitting bar magnet)
  const GEOMAG_N = [80.85, -72.68];
  function poleBadge(i) {
    while (poleEls.length <= i) { const el = document.createElement("div"); el.className = "pole-label"; poleLayer.appendChild(el); poleEls.push(el); }
    return poleEls[i];
  }
  function updateMagnetic(force) {
    if (!magnetic) return;
    const lines = magToggle.checked, mpoles = magPoleToggle.checked, tpoles = truePoleToggle.checked;
    const on = lines || mpoles;
    const pol = polarityAt(time);
    const now = isNow();
    // status text
    if (!on) magStatus.textContent = "";
    else if (pol === 1) magStatus.innerHTML = `<b>Normal polarity</b>${chronAt(time) ? ` (chron ${chronAt(time)})` : ""}: a compass needle points north.${time > 83 && time < 120.6 ? " A 37-million-year calm spell with no flips." : ""}`;
    else if (pol === -1 && excursionAt(time)) magStatus.innerHTML = `<b>Laschamp excursion</b>: the field dropped to a few percent of today's strength and briefly flipped, letting more cosmic rays and auroras reach low latitudes. Exact dates are uncertain by a few centuries.`;
    else if (pol === -1) magStatus.innerHTML = `<b>Reversed polarity</b>: the field has flipped, and a compass needle would point south.`;
    else if (time < 0) magStatus.innerHTML = `<b>Unknown</b>: flips come at random, every few hundred thousand years on average, so they can't be predicted.`;
    else magStatus.innerHTML = `<b>Not recorded</b>: sea floor this old has sunk back into the mantle, so the exact flips aren't known.`;
    if (on && mpoles) {
      if (now) {
        const d = dipPolesAt(CURRENT_YEAR);
        magStatus.innerHTML += ` In ${CURRENT_YEAR} the north magnetic pole is at ${d.n[0].toFixed(1)}°N, ${Math.abs(d.n[1]).toFixed(0)}°${d.n[1] >= 0 ? "E" : "W"}, drifting towards Siberia; the line shows its path since 1900.`;
      } else {
        magStatus.innerHTML += ` The magnetic poles wander 10–20° around the true poles over centuries; that wander isn't known this far ${time > 0 ? "back" : "ahead"}, so they're shown at their long-term average, on the spin axis.`;
      }
    }
    const [plat, plon] = poleAt(time);
    if (!tpoles) trueStatus.textContent = "";
    else {
      const off = 90 - plat;
      trueStatus.innerHTML = off < 0.5
        ? "<b>True north</b> is where Earth's spin axis comes out: today's North Pole."
        : `<b>True north</b> (the spin axis) was ${off.toFixed(0)}° from where today's North Pole is on this globe. The globe is drawn relative to the deep mantle, and the whole surface has slowly tipped over it (true polar wander). The dotted line is the true pole's path.`;
    }
    const key = `${lines}|${mpoles}|${tpoles}|${pol}|${now}|${plat.toFixed(1)}|${plon.toFixed(1)}|${exaggerationNow()}|${scale}`;
    if (!force && key === magKey) return;
    magKey = key;
    magLines.removeAll(); magPoints.removeAll(); poleLines.removeAll(); poleItems = [];
    poleEls.forEach((el) => (el.style.display = "none"));
    poleLayer.style.display = mpoles || tpoles ? "" : "none";
    const R = 6371000 + 9000 * exaggerationNow() * 0.35 + 20000;
    const surf = (lat, lon, h = R - 6371000) => Cesium.Cartesian3.fromDegrees(lon, lat, h);
    // spin axis (unit vector, towards the geographic-north end)
    const spin = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(plon, plat, 0), new Cesium.Cartesian3());
    // field-line axis: today the real tilted dipole, otherwise the long-term average (spin axis)
    const axis = now ? Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(GEOMAG_N[1], GEOMAG_N[0], 0), new Cesium.Cartesian3()) : spin;
    let badge = 0;
    const addBadge = (position, cls, text) => {
      const el = poleBadge(badge++);
      el.className = `pole-label ${cls}`; el.textContent = text;
      poleItems.push({ position, el });
    };
    if (lines) {
      const ref = Math.abs(axis.z) < 0.9 ? Cesium.Cartesian3.UNIT_Z : Cesium.Cartesian3.UNIT_X;
      const e1 = Cesium.Cartesian3.normalize(Cesium.Cartesian3.cross(ref, axis, new Cesium.Cartesian3()), new Cesium.Cartesian3());
      const e2 = Cesium.Cartesian3.cross(axis, e1, new Cesium.Cartesian3());
      const col = pol === 1 ? Cesium.Color.fromCssColorString("#7fd3ff") : pol === -1 ? Cesium.Color.fromCssColorString("#ffb35c") : Cesium.Color.fromCssColorString("#bbbbbb");
      const point = (L, phi, th) => {
        const r = R * L * Math.sin(th) ** 2;
        const s = r * Math.sin(th), z = r * Math.cos(th);
        return new Cesium.Cartesian3(
          s * Math.cos(phi) * e1.x + s * Math.sin(phi) * e2.x + z * axis.x,
          s * Math.cos(phi) * e1.y + s * Math.sin(phi) * e2.y + z * axis.y,
          s * Math.cos(phi) * e1.z + s * Math.sin(phi) * e2.z + z * axis.z);
      };
      for (const L of [1.4, 1.9, 2.5]) {
        const th0 = Math.asin(Math.sqrt(1 / L)); // where the line meets the surface
        for (let k = 0; k < 6; k++) {
          const phi = (k / 6) * Math.PI * 2 + L;
          const n = 48, pts = [];
          for (let i = 0; i <= n; i++) pts.push(point(L, phi, th0 + ((Math.PI - 2 * th0) * i) / n));
          // In normal times field lines leave near the geographic south and come back in near the north.
          if (pol !== -1) pts.reverse();
          if (pol === 0) {
            magLines.add({ positions: pts, width: 1.5, material: Cesium.Material.fromType("Color", { color: col.withAlpha(0.35) }) });
            continue;
          }
          const parts = 3, per = n / parts; // arrowed pieces show the field's direction
          for (let p = 0; p < parts; p++) {
            magLines.add({ positions: pts.slice(p * per, (p + 1) * per + 1), width: 6, material: Cesium.Material.fromType("PolylineArrow", { color: col.withAlpha(0.45) }) });
          }
        }
      }
    }
    if (mpoles) {
      // The end a compass needle's north tip points to is "magnetic north"
      let mn, ms;
      if (now) {
        const d = dipPolesAt(CURRENT_YEAR);
        mn = surf(d.n[0], d.n[1]); ms = surf(d.s[0], d.s[1]);
        // path since 1900 for both poles, with a few year labels
        const D = magnetic.dipPoles.filter((r) => r[0] <= CURRENT_YEAR);
        for (const [k, color] of [[1, "#ff8a7a"], [3, "#8ab8ff"]]) {
          poleLines.add({ positions: D.map((r) => surf(r[k], r[k + 1])), width: 2.5, material: Cesium.Material.fromType("PolylineDash", { color: Cesium.Color.fromCssColorString(color), dashLength: 10 }) });
          for (const yr of [1900, 1950, 2000]) {
            const r = D.find((x) => x[0] === yr);
            magPoints.add({ position: surf(r[k], r[k + 1]), pixelSize: 5, color: Cesium.Color.fromCssColorString(color) });
            addBadge(surf(r[k], r[k + 1]), "yr", String(yr));
          }
        }
      } else {
        const northEnd = Cesium.Cartesian3.multiplyByScalar(spin, R, new Cesium.Cartesian3());
        const southEnd = Cesium.Cartesian3.multiplyByScalar(spin, -R, new Cesium.Cartesian3());
        mn = pol === -1 ? southEnd : northEnd; ms = pol === -1 ? northEnd : southEnd;
      }
      magPoints.add({ position: mn, pixelSize: 11, color: Cesium.Color.fromCssColorString(pol === 0 ? "#888888" : "#d94a3d"), outlineColor: Cesium.Color.WHITE, outlineWidth: 2 });
      magPoints.add({ position: ms, pixelSize: 11, color: Cesium.Color.fromCssColorString(pol === 0 ? "#888888" : "#3a7bd5"), outlineColor: Cesium.Color.WHITE, outlineWidth: 2 });
      addBadge(mn, pol === 0 ? "mu" : "mn", pol === 0 ? "Magnetic pole?" : "Magnetic N");
      addBadge(ms, pol === 0 ? "mu" : "ms", pol === 0 ? "Magnetic pole?" : "Magnetic S");
    }
    if (tpoles) {
      // the spin axis itself, sticking out of both poles
      for (const sgn of [1, -1]) {
        const a = Cesium.Cartesian3.multiplyByScalar(spin, sgn * R, new Cesium.Cartesian3());
        const b = Cesium.Cartesian3.multiplyByScalar(spin, sgn * R * 1.35, new Cesium.Cartesian3());
        poleLines.add({ positions: [a, b], width: 3, material: Cesium.Material.fromType("Color", { color: Cesium.Color.WHITE.withAlpha(0.85) }) });
        magPoints.add({ position: a, pixelSize: 9, color: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 1.5 });
        addBadge(b, "tp", sgn > 0 ? "True N" : "True S");
      }
      // where the true north pole has been over the ages (deep scale), dotted
      if (scale === "deep" && Math.abs(time) > 0.5) {
        const P = magnetic.poles.filter((p) => p[0] % 5 === 0 && p[0] <= T_OLD);
        const toPt = (lat, lon, s) => { const v = Cesium.Cartesian3.fromDegrees(lon, lat, 0); Cesium.Cartesian3.normalize(v, v); return Cesium.Cartesian3.multiplyByScalar(v, s * (R + 30000), v); };
        poleLines.add({ positions: P.map(([, la, lo]) => toPt(la, lo, 1)), width: 2, material: Cesium.Material.fromType("PolylineDash", { color: Cesium.Color.WHITE.withAlpha(0.6), dashLength: 8 }) });
        poleLines.add({ positions: P.map(([, la, lo]) => toPt(la, lo, -1)), width: 2, material: Cesium.Material.fromType("PolylineDash", { color: Cesium.Color.WHITE.withAlpha(0.6), dashLength: 8 }) });
      }
    }
    scene.requestRender();
  }
  scene.postRender.addEventListener(() => {
    if (!poleItems.length) return;
    const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, viewer.camera.positionWC);
    // Pole names first, then year badges; a badge that would overlap a placed label is hidden.
    const placed = [];
    const order = poleItems.filter((p) => !p.el.classList.contains("yr")).concat(poleItems.filter((p) => p.el.classList.contains("yr")));
    for (const { position, el } of order) {
      const win = Cesium.SceneTransforms.worldToWindowCoordinates(scene, position, scratch);
      let visible = win && occluder.isPointVisible(position);
      if (visible) {
        const box = { x: win.x + 10, y: win.y - 12, w: 8 + 7.5 * el.textContent.length, h: 22 };
        if (placed.some((b) => box.x < b.x + b.w && b.x < box.x + box.w && box.y < b.y + b.h && b.y < box.y + box.h)) visible = false;
        else placed.push(box);
      }
      el.style.display = visible ? "block" : "none";
      if (visible) el.style.transform = `translate(${win.x + 10}px, ${win.y - 12}px)`;
    }
  });
  // Long explanations show two lines; click to read the rest.
  for (const el of document.querySelectorAll(".mag-status")) {
    el.title = "Click to read more";
    el.addEventListener("click", () => { el.classList.add("open"); el.title = ""; });
  }
  for (const el of [magToggle, magPoleToggle, truePoleToggle]) el.addEventListener("change", () => { updateMagnetic(true); saveStateSoon(); });


  // ---------- Stars and constellations ----------
  // Real bright stars around the globe, turned to where they are in the sky right now (Earth's
  // rotation from the clock), and tilted with Earth's spin axis in deep time.
  const skyToggle = $("toggle-sky"), skyStatus = $("sky-status");
  if (scene.skyBox) scene.skyBox.show = false;
  const SKY_R = 2.0e8; // drawn this far from the camera, moved with it so there's no parallax
  const skyPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const skyLines = scene.primitives.add(new Cesium.PolylineCollection());
  const skyLayer = document.createElement("div");
  skyLayer.id = "sky-labels";
  document.body.appendChild(skyLayer);
  let skyLabels = []; // { dir (Cartesian3, sky frame), el }
  const skyRot = new Cesium.Matrix3();
  const skyModel = new Cesium.Matrix4();
  function bvColor(bv) {
    // rough star colour from B-V index: blue-white (-0.3) .. white (0.3) .. orange-red (1.6+)
    const t = Math.max(0, Math.min(1, (bv + 0.3) / 1.9));
    const r = t < 0.35 ? 0.72 + t * 0.8 : 1;
    const g = t < 0.35 ? 0.8 + t * 0.55 : 1 - (t - 0.35) * 0.55;
    const b = t < 0.35 ? 1 : Math.max(0.35, 1 - (t - 0.35) * 1.1);
    return new Cesium.Color(r, g, b, 1);
  }
  const unit = (ra, dec) => {
    const a = Cesium.Math.toRadians(ra), d = Cesium.Math.toRadians(dec);
    return new Cesium.Cartesian3(Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d));
  };
  // Proper motion: move a star (ra, dec in degrees; pm in mas/yr, pmra already x cos dec) by tau years
  function skyDir(ra, dec, pmra, pmdec, tau, out) {
    let d = dec, r = ra;
    if (tau && (pmra || pmdec)) {
      d = dec + (pmdec * tau) / 3.6e6;
      r = ra + (pmra * tau) / 3.6e6 / Math.max(0.05, Math.cos(Cesium.Math.toRadians(dec)));
      if (d > 90) { d = 180 - d; r += 180; } else if (d < -90) { d = -180 - d; r += 180; }
    }
    const a = Cesium.Math.toRadians(r), dd = Cesium.Math.toRadians(d);
    out = out || new Cesium.Cartesian3();
    out.x = Math.cos(dd) * Math.cos(a); out.y = Math.cos(dd) * Math.sin(a); out.z = Math.sin(dd);
    return out;
  }
  let skyData = null, skyTau = 0, starPrims = [], skyNameItems = [];
  function placeStars(tau) {
    skyTau = tau;
    const v = new Cesium.Cartesian3();
    skyData.stars.forEach(([ra, dec, , , pmra, pmdec], i) => {
      skyDir(ra, dec, pmra, pmdec, tau, v);
      starPrims[i].position = Cesium.Cartesian3.multiplyByScalar(v, SKY_R, starPrims[i].position || new Cesium.Cartesian3());
    });
    skyLines.removeAll();
    const lineColor = Cesium.Color.fromCssColorString("#6f9bd8").withAlpha(0.32);
    for (const [, segs] of skyData.lines) for (const seg of segs) {
      skyLines.add({ positions: seg.map(([ra, dec, pmra, pmdec]) => Cesium.Cartesian3.multiplyByScalar(skyDir(ra, dec, pmra, pmdec, tau), SKY_R * 0.999, new Cesium.Cartesian3())), width: 1, material: Cesium.Material.fromType("Color", { color: lineColor }) });
    }
    for (const it of skyNameItems) skyDir(it.ra, it.dec, it.pmra, it.pmdec, tau, it.dir);
  }
  fetch("data/sky.json").then((r) => r.json()).then((sky) => {
    skyData = sky;
    for (const [, , mag, bv] of sky.stars) {
      const c = bvColor(bv);
      c.alpha = Math.max(0.5, Math.min(1, 1.2 - mag * 0.12));
      starPrims.push(skyPoints.add({ position: new Cesium.Cartesian3(), pixelSize: Math.max(1.6, 6.5 - mag * 0.95), color: c }));
    }
    for (const [, name, ra, dec, rank] of sky.constellations) {
      if (rank > 2) continue;
      const el = document.createElement("div");
      el.className = "sky-label con";
      el.textContent = name;
      skyLayer.appendChild(el);
      skyLabels.push({ dir: skyDir(ra, dec, 0, 0, 0), el });
    }
    for (const [ra, dec, , name, pmra, pmdec] of sky.names) {
      const el = document.createElement("div");
      el.className = "sky-label star";
      el.textContent = name;
      skyLayer.appendChild(el);
      const item = { dir: new Cesium.Cartesian3(), el, ra, dec, pmra, pmdec, name };
      skyNameItems.push(item);
      skyLabels.push(item);
    }
    placeStars(0);
    updateSky();
  }).catch(() => {});

  // Precession: Earth's axis circles the ecliptic pole once every ~25,772 years
  const ECLIPTIC_POLE = skyDir(270, 66.5607, 0, 0, 0);
  const PRECESSION_YEARS = 25772;
  function poleStarAt(tau) {
    // celestial north pole in today's star frame, tau years from now
    const pole = Cesium.Matrix3.multiplyByVector(
      Cesium.Matrix3.fromQuaternion(Cesium.Quaternion.fromAxisAngle(ECLIPTIC_POLE, (-2 * Math.PI * tau) / PRECESSION_YEARS)),
      Cesium.Cartesian3.UNIT_Z, new Cesium.Cartesian3());
    let best = null, bestAng = 6;
    const v = new Cesium.Cartesian3();
    const candidates = skyNameItems.map((n) => [n.ra, n.dec, n.pmra, n.pmdec, n.name]).concat(POLE_STARS.map(([ra, dec, name]) => [ra, dec, 0, 0, name]));
    for (const [ra, dec, pmra, pmdec, name] of candidates) {
      const ang = Cesium.Math.toDegrees(Cesium.Cartesian3.angleBetween(skyDir(ra, dec, pmra, pmdec, tau, v), pole));
      if (ang < bestAng) { bestAng = ang; best = name; }
    }
    return best ? { name: best, deg: bestAng } : null;
  }
  // Names for pole stars that are not in the bright-star name list
  const POLE_STARS = [[211.097, 64.376, "Thuban"], [354.837, 77.632, "Errai"], [319.645, 62.586, "Alderamin"], [222.676, 74.156, "Kochab"], [342.42, 66.2, "Iota Cephei"], [264.866, 46.006, "Iota Herculis"], [288.139, 67.661, "Delta Draconis"], [262.608, 52.301, "Rastaban"], [269.152, 51.489, "Eltanin"], [311.553, 61.839, "Eta Cephei"], [230.182, 71.834, "Pherkad"], [322.165, 70.561, "Alfirk"]];

  // Hours added to the real clock (the ground view's time-of-night control)
  let skyHourOffset = 0;
  const skyDate = () => Cesium.JulianDate.addHours(Cesium.JulianDate.now(), skyHourOffset, new Cesium.JulianDate());
  // Sky frame -> Earth-fixed frame for the current moment and era
  function updateSky() {
    const on = skyToggle.checked;
    skyLines.show = on;
    skyLayer.style.display = on ? "" : "none";
    // Earth's daily turn (sidereal time) right now; precession is ignored (tiny on this scale)
    const spin = Cesium.Transforms.computeTemeToPseudoFixedMatrix(skyDate(), new Cesium.Matrix3());
    // In deep time the spin axis pointed elsewhere over the mantle: tilt the sky with it
    let tilt = Cesium.Matrix3.IDENTITY;
    if (magnetic && time > 0) {
      const [plat, plon] = poleAt(time);
      const axis = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(plon, plat, 0), new Cesium.Cartesian3());
      const cross = Cesium.Cartesian3.cross(Cesium.Cartesian3.UNIT_Z, axis, new Cesium.Cartesian3());
      const s = Cesium.Cartesian3.magnitude(cross);
      if (s > 1e-6) {
        const angle = Math.atan2(s, axis.z);
        tilt = Cesium.Matrix3.fromQuaternion(Cesium.Quaternion.fromAxisAngle(Cesium.Cartesian3.normalize(cross, cross), angle), new Cesium.Matrix3());
      }
    }
    Cesium.Matrix3.multiply(tilt, spin, skyRot);
    // ±50,000-year scale: precession of the axis and the stars' own motion
    const tau = scale === "near" ? -time * 1e6 : 0;
    if (skyData && Math.abs(tau - skyTau) > 1) placeStars(tau);
    if (tau) {
      const prec = Cesium.Matrix3.fromQuaternion(Cesium.Quaternion.fromAxisAngle(ECLIPTIC_POLE, (2 * Math.PI * tau) / PRECESSION_YEARS));
      Cesium.Matrix3.multiply(skyRot, prec, skyRot);
    }
    if (!on) skyStatus.textContent = "";
    else if (scale === "near") {
      const ps = skyData && poleStarAt(tau);
      const pole = ps ? (ps.deg < 1 ? `The pole star is <b>${ps.name}</b>.` : `The nearest bright star to the north celestial pole is <b>${ps.name}</b>, ${ps.deg.toFixed(1)}° away.`) : "There is no bright pole star.";
      skyStatus.innerHTML = `${pole} Earth's axis wobbles round once every 26,000 years (precession), and nearby stars drift: Alpha Centauri, Arcturus and Sirius visibly move over these spans.`;
    }
    else if (time > 0.5) skyStatus.innerHTML = `Shown as the stars look today. ${time >= 1000 ? "A billion" : fmt(time) + " million"} years ago they were in quite different places: the Sun and stars drift around the galaxy, so none of today's constellations existed.`;
    else if (time < -0.5) skyStatus.innerHTML = `Shown as the stars look today. In ${fmt(-time)} million years they will have moved to quite different places as the Sun and stars drift around the galaxy.`;
    else skyStatus.innerHTML = "The sky as it is right now, turning with the Earth. Look past the globe from any side to see which stars are behind it.";
    if (ground) updateGroundSky();
    scene.requestRender();
  }
  let skyEra = null;
  function updateSkyForTime() {
    const key = scale === "near" ? `n${Math.round(time / NEAR_STEP)}` : Math.round(time);
    if (key !== skyEra) { skyEra = key; updateSky(); }
  }
  setInterval(updateSky, 60000);
  skyToggle.addEventListener("change", () => { updateSky(); saveStateSoon(); });
  // Keep the sky centred on the camera
  scene.preRender.addEventListener(() => {
    Cesium.Matrix4.fromRotationTranslation(skyRot, viewer.camera.positionWC, skyModel);
    skyPoints.modelMatrix = skyModel;
    skyLines.modelMatrix = skyModel;
  });
  const skyRay = new Cesium.Ray();
  scene.postRender.addEventListener(() => {
    if (!skyLabels.length || !skyToggle.checked) return;
    const cam = viewer.camera.positionWC;
    const w = new Cesium.Cartesian3();
    for (const { dir, el } of skyLabels) {
      Cesium.Matrix3.multiplyByVector(skyRot, dir, w);
      skyRay.origin = cam; skyRay.direction = w;
      const gh = ground ? belowHorizon(w) : null;
      const hidden = gh !== null ? gh : Cesium.IntersectionTests.rayEllipsoid(skyRay, Cesium.Ellipsoid.WGS84);
      Cesium.Cartesian3.multiplyByScalar(w, SKY_R, w);
      Cesium.Cartesian3.add(w, cam, w);
      const win = !hidden && Cesium.SceneTransforms.worldToWindowCoordinates(scene, w, scratch);
      el.style.display = win ? "block" : "none";
      if (win) el.style.transform = `translate(${win.x + 6}px, ${win.y - 8}px)`;
    }
  });


  // ---------- Stand on the ground and look at the sky ----------
  // The observer is fixed to a spot of crust (by its present-day position) and moves with its plate
  // through time. The camera sits on the terrain at true scale (1x), looks around by dragging, and
  // the horizon profile from the elevation grid decides which stars mountains hide.
  const groundEl = $("ground"), groundInfo = $("ground-info"), groundHour = $("ground-hour"), groundHourLabel = $("ground-hour-label");
  let ground = null; // { p0: Cartesian3 unit (today), heading, pitch, saved: {view, exaggeration}, profile, obs }
  let sunPrim = null;
  const compassLayer = document.createElement("div");
  compassLayer.id = "compass-labels";
  document.body.appendChild(compassLayer);
  const compassEls = ["N", "E", "S", "W"].map((t) => { const el = document.createElement("div"); el.className = "compass"; el.textContent = t; compassLayer.appendChild(el); return el; });
  const R_EARTH = 6371000;

  // Which plate of the shown keyframe carries the observer, and where it sits on the keyframe map
  function observerOnKeyframe(b) {
    const rot = b.rot, data = b.data;
    if (!rot || !data) return null;
    const nPlates = rot.q.length / (rot.nt * 4);
    const v = new Cesium.Cartesian3(), m = new Cesium.Matrix4();
    const cellAt = (row, col) => data.plates[Math.min(MH - 1, Math.max(0, row)) * MW + ((col % MW) + MW) % MW];
    // Each plate's rotation puts the spot somewhere; the right plate is the one that owns the
    // ground it lands on. Where plates overlap or the grid is coarse, accept a nearby match.
    let best = null;
    for (let j = 0; j < nPlates; j++) {
      plateMatrix(rot, j, b.step.time, null, m);
      Cesium.Matrix4.multiplyByPointAsVector(m, ground.p0, v);
      const lat = Cesium.Math.toDegrees(Math.asin(Math.max(-1, Math.min(1, v.z))));
      const lon = Cesium.Math.toDegrees(Math.atan2(v.y, v.x));
      const row = Math.round(90 - lat), col = Math.round(lon + 180);
      let score = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        if (cellAt(row + dy, col + dx) === j) score += dx === 0 && dy === 0 ? 10 : 3 - Math.max(Math.abs(dx), Math.abs(dy));
      }
      if (j === 0) score = Math.min(score, 0.5); // "no plate" only as a last resort
      if (score > 0 && (!best || score > best.score)) best = { j, lat, lon, score };
    }
    if (best) return best;
    plateMatrix(rot, 0, b.step.time, null, m);
    Cesium.Matrix4.multiplyByPointAsVector(m, ground.p0, v);
    return { j: 0, lat: Cesium.Math.toDegrees(Math.asin(v.z)), lon: Cesium.Math.toDegrees(Math.atan2(v.y, v.x)) };
  }
  // Height of the shown mesh (true scale) at a keyframe lat/lon: bilinear over the 1° mesh nodes
  function meshHeightAt(data, lat, lon) {
    const fx = (lon + 180) / stride / T.resolutionDegrees, fy = (90 - lat) / stride / T.resolutionDegrees;
    const x0 = Math.min(MW - 2, Math.max(0, Math.floor(fx))), y0 = Math.min(MH - 2, Math.max(0, Math.floor(fy)));
    const h = (x, y) => shownHeight(data.elev[Math.min(T.height - 1, y * stride) * T.width + Math.min(T.width - 1, x * stride)]);
    const dx = fx - x0, dy = fy - y0;
    // same two triangles per cell as the mesh (diagonal from top-right to bottom-left)
    const ha = h(x0, y0), hb = h(x0 + 1, y0), hc = h(x0, y0 + 1), hd = h(x0 + 1, y0 + 1);
    return dx + dy <= 1 ? ha + dx * (hb - ha) + dy * (hc - ha) : hd + (1 - dx) * (hc - hd) + (1 - dy) * (hb - hd);
  }
  // Highest terrain angle (radians above the true horizontal) in 360 directions, out to 400 km
  function horizonProfile(data, lat, lon, eye, sea) {
    const prof = new Float32Array(360);
    const la = Cesium.Math.toRadians(lat), lo = Cesium.Math.toRadians(lon);
    for (let a = 0; a < 360; a++) {
      const az = Cesium.Math.toRadians(a);
      let best = -Math.PI / 2;
      for (let d = 5000; d <= 400000; d += d < 50000 ? 5000 : 15000) {
        const dd = d / R_EARTH;
        const la2 = Math.asin(Math.sin(la) * Math.cos(dd) + Math.cos(la) * Math.sin(dd) * Math.cos(az));
        const lo2 = lo + Math.atan2(Math.sin(az) * Math.sin(dd) * Math.cos(la), Math.cos(dd) - Math.sin(la) * Math.sin(la2));
        const hgt = Math.max(meshHeightAt(data, Cesium.Math.toDegrees(la2), Cesium.Math.toDegrees(lo2)), sea);
        const ang = Math.atan2(hgt - eye, d) - d / (2 * R_EARTH); // Earth's curvature drops far ground away
        if (ang > best) best = ang;
      }
      prof[a] = best;
    }
    return prof;
  }
  // Local frame at the observer: up, and north towards the spin axis of the era
  function localFrame(pos) {
    const up = Cesium.Cartesian3.normalize(pos, new Cesium.Cartesian3());
    const [plat, plon] = magnetic ? poleAt(Math.max(time, 0)) : [90, 0];
    const axis = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(plon, plat, 0), new Cesium.Cartesian3());
    let north = Cesium.Cartesian3.subtract(axis, Cesium.Cartesian3.multiplyByScalar(up, Cesium.Cartesian3.dot(axis, up), new Cesium.Cartesian3()), new Cesium.Cartesian3());
    if (Cesium.Cartesian3.magnitude(north) < 1e-6) north = Cesium.Cartesian3.cross(Cesium.Cartesian3.UNIT_X, up, new Cesium.Cartesian3());
    Cesium.Cartesian3.normalize(north, north);
    const east = Cesium.Cartesian3.cross(north, up, new Cesium.Cartesian3());
    return { up, north, east, axis };
  }
  function altAz(frame, dir) {
    const alt = Math.asin(Math.max(-1, Math.min(1, Cesium.Cartesian3.dot(dir, frame.up))));
    let az = Math.atan2(Cesium.Cartesian3.dot(dir, frame.east), Cesium.Cartesian3.dot(dir, frame.north));
    if (az < 0) az += 2 * Math.PI;
    return { alt, az };
  }
  // Hidden by the ground or the mountains around the observer?
  function belowHorizon(dirWorld) {
    if (!ground || !ground.obs) return null;
    const { alt, az } = altAz(ground.obs.frame, dirWorld);
    // profile is in the keyframe's local frame; the difference to the true-north frame is small
    const a = ((Math.round(Cesium.Math.toDegrees(az - ground.obs.azShift)) % 360) + 360) % 360;
    return alt < Math.max(ground.profile ? ground.profile[a] : -ground.obs.dip, -ground.obs.dip);
  }

  // Height of the topmost drawn crust (plates or the stretching seam between them) straight
  // below a point, or null if nothing was hit. Whatever is on top is what you'd stand on.
  function surfaceUnder(carto) {
    const top = Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, 60000);
    const down = Cesium.Cartesian3.negate(Cesium.Cartesian3.normalize(top, new Cesium.Cartesian3()), new Cesium.Cartesian3());
    let best = null;
    try {
      for (const hit of scene.drillPickFromRay(new Cesium.Ray(top, down), 4, [backdrop])) {
        const id = hit && hit.object && hit.object.id;
        if (!hit.position || typeof id !== "string" || !(id.startsWith("crust|") || id === "seam")) continue;
        const h = Cesium.Cartographic.fromCartesian(hit.position).height;
        if (best === null || h > best) best = h;
      }
    } catch (e) { /* nothing drawn yet */ }
    return best;
  }
  // The seam between plates is rebuilt a frame later, so check again once it's drawn and
  // lift the eye if the ground ended up above it (you'd otherwise see the ground's underside).
  let liftTimer = null;
  function liftObserverSoon() {
    clearTimeout(liftTimer);
    liftTimer = setTimeout(() => {
      if (!ground || !ground.obs) return;
      const c = viewer.camera.positionCartographic;
      const h = surfaceUnder(c);
      if (h !== null && h + 2 > c.height) {
        const pos = Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, h + 3);
        ground.obs.pos = pos;
        viewer.camera.setView({ destination: pos, orientation: { heading: viewer.camera.heading, pitch: viewer.camera.pitch, roll: 0 } });
        scene.requestRender();
      }
    }, 300);
  }
  function placeObserver() {
    if (!ground || !shown || !shown.rot) return;
    if (!shown.data) return;
    const k = observerOnKeyframe(shown);
    if (!k) return;
    const m = plateMatrix(shown.rot, k.j, time, null, new Cesium.Matrix4());
    const dir = Cesium.Matrix4.multiplyByPointAsVector(m, ground.p0, new Cesium.Cartesian3());
    Cesium.Cartesian3.normalize(dir, dir);
    const sea = seaLevelAt(time);
    const carto = Cesium.Cartographic.fromCartesian(Cesium.Cartesian3.multiplyByScalar(dir, R_EARTH, new Cesium.Cartesian3()));
    // Height of the drawn crust right here: drop a ray onto the mesh (falls back to the grid)
    const gridH = meshHeightAt(shown.data, k.lat, k.lon) * exaggeration;
    // the flat triangles sag below the curved Earth between nodes (up to ~250 m), so the camera
    // stands on the drawn surface while heights are quoted from the grid
    const picked = surfaceUnder(carto);
    const meshH = picked === null ? gridH : picked;
    const standH = Math.max(gridH, sea);
    const eye = Math.max(meshH, sea) + 3; // eye height above the drawn ground
    const pos = Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, eye);
    const key = `${shown.step.label}|${shown.key}|${k.j}|${Math.round(sea)}`;
    if (ground.profileKey !== key) {
      ground.profile = horizonProfile(shown.data, k.lat, k.lon, standH + 3, sea);
      ground.profileKey = key;
    }
    const frame = localFrame(pos);
    // azimuth shift between the keyframe map's north and this era's true north
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(pos);
    const geoNorth = Cesium.Matrix4.multiplyByPointAsVector(enu, Cesium.Cartesian3.UNIT_Y, new Cesium.Cartesian3());
    const azShift = Math.atan2(Cesium.Cartesian3.dot(geoNorth, frame.east), Cesium.Cartesian3.dot(geoNorth, frame.north));
    ground.obs = { pos, frame, eye: standH - sea, dip: Math.acos(R_EARTH / (R_EARTH + Math.max(standH - sea, 0))), azShift, lat: carto.latitude };
    viewer.camera.setView({
      destination: pos,
      orientation: { heading: ground.heading - azShift, pitch: ground.pitch, roll: 0 },
    });
    updateGroundSky();
    liftObserverSoon();
  }

  function updateGroundSky() {
    if (!ground || !ground.obs) return;
    const { frame, eye, dip } = ground.obs;
    // pole star height = angle of the spin axis above the horizon (= the latitude of the era)
    const pole = altAz(frame, frame.axis).alt;
    // the Sun, in the same frame as the stars
    const jd = skyDate();
    const sunI = Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd, new Cesium.Cartesian3());
    Cesium.Cartesian3.normalize(sunI, sunI);
    const sun = Cesium.Matrix3.multiplyByVector(skyRot, sunI, new Cesium.Cartesian3());
    const sunAlt = Cesium.Math.toDegrees(altAz(frame, sun).alt);
    // local solar time from the Sun's hour angle about the spin axis
    const proj = (v) => { const p = Cesium.Cartesian3.subtract(v, Cesium.Cartesian3.multiplyByScalar(frame.axis, Cesium.Cartesian3.dot(v, frame.axis), new Cesium.Cartesian3()), new Cesium.Cartesian3()); return Cesium.Cartesian3.normalize(p, p); };
    const su = proj(sun), ou = proj(frame.up);
    const ha = Math.atan2(Cesium.Cartesian3.dot(Cesium.Cartesian3.cross(su, ou, new Cesium.Cartesian3()), frame.axis), Cesium.Cartesian3.dot(su, ou));
    const lst = (((12 + Cesium.Math.toDegrees(ha) / 15) % 24) + 24) % 24;
    ground.lst = lst;
    ground.sunAlt = sunAlt;
    // sky colour and star visibility from the Sun's height
    const night = sunAlt < -18 ? 1 : sunAlt > 0 ? 0 : -sunAlt / 18;
    scene.backgroundColor = Cesium.Color.lerp(Cesium.Color.fromCssColorString("#4f86c6"), Cesium.Color.BLACK, Math.pow(night, 0.6), new Cesium.Color());
    skyPoints.show = sunAlt < -4;
    skyLines.show = skyToggle.checked && sunAlt < -6;
    skyLayer.style.display = skyToggle.checked && sunAlt < -6 ? "" : "none";
    if (sunPrim) { magPoints.remove(sunPrim); sunPrim = null; }
    if (sunAlt > -1) sunPrim = magPoints.add({ position: Cesium.Cartesian3.add(ground.obs.pos, Cesium.Cartesian3.multiplyByScalar(sun, 1e8, new Cesium.Cartesian3()), new Cesium.Cartesian3()), pixelSize: 28, color: Cesium.Color.fromCssColorString("#fff3b0") });
    // how many catalogue stars are up, and how many the terrain hides
    let up = 0, hidden = 0;
    const v = new Cesium.Cartesian3();
    if (skyData) for (const [ra, dec, , , pmra, pmdec] of skyData.stars) {
      skyDir(ra, dec, pmra, pmdec, skyTau, v);
      Cesium.Matrix3.multiplyByVector(skyRot, v, v);
      const { alt, az } = altAz(frame, v);
      if (alt < -dip) continue;
      const a = ((Math.round(Cesium.Math.toDegrees(az - ground.obs.azShift)) % 360) + 360) % 360;
      if (alt < ground.profile[a]) hidden++; else up++;
    }
    const hh = Math.floor(lst), mm = Math.floor((lst - hh) * 60);
    const lat = Cesium.Math.toDegrees(pole);
    const daylight = sunAlt > 0 ? "Daytime: the Sun hides the stars." : sunAlt > -12 ? "Twilight: only the brightest stars show." : "Night.";
    groundInfo.innerHTML =
      `<b>${eye > 1 ? `${fmt(eye)} m above sea level` : "At sea level"}</b> · horizon dips ${Cesium.Math.toDegrees(dip).toFixed(1)}° · local time ${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")} · ${daylight}<br>` +
      `${fmt(up)} bright stars above your horizon${hidden ? `, ${fmt(hidden)} hidden behind hills and mountains` : ""}. ` +
      `The celestial ${lat >= 0 ? "north" : "south"} pole is ${Math.abs(lat).toFixed(0)}° up${lat >= 0 ? (time === 0 || scale === "near" ? " (Polaris is close to it)" : "") : ""}, so ${whenText(time) === "today" ? "you are" : `${whenText(time)} this spot was`} ${Math.abs(lat) < 0.5 ? "on the equator" : `at ${Math.abs(lat).toFixed(0)}°${lat >= 0 ? "N" : "S"}`}.`;
    scene.requestRender();
  }

  // What the observer can see right now, for the Ask box: named stars and constellations
  // above the horizon (and the terrain around it), with their height and compass direction.
  function groundSkyReport() {
    if (!ground || !ground.obs || !skyData) return null;
    const { frame, eye, dip } = ground.obs;
    const v = new Cesium.Cartesian3();
    const look = (ra, dec, pmra, pmdec) => {
      skyDir(ra, dec, pmra || 0, pmdec || 0, skyTau, v);
      Cesium.Matrix3.multiplyByVector(skyRot, v, v);
      const { alt, az } = altAz(frame, v);
      const a = ((Math.round(Cesium.Math.toDegrees(az - ground.obs.azShift)) % 360) + 360) % 360;
      const horizon = Math.max(ground.profile ? ground.profile[a] : -dip, -dip);
      return { alt: Cesium.Math.toDegrees(alt), az: Cesium.Math.toDegrees(az), up: alt >= -dip, hidden: alt >= -dip && alt < horizon };
    };
    const stars = skyData.names.map(([ra, dec, mag, name, pmra, pmdec]) => ({ name, mag, ...look(ra, dec, pmra, pmdec) }));
    const constellations = skyData.constellations.map(([, name, ra, dec, rank]) => ({ name, rank, ...look(ra, dec, 0, 0) }));
    let up = 0, hidden = 0;
    for (const [ra, dec, , , pmra, pmdec] of skyData.stars) { const s = look(ra, dec, pmra, pmdec); if (s.hidden) hidden++; else if (s.up) up++; }
    let highest = -90;
    if (ground.profile) for (let a = 0; a < 360; a++) highest = Math.max(highest, Cesium.Math.toDegrees(ground.profile[a]));
    return {
      eye, dip: Cesium.Math.toDegrees(dip), lst: ground.lst, sunAlt: ground.sunAlt,
      poleAlt: Cesium.Math.toDegrees(altAz(frame, frame.axis).alt), highestHorizon: highest,
      stars, constellations, up, hidden, todayLat: ground.todayLat, todayLon: ground.todayLon,
    };
  }
  function groundMidnight() { $("ground-midnight").click(); }

  // Compass letters on the horizon, and star/constellation labels hidden by terrain
  scene.postRender.addEventListener(() => {
    compassLayer.style.display = ground && ground.obs ? "" : "none";
    if (!ground || !ground.obs) return;
    const { frame, pos } = ground.obs;
    const dirs = [frame.north, frame.east, Cesium.Cartesian3.negate(frame.north, new Cesium.Cartesian3()), Cesium.Cartesian3.negate(frame.east, new Cesium.Cartesian3())];
    dirs.forEach((d, i) => {
      const w = Cesium.Cartesian3.add(pos, Cesium.Cartesian3.multiplyByScalar(d, 1e6, new Cesium.Cartesian3()), new Cesium.Cartesian3());
      const win = Cesium.SceneTransforms.worldToWindowCoordinates(scene, w, scratch);
      const inFront = Cesium.Cartesian3.dot(d, viewer.camera.directionWC) > 0;
      compassEls[i].style.display = win && inFront ? "block" : "none";
      if (win) compassEls[i].style.transform = `translate(${win.x - 8}px, ${win.y + 6}px)`;
    });
  });

  // Look around by dragging; wheel or pinch zooms the field of view
  let dragging = null;
  const groundHandler = new Cesium.ScreenSpaceEventHandler(scene.canvas);
  groundHandler.setInputAction((e) => { if (ground) dragging = { x: e.position.x, y: e.position.y }; }, Cesium.ScreenSpaceEventType.LEFT_DOWN);
  groundHandler.setInputAction(() => { dragging = null; }, Cesium.ScreenSpaceEventType.LEFT_UP);
  groundHandler.setInputAction((e) => {
    if (!ground || !dragging) return;
    const fov = viewer.camera.frustum.fov || 1;
    const k = fov / scene.canvas.clientHeight;
    ground.heading -= (e.endPosition.x - dragging.x) * k;
    ground.pitch = Math.max(-0.5, Math.min(Math.PI / 2 - 0.01, ground.pitch + (e.endPosition.y - dragging.y) * k));
    dragging = { x: e.endPosition.x, y: e.endPosition.y };
    viewer.camera.setView({ destination: ground.obs.pos, orientation: { heading: ground.heading - ground.obs.azShift, pitch: ground.pitch, roll: 0 } });
    scene.requestRender();
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
  groundHandler.setInputAction((delta) => {
    if (!ground) return;
    const f = viewer.camera.frustum;
    f.fov = Math.max(Cesium.Math.toRadians(15), Math.min(Cesium.Math.toRadians(110), f.fov * (delta > 0 ? 0.9 : 1.1)));
    scene.requestRender();
  }, Cesium.ScreenSpaceEventType.WHEEL);

  function enterGround(todayLat, todayLon) {
    if (!ground) {
      ground = {
        saved: {
          view: { destination: Cesium.Cartesian3.clone(viewer.camera.positionWC), orientation: { direction: Cesium.Cartesian3.clone(viewer.camera.directionWC), up: Cesium.Cartesian3.clone(viewer.camera.upWC) } },
          exaggeration, fov: viewer.camera.frustum.fov,
          lines: magToggle.checked, mpoles: magPoleToggle.checked, tracks: ui.tracks.checked,
        },
      };
    }
    ground.p0 = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(todayLon, todayLat, 0), new Cesium.Cartesian3());
    ground.todayLat = todayLat; ground.todayLon = todayLon;
    ground.heading = 0; ground.pitch = Cesium.Math.toRadians(12);
    ground.profileKey = null;
    document.body.classList.add("ground-mode");
    groundEl.hidden = false;
    info.hidden = true;
    scene.screenSpaceCameraController.enableInputs = false;
    if (scene.skyAtmosphere) scene.skyAtmosphere.show = false; // the sky colour comes from our Sun instead
    viewer.camera.frustum.fov = Cesium.Math.toRadians(75);
    magToggle.checked = false; magPoleToggle.checked = false; ui.tracks.checked = false;
    updateMagnetic(true); drawTracks(); updateOutlines();
    if (exaggeration !== 1) { exaggeration = 1; ui.relief.value = "1"; ui.reliefValue.textContent = "1×"; updateBackdrop(); }
    refresh();
    placeObserver();
    saveStateSoon();
  }
  function exitGround() {
    if (!ground) return;
    const s = ground.saved;
    ground = null;
    document.body.classList.remove("ground-mode");
    groundEl.hidden = true;
    scene.screenSpaceCameraController.enableInputs = true;
    if (scene.skyAtmosphere) scene.skyAtmosphere.show = true;
    scene.backgroundColor = Cesium.Color.BLACK;
    skyPoints.show = true;
    if (sunPrim) { magPoints.remove(sunPrim); sunPrim = null; }
    viewer.camera.frustum.fov = s.fov;
    magToggle.checked = s.lines; magPoleToggle.checked = s.mpoles; ui.tracks.checked = s.tracks;
    exaggeration = s.exaggeration; ui.relief.value = String(exaggeration); ui.reliefValue.textContent = `${exaggeration}×`;
    updateBackdrop();
    viewer.camera.setView(s.view);
    updateMagnetic(true);
    updateSky();
    updateOutlines();
    refresh();
    saveStateSoon();
  }
  $("ground-exit").addEventListener("click", exitGround);
  groundHour.addEventListener("input", () => {
    skyHourOffset = Number(groundHour.value);
    groundHourLabel.textContent = skyHourOffset === 0 ? "now" : `${skyHourOffset > 0 ? "+" : ""}${skyHourOffset} h`;
    updateSky();
  });
  $("ground-midnight").addEventListener("click", () => {
    if (!ground || ground.lst === undefined) return;
    let delta = ((((24 - ground.lst) % 24) + 36) % 24) - 12; // hours to the nearest local midnight
    skyHourOffset = Math.max(-24, Math.min(24, Math.round((skyHourOffset + delta) * 4) / 4));
    groundHour.value = String(skyHourOffset);
    groundHourLabel.textContent = `${skyHourOffset > 0 ? "+" : ""}${skyHourOffset} h`;
    updateSky();
  });

  // ---------- Slider and play ----------
  let pending = null;
  ui.slider.addEventListener("input", () => {
    const t = toTime(Number(ui.slider.value));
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
    const pos = toPos(time) + (scale === "near" ? 5 : PLAY_SPEED) * dt;
    if (pos >= sliderMax()) { setTime(tMin()); ui.slider.value = String(sliderMax()); return stopPlaying(); }
    const t = toTime(pos);
    ui.slider.value = String(pos);
    setTime(t);
    requestAnimationFrame(playFrame);
  }
  ui.play.addEventListener("click", () => {
    if (playing) return stopPlaying();
    if (toPos(time) >= sliderMax() - 0.5) setTime(tMax());
    playing = true;
    ui.play.textContent = "❚❚";
    ui.play.setAttribute("aria-label", "Pause");
    lastFrame = performance.now();
    requestAnimationFrame(playFrame);
  });

  // ---------- Layer controls ----------
  document.querySelectorAll(".segmented button[data-mode]").forEach((btn) =>
    btn.addEventListener("click", () => {
      mode = btn.dataset.mode;
      document.querySelectorAll(".segmented button[data-mode]").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-pressed", String(b === btn));
      });
      updateBackdrop();
      refresh();
      saveStateSoon();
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
    ensureTracks();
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
      const stats = document.createElement("div");
      stats.className = "stats";
      stats.id = `stats-${cid}`;
      li.append(color, name, fly, rm, stats);
      ui.selectedList.appendChild(li);
    }
    ui.hint.style.display = selected.size ? "none" : "";
    updateStats();
    saveStateSoon();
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
  // Click anywhere: what was at this spot at this time?
  const info = $("info"), infoBody = $("info-body");
  let lastSpot = null; // the last crust tapped (today's lat/lon), for "here" in the Ask box
  $("info-close").addEventListener("click", () => (info.hidden = true));
  function elevAt(data, lon, lat) {
    const x = Math.round((((lon + 180) % 360 + 360) % 360) / T.resolutionDegrees);
    const y = Math.round((T.north - lat) / T.resolutionDegrees);
    return data.elev[Math.min(T.height - 1, Math.max(0, y)) * T.width + Math.min(T.width - 1, Math.max(0, x))];
  }
  function whenText(t) {
    if (scale === "near" || Math.abs(t) < 0.1) {
      const y = Math.round((t * 1e6) / 100) * 100;
      if (Math.abs(y) < 50) return "today";
      return y > 0 ? `${yearsFmt(y)} years ago (${calendar(y)})` : `${yearsFmt(-y)} years from now (${calendar(y)})`;
    }
    const r = Math.round(t * 2) / 2;
    if (Math.abs(r) < 0.25) return "today";
    return r > 0 ? `${r} million years ago` : `${-r} million years from now`;
  }
  new Cesium.ScreenSpaceEventHandler(scene.canvas).setInputAction((click) => {
    if (suppressClick) { suppressClick = false; return; } // that was a long-press for the menu
    if (!shown || !scene.pickPositionSupported) return;
    const picked = scene.pick(click.position);
    const id = picked && typeof picked.id === "string" ? picked.id : "";
    if (!id.startsWith("crust|") && id !== "seam" && id !== "newfloor") { info.hidden = true; return; }
    info.dataset.t = String(time);
    $("today-card").hidden = true;
    if (id === "newfloor") {
      infoBody.innerHTML = `<h3>New sea floor</h3><p class="muted">${whenText(time)[0].toUpperCase() + whenText(time).slice(1)}</p><p>Two plates are pulling apart here, and hot rock from the mantle rises into the gap to make new ocean floor.</p>`;
      info.hidden = false;
      return;
    }
    const pos = scene.pickPosition(click.position);
    if (!pos) return;
    const deg = Cesium.Math.toDegrees;
    const step = shown.step;
    const nowC = Cesium.Cartographic.fromCartesian(pos);
    if (id === "seam") {
      infoBody.innerHTML = `<h3>Plate boundary</h3><p>Here two plates meet ${whenText(time)}. Where they pull apart, new sea floor forms; where they push together, crust is squeezed, folded or pulled down into the mantle.</p>`;
      info.hidden = false;
      return;
    }
    const pi = Number(id.split("|")[1]);
    // Back to the keyframe map, and back to today's position
    const inv = Cesium.Matrix4.inverseTransformation(plateMatrix(shown.rot, pi, time, step.time, new Cesium.Matrix4()), new Cesium.Matrix4());
    const keyC = Cesium.Cartographic.fromCartesian(Cesium.Matrix4.multiplyByPoint(inv, pos, new Cesium.Cartesian3()));
    const toToday = Cesium.Matrix4.inverseTransformation(plateMatrix(shown.rot, pi, time, null, new Cesium.Matrix4()), new Cesium.Matrix4());
    const todayC = Cesium.Cartographic.fromCartesian(Cesium.Matrix4.multiplyByPoint(toToday, pos, new Cesium.Cartesian3()));
    // Local plate 0 is crust that has no plate today: sea floor (or a sliver of plate)
    // that has since sunk into the mantle, or in the future, sea floor not yet made.
    const vanished = pi === 0;
    const clickedAt = time;
    loadData(step).then((data) => {
      if (time !== clickedAt) return; // the slider moved on while the data loaded
      const klon = deg(keyC.longitude), klat = deg(keyC.latitude);
      const e = elevAt(data, klon, klat) - seaLevelAt(time);
      const cid = countryAt(data, klon, klat);
      const name = cid ? countryName[cid] || cid : null;
      const moved = distanceKm(deg(nowC.longitude), deg(nowC.latitude), deg(todayC.longitude), deg(todayC.latitude));
      const ground = e < 0 ? `Sea floor, about ${fmt(Math.round(-e / 100) * 100)} m deep` : `Land, about ${fmt(Math.round(e / 100) * 100)} m above sea level`;
      const lat = deg(todayC.latitude), lon = deg(todayC.longitude);
      if (!vanished) lastSpot = { lat, lon, title: name ? `this spot in today's ${name}` : "the spot you tapped" };
      const where = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`;
      const title = name ? `Part of today's ${name}` : vanished ? (time > 0 ? "Lost crust" : "Future sea floor") : e < 0 ? "Ocean" : "Land";
      const movedText = vanished
        ? (time > 0
          ? "<p>This crust no longer exists. It has since been pulled down into the mantle at a subduction zone, so it has no place on today's map.</p>"
          : "<p>This sea floor doesn't exist yet. In this projection it forms between plates that are moving apart.</p>")
        : Math.abs(time) < 0.25 ? "" : time > 0
        ? `<p>This crust has since moved <strong>${fmt(moved)} km</strong> to reach where it is today (${where}).</p>`
        : `<p>In this projection it will have moved <strong>${fmt(moved)} km</strong> from where it is today (${where}).</p>`;
      infoBody.innerHTML = `<h3>${title}</h3><p class="muted">${whenText(time)[0].toUpperCase() + whenText(time).slice(1)}</p><p>${ground}.</p>${movedText}`;
      const stand = document.createElement("button");
      stand.className = "action";
      stand.textContent = "Stand here and look at the sky";
      stand.addEventListener("click", () => enterGround(lat, lon));
      if (!vanished) infoBody.appendChild(stand);
      if (cid) {
        const btn = document.createElement("button");
        btn.className = "action";
        btn.textContent = selected.has(cid) ? `Remove ${name}` : `Highlight ${name}`;
        btn.addEventListener("click", () => { (selected.has(cid) ? removeCountry : addCountry)(cid); info.hidden = true; });
        infoBody.appendChild(btn);
      }
      info.hidden = false;
    });
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // ---------- Shareable state in the URL ----------
  let saveTimer = null;
  function saveStateSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveState, 400);
  }
  function saveState() {
    const q = new URLSearchParams();
    if (ground) { q.set("g", `${ground.todayLat.toFixed(3)},${ground.todayLon.toFixed(3)}`); if (skyHourOffset) q.set("gh", String(skyHourOffset)); }
    if (scale === "near") { q.set("ts", "near"); q.set("y", String(Math.round(time * 1e6))); }
    else q.set("t", String(Math.round(time * 2) / 2));
    if (selected.size) q.set("c", [...selected].map(([id, css]) => `${id}~${css.slice(1)}`).join(","));
    if (mode !== "both") q.set("m", mode);
    if (exaggeration !== 20) q.set("x", String(exaggeration));
    if (!ui.borders.checked) q.set("nb", "1");
    if (!ui.boundaries.checked) q.set("np", "1");
    if ($("toggle-magnetic").checked) q.set("ml", "1"); // field lines are off unless asked for
    if ($("toggle-magpoles").checked) q.set("mp", "1");
    if ($("toggle-truepoles").checked) q.set("tp", "1");
    if (outlineToggle.checked) q.set("oc", "1");
    if (home) { const c = cityData.cities[home.index]; q.set("h", `${c[3]},${c[4]}`); }
    if (!$("toggle-sky").checked) q.set("ns", "1");
    const c = viewer.camera.positionCartographic;
    if (c) q.set("v", [Cesium.Math.toDegrees(c.longitude).toFixed(2), Cesium.Math.toDegrees(c.latitude).toFixed(2), Math.round(c.height / 1000), Math.round(Cesium.Math.toDegrees(viewer.camera.heading)), Math.round(Cesium.Math.toDegrees(viewer.camera.pitch))].join(","));
    history.replaceState(null, "", `${location.pathname}?${q}`);
  }
  viewer.camera.moveEnd.addEventListener(saveStateSoon);
  function loadState() {
    const q = new URLSearchParams(location.search);
    const legacy = q.get("countries");
    const list = q.get("c") || legacy;
    if (list) for (const part of list.split(",")) {
      const [id, hex] = part.split("~");
      if (countryName[id]) selected.set(id, hex && /^[0-9a-f]{6}$/i.test(hex) ? `#${hex}` : PALETTE[selected.size % PALETTE.length]);
    }
    if (["both", "crust", "ocean"].includes(q.get("m"))) {
      mode = q.get("m");
      document.querySelectorAll(".segmented button[data-mode]").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === mode);
        b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
      });
    }
    const x = Number(q.get("x"));
    if (x >= 1 && x <= 40) { exaggeration = x; ui.relief.value = String(x); ui.reliefValue.textContent = `${x}×`; }
    if (q.get("nb")) ui.borders.checked = false;
    if (q.get("ml")) $("toggle-magnetic").checked = true;
    if (q.get("mp")) $("toggle-magpoles").checked = true;
    if (q.get("tp")) $("toggle-truepoles").checked = true;
    if (q.get("oc")) outlineToggle.checked = true;
    const h = (q.get("h") || "").split(",").map(Number);
    if (h.length === 2 && h.every(Number.isFinite)) pendingHome = h;
    if (q.get("ns")) $("toggle-sky").checked = false;
    if (q.get("np")) { ui.boundaries.checked = false; ui.legend.style.display = "none"; }
    const v = (q.get("v") || "").split(",").map(Number);
    if (v.length === 5 && v.every(Number.isFinite)) {
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(v[0], v[1], v[2] * 1000),
        orientation: { heading: Cesium.Math.toRadians(v[3]), pitch: Cesium.Math.toRadians(v[4]), roll: 0 },
      });
    }
    const g = (q.get("g") || "").split(",").map(Number);
    if (g.length === 2 && g.every(Number.isFinite)) pendingGround = g;
    const gh = Number(q.get("gh"));
    if (Number.isFinite(gh) && gh) { skyHourOffset = Math.max(-24, Math.min(24, gh)); }
    if (q.get("ts") === "near") {
      setScale("near", false);
      const y = Number(q.get("y"));
      return Number.isFinite(y) ? y / 1e6 : 0;
    }
    const t = Number(q.get("t"));
    return q.has("t") && Number.isFinite(t) ? t : 0;
  }

  // ---------- Menu: ⋯ button, right-click or long-press on the globe ----------
  const menu = $("menu"), menuBtn = $("menu-btn");
  const touchDevice = matchMedia("(pointer: coarse)").matches;
  $("menu-tip").textContent = touchDevice ? "Tip: press and hold the globe for this menu" : "Tip: right-click the globe for this menu";
  let suppressClick = false;
  function openMenu(x, y) {
    menu.hidden = false;
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - w - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - h - 8))}px`;
    menuBtn.setAttribute("aria-expanded", "true");
    menu.querySelector("button").focus({ preventScroll: true });
  }
  function closeMenu() {
    if (menu.hidden) return;
    menu.hidden = true;
    menuBtn.setAttribute("aria-expanded", "false");
  }
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!menu.hidden) { closeMenu(); return; }
    const r = menuBtn.getBoundingClientRect();
    menu.hidden = false;
    openMenu(r.left, r.top - menu.offsetHeight - 6);
  });
  menu.addEventListener("click", (e) => { if (e.target.closest("button")) closeMenu(); });
  document.addEventListener("pointerdown", (e) => { if (!menu.contains(e.target) && e.target !== menuBtn) closeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
  scene.canvas.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!ground) openMenu(e.clientX, e.clientY); });
  // Long-press: hold still for half a second
  let pressTimer = null, pressAt = null;
  scene.canvas.addEventListener("pointerdown", (e) => {
    suppressClick = false;
    if (e.pointerType === "mouse" || ground) return;
    pressAt = [e.clientX, e.clientY];
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      suppressClick = true;
      if (navigator.vibrate) navigator.vibrate(15);
      openMenu(pressAt[0], pressAt[1]);
    }, 550);
  });
  scene.canvas.addEventListener("pointermove", (e) => {
    if (pressAt && Math.hypot(e.clientX - pressAt[0], e.clientY - pressAt[1]) > 10) { clearTimeout(pressTimer); pressAt = null; }
  });
  for (const ev of ["pointerup", "pointercancel"]) scene.canvas.addEventListener(ev, () => { clearTimeout(pressTimer); pressAt = null; });

  $("share-btn").addEventListener("click", async () => {
    saveState();
    if (navigator.share && touchDevice) {
      try { await navigator.share({ title: "Earth Timescaped", url: location.href }); return; } catch (e) { if (e.name === "AbortError") return; }
    }
    try {
      await navigator.clipboard.writeText(location.href);
      toast("Link copied. It opens at this time, view and countries.");
    } catch {
      prompt("Copy this link:", location.href);
    }
  });

  // ---------- Save image ----------
  $("save-btn").addEventListener("click", () => {
    const once = () => {
      scene.postRender.removeEventListener(once);
      const src = scene.canvas;
      const c = document.createElement("canvas");
      c.width = src.width; c.height = src.height;
      const ctx = c.getContext("2d");
      ctx.drawImage(src, 0, 0);
      const s = Math.max(1, src.width / 1400);
      ctx.font = `600 ${22 * s}px system-ui, sans-serif`;
      ctx.fillStyle = "#fff";
      ctx.shadowColor = "#000"; ctx.shadowBlur = 6 * s;
      const when = whenText(time);
      ctx.fillText(`Earth Timescaped · ${when[0].toUpperCase() + when.slice(1)}`, 24 * s, src.height - 60 * s);
      ctx.font = `${14 * s}px system-ui, sans-serif`;
      let x = 24 * s;
      for (const [cid, css] of selected) {
        ctx.fillStyle = css; ctx.fillRect(x, src.height - 40 * s, 12 * s, 12 * s);
        ctx.fillStyle = "#fff"; const label = countryName[cid] || cid;
        ctx.fillText(label, x + 18 * s, src.height - 29 * s);
        x += ctx.measureText(label).width + 40 * s;
      }
      ctx.font = `${11 * s}px system-ui, sans-serif`;
      ctx.fillStyle = "rgba(255,255,255,0.7)";
      ctx.fillText("Plates: Müller et al. 2022 · Elevation: Scotese & Wright 2018 · Borders: Natural Earth", 24 * s, src.height - 10 * s);
      c.toBlob((blob) => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `earth-timescaped-${Math.round(time * 2) / 2}Ma.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      });
    };
    scene.postRender.addEventListener(once);
    scene.requestRender();
  });

  // ---------- Phone layout: fold the side panel away ----------
  const panelToggle = $("panel-toggle");
  panelToggle.addEventListener("click", () => {
    const open = document.body.classList.toggle("panel-open");
    panelToggle.setAttribute("aria-expanded", String(open));
  });

  function closePanel() {
    document.body.classList.remove("panel-open");
    panelToggle.setAttribute("aria-expanded", "false");
  }

  // ---------- Your own view: hide menus, pick which panels show, save views ----------
  // "Clean view" hides every menu and panel, leaving the globe, a small time bar and one
  // button to bring them back. "Customize view" picks panels one by one and keeps the choice
  // on this device; saved views are share links kept in this browser.
  const VIEW_PARTS = [
    ["title", "Title and home search"], ["controls", "Layers & countries panel"], ["timeline", "Timeline"],
  ];
  const miniEl = $("mini-time"), miniLabel = $("mini-label"), miniDot = $("mini-dot");
  let hiddenParts = new Set();
  try { hiddenParts = new Set(JSON.parse(localStorage.getItem("et-hide") || "[]")); } catch (e) { /* private mode */ }
  function applyParts() {
    for (const [k] of VIEW_PARTS) document.body.classList.toggle(`hide-${k}`, hiddenParts.has(k));
    updateMiniTime();
  }
  function updateMiniTime() {
    if (!miniEl) return;
    const b = document.body.classList;
    const show = (b.contains("tour-mode") || b.contains("clean-view") || b.contains("hide-timeline")) && !b.contains("ground-mode");
    miniEl.hidden = !show;
    if (!show) return;
    miniLabel.innerHTML = describe(time);
    miniDot.style.left = `${(100 * Number(ui.slider.value)) / sliderMax()}%`;
  }
  function setCleanView(on) {
    document.body.classList.toggle("clean-view", on);
    if (on) { closePanel(); closeMenu(); info.hidden = true; }
    updateMiniTime();
    scene.requestRender();
  }
  $("show-ui").addEventListener("click", () => setCleanView(false));
  $("menu-clean").addEventListener("click", () => setCleanView(true));
  document.addEventListener("keydown", (e) => {
    if (/input|textarea|select/i.test(document.activeElement.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "h" || e.key === "H") setCleanView(!document.body.classList.contains("clean-view"));
  });
  // Customize dialog
  const viewDlg = $("customize"), partsEl = $("view-parts"), savedEl = $("saved-views");
  let savedViews = [];
  try { savedViews = JSON.parse(localStorage.getItem("et-views") || "[]"); } catch (e) { /* private mode */ }
  function storeViews() { try { localStorage.setItem("et-views", JSON.stringify(savedViews)); } catch (e) { /* ignore */ } }
  function renderSavedViews() {
    savedEl.innerHTML = "";
    if (!savedViews.length) { savedEl.innerHTML = '<li class="muted">No saved views yet.</li>'; return; }
    savedViews.forEach((v, i) => {
      const li = document.createElement("li");
      const go = document.createElement("button"); go.type = "button"; go.className = "view-open"; go.textContent = v.name;
      go.addEventListener("click", () => { location.href = v.url; });
      const del = document.createElement("button"); del.type = "button"; del.className = "view-del"; del.textContent = "✕"; del.setAttribute("aria-label", `Delete ${v.name}`);
      del.addEventListener("click", () => { savedViews.splice(i, 1); storeViews(); renderSavedViews(); });
      li.append(go, del);
      savedEl.appendChild(li);
    });
  }
  function openCustomize() {
    closeMenu();
    partsEl.innerHTML = "";
    for (const [k, label] of VIEW_PARTS) {
      const l = document.createElement("label"); l.className = "check";
      const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = !hiddenParts.has(k);
      cb.addEventListener("change", () => {
        if (cb.checked) hiddenParts.delete(k); else hiddenParts.add(k);
        try { localStorage.setItem("et-hide", JSON.stringify([...hiddenParts])); } catch (e) { /* ignore */ }
        applyParts();
      });
      l.append(cb, document.createTextNode(" " + label));
      partsEl.appendChild(l);
    }
    $("view-name").value = "";
    renderSavedViews();
    viewDlg.showModal();
  }
  $("menu-customize").addEventListener("click", openCustomize);
  $("view-save").addEventListener("click", () => {
    saveState();
    const name = $("view-name").value.trim() || `${whenText(time)[0].toUpperCase() + whenText(time).slice(1)}`;
    savedViews.unshift({ name: name.slice(0, 60), url: location.href });
    savedViews = savedViews.slice(0, 20);
    storeViews(); renderSavedViews();
    $("view-name").value = "";
    toast("View saved on this device");
  });
  applyParts();

  // ---------- Timescale switch ----------
  const scaleButtons = document.querySelectorAll("#scale-switch button");
  function setScale(next, apply = true) {
    if (next === scale) return;
    scale = next;
    scaleButtons.forEach((b) => {
      b.classList.toggle("active", b.dataset.scale === scale);
      b.setAttribute("aria-pressed", String(b.dataset.scale === scale));
    });
    document.body.classList.toggle("near-scale", scale === "near");
    if (apply) {
      stopPlaying();
      time = 0; // both scales start from today
    }
    drawTicks();
    drawEventMarks();
    updateOutlines();
    if (magnetic) drawPolarityStrip();
    if (apply) { refresh(); saveStateSoon(); }
  }
  scaleButtons.forEach((b) => b.addEventListener("click", () => setScale(b.dataset.scale)));

  // ---------- Spin the globe ----------
  // Turns the globe steadily left or right about its axis until stopped. Pauses while a
  // finger or mouse is on the globe so it doesn't fight a drag.
  const SPIN_RATE = (2 * Math.PI) / 45; // one turn in 45 s
  const spinLeft = $("spin-left"), spinRight = $("spin-right");
  let spinDir = 0, spinLast = null, spinHeld = false;
  function spinFrame(ts) {
    if (!spinDir) { spinLast = null; return; }
    if (spinLast !== null && !spinHeld && !ground) {
      const dt = Math.min(0.1, (ts - spinLast) / 1000);
      viewer.camera.rotate(Cesium.Cartesian3.UNIT_Z, spinDir * dt * SPIN_RATE); // right = the way Earth really turns
      scene.requestRender();
    }
    spinLast = ts;
    requestAnimationFrame(spinFrame);
  }
  function setSpin(dir) {
    const start = !spinDir && dir;
    spinDir = dir;
    spinLeft.classList.toggle("active", dir === -1);
    spinRight.classList.toggle("active", dir === 1);
    spinLeft.setAttribute("aria-pressed", String(dir === -1));
    spinRight.setAttribute("aria-pressed", String(dir === 1));
    if (start) requestAnimationFrame(spinFrame);
    if (!dir) saveStateSoon();
  }
  spinLeft.addEventListener("click", () => setSpin(spinDir === -1 ? 0 : -1));
  spinRight.addEventListener("click", () => setSpin(spinDir === 1 ? 0 : 1));
  scene.canvas.addEventListener("pointerdown", () => (spinHeld = true));
  window.addEventListener("pointerup", () => (spinHeld = false));
  window.addEventListener("pointercancel", () => (spinHeld = false));

  // ---------- About ----------
  $("about-btn").addEventListener("click", () => $("about").showModal());

  // Phones: keep the buttons and cards just above the timeline as its height changes
  const timelineEl = $("timeline");
  new ResizeObserver(() => document.body.style.setProperty("--tl-h", `${timelineEl.offsetHeight + 8}px`)).observe(timelineEl);
  new ResizeObserver(() => document.body.style.setProperty("--title-h", `${$("title").offsetHeight}px`)).observe($("title"));
  if (window.innerWidth <= 720) $("home-search").placeholder = "Your city…";

  // ---------- Where was my home? ----------
  // A city (or the user's own location) carried through time on its plate. cities.json has
  // each city's plate and that plate's rotation at every keyframe (present day -> then).
  let cityData = null, cityLoad = null, home = null, pendingHome = null;
  const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  function loadCities() {
    if (!cityLoad) {
      cityLoad = fetch("data/cities.json").then((r) => r.json()).then((d) => {
        d.key = d.cities.map((c) => fold(c[0]));
        d.unit = d.cities.map((c) => Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(c[4], c[3], 0), new Cesium.Cartesian3()));
        cityData = d;
        return d;
      });
      cityLoad.catch(() => (cityLoad = null));
    }
    return cityLoad;
  }
  const hq0 = new Cesium.Quaternion(), hq1 = new Cesium.Quaternion(), hq = new Cesium.Quaternion(), hm = new Cesium.Matrix3();
  // Unit vector of a present-day point on `plate` at time t (as drawn on the globe)
  function movedUnit(plate, unit, t, result = new Cesium.Cartesian3()) {
    const T = cityData.times, R = cityData.rot[plate]; // times: oldest first
    let i = 0;
    while (i < T.length - 2 && T[i + 1] >= t) i++;
    const u = T[i] === T[i + 1] ? 0 : Math.min(1, Math.max(0, (T[i] - t) / (T[i] - T[i + 1])));
    Cesium.Quaternion.unpack(R[i], 0, hq0);
    Cesium.Quaternion.unpack(R[i + 1], 0, hq1);
    if (Cesium.Quaternion.dot(hq0, hq1) < 0) Cesium.Quaternion.negate(hq1, hq1);
    Cesium.Quaternion.slerp(hq0, hq1, u, hq);
    Cesium.Matrix3.fromQuaternion(hq, hm);
    return Cesium.Matrix3.multiplyByVector(hm, unit, result);
  }
  const unitToDeg = (v) => { const c = Cesium.Cartographic.fromCartesian(Cesium.Cartesian3.multiplyByScalar(v, 6378137, new Cesium.Cartesian3())); return [Cesium.Math.toDegrees(c.latitude), Cesium.Math.toDegrees(c.longitude)]; };
  // Nearest city today to a unit vector (great-circle), skipping one index
  function nearestCity(v, skip = -1) {
    let best = -1, bd = -2;
    for (let i = 0; i < cityData.unit.length; i++) {
      if (i === skip) continue;
      const d = Cesium.Cartesian3.dot(v, cityData.unit[i]);
      if (d > bd) { bd = d; best = i; }
    }
    return { index: best, km: Math.acos(Math.min(1, bd)) * 6371 };
  }
  // A present-day lat/lon carried on the plate of its nearest city
  function placeOf(lat, lon) {
    const unit = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(lon, lat, 0), new Cesium.Cartesian3());
    const n = nearestCity(unit);
    return { unit, plate: cityData.cities[n.index][6] };
  }
  function paleoLatitude(v, t) {
    const [plat, plon] = poleAt(Math.max(0, t));
    const pole = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(plon, plat, 0), new Cesium.Cartesian3());
    return 90 - Cesium.Math.toDegrees(Math.acos(Math.max(-1, Math.min(1, Cesium.Cartesian3.dot(v, pole)))));
  }
  function band(lat) {
    const a = Math.abs(lat), side = lat >= 0 ? "north" : "south";
    if (a < 5) return "right on the equator";
    if (a < 23.5) return "in the tropics";
    if (a < 35) return "in the subtropics";
    if (a < 55) return "in the mid-latitudes";
    if (a < 66.5) return `in the cold far ${side}`;
    return `inside the ${side === "north" ? "Arctic" : "Antarctic"} Circle`;
  }
  const degText = (lat) => `${Math.abs(lat).toFixed(0)}°${lat >= 0 ? "N" : "S"}`;
  function homeSentence(t) {
    const c = cityData.cities[home.index];
    const v = movedUnit(home.plate, home.unit, t);
    const plat = paleoLatitude(v, t);
    const today = Math.abs(t) < 1e-4;
    const verb = t < 0 ? "will be" : "was";
    const near = nearestCity(v, home.index);
    const n = cityData.cities[near.index];
    const nearText = near.km < 400 ? `close to where ${n[0]} (${n[2]}) is today`
      : `about ${fmt(Math.round(near.km / 100) * 100)} km from where ${n[0]} (${n[2]}) is today`;
    const moved = Math.acos(Math.max(-1, Math.min(1, Cesium.Cartesian3.dot(v, home.unit)))) * 6371;
    const when = whenText(t);
    if (today) return `<h3>${c[0]}</h3><p class="muted">${[c[1], c[2]].filter(Boolean).join(", ")}</p><p>Today ${c[0]} is at ${degText(c[3])}, ${band(c[3])}. Press play to see where it has been, or drag the timeline.</p>`;
    const head = `${when[0].toUpperCase() + when.slice(1)}, ${c[0]} ${verb} at about <b>${degText(plat)}</b>, ${band(plat)}, ${nearText}.`;
    const tail = t > 0 ? ` Since then it has travelled about <b>${fmt(Math.round(moved / 100) * 100)} km</b>.` : ` That's about ${fmt(Math.round(moved / 100) * 100)} km from where it is now.`;
    return `<h3>${c[0]}</h3><p class="muted">${[c[1], c[2]].filter(Boolean).join(", ")}</p><p>${head}${tail}</p>`;
  }
  // One line for the card while the journey plays
  function homeCompact(t) {
    const c = cityData.cities[home.index];
    const plat = paleoLatitude(movedUnit(home.plate, home.unit, t), t);
    return `<p class="compact"><b>${c[0]}</b> · ${degText(plat)}, ${band(plat)}</p>`;
  }
  const homePoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const homeLines = scene.primitives.add(new Cesium.PolylineCollection());
  const homeLabel = $("home-label"), homeCard = $("home-card"), homeText = $("home-text");
  let homePoint = null, homeKey = "";
  function homePosition(t) {
    const v = movedUnit(home.plate, home.unit, t);
    return Cesium.Cartesian3.multiplyByScalar(v, 6378137 + trackLift(), new Cesium.Cartesian3());
  }
  function drawHomePath() {
    homeLines.removeAll();
    if (!home || scale === "near") return;
    const pts = [];
    for (let k = 0; k <= 300; k++) { const t = tMax() + (tMin() - tMax()) * (k / 300); pts.push(homePosition(t)); }
    addArrowPath(homeLines, pts, trackColor(0));
  }
  function updateHome() {
    if (!home || !cityData) return;
    const pos = homePosition(time);
    if (!homePoint) homePoint = homePoints.add({ position: pos, pixelSize: 12, color: Cesium.Color.fromCssColorString("#f2b84b"), outlineColor: Cesium.Color.WHITE, outlineWidth: 2.5 });
    homePoint.position = pos;
    const key = `${scale}|${exaggeration}`;
    if (key !== homeKey) { homeKey = key; drawHomePath(); }
    if (!homeCard.hidden) homeText.innerHTML = homeCard.classList.contains("playing") ? homeCompact(time) : homeSentence(time);
    scene.requestRender();
  }
  scene.postRender.addEventListener(() => {
    if (!home || !homePoint || ground) { homeLabel.hidden = true; return; }
    const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, viewer.camera.positionWC);
    const win = Cesium.SceneTransforms.worldToWindowCoordinates(scene, homePoint.position, new Cesium.Cartesian2());
    const visible = win && occluder.isPointVisible(homePoint.position);
    homeLabel.hidden = !visible;
    if (visible) homeLabel.style.transform = `translate(${win.x + 10}px, ${win.y - 26}px)`;
  });
  function hideCards(except) {
    for (const el of [$("today-card"), homeCard, $("tour")]) if (el !== except) el.hidden = true;
  }
  function setHome(index, { fly = true } = {}) {
    const c = cityData.cities[index];
    home = { index, plate: c[6], unit: cityData.unit[index] };
    document.body.classList.add("has-home");
    stopJourney();
    $("home-play").textContent = "▶ Play the journey";
    homeLabel.textContent = c[0];
    homeKey = "";
    if (homePoint) { homePoints.remove(homePoint); homePoint = null; }
    hideCards(homeCard);
    homeCard.hidden = false;
    info.hidden = true;
    updateHome();
    if (fly) {
      const [lat, lon] = unitToDeg(movedUnit(home.plate, home.unit, time));
      const h = Math.max(9000000, viewer.camera.positionCartographic.height);
      viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, Math.min(h, 16000000)), duration: 1.5 });
    }
    saveStateSoon();
  }
  function clearHome() {
    home = null; stopJourney();
    homeLines.removeAll(); homePoints.removeAll(); homePoint = null; homeLabel.hidden = true;
    homeCard.hidden = true;
    saveStateSoon();
    scene.requestRender();
  }
  $("home-close").addEventListener("click", clearHome);
  $("home-stand").addEventListener("click", () => { const c = cityData.cities[home.index]; enterGround(c[3], c[4]); });

  // Search box
  const homeSearch = $("home-search"), homeResults = $("home-results");
  let homeMatches = [], homeActive = -1;
  function renderHomeResults() {
    homeResults.innerHTML = "";
    homeMatches.forEach((i, k) => {
      const c = cityData.cities[i];
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(k === homeActive));
      li.innerHTML = `${c[0]}<small>${[c[1], c[2]].filter(Boolean).join(", ")}</small>`;
      li.addEventListener("mousedown", (e) => { e.preventDefault(); chooseHome(i); });
      homeResults.appendChild(li);
    });
    homeResults.style.display = homeMatches.length ? "block" : "none";
  }
  // Picking a city from the title starts its journey right away: the moment the site is for
  function chooseHome(i) {
    homeSearch.value = ""; homeMatches = []; renderHomeResults(); homeSearch.blur();
    setHome(i);
    setTimeout(() => { if (home && home.index === i && !journey && !ground && !tour) $("home-play").click(); }, 1700);
  }
  document.querySelectorAll("#hero-phone .hero-own").forEach((b) => b.addEventListener("click", () => homeSearch.focus()));
  document.querySelectorAll(".quick button[data-city]").forEach((b) => b.addEventListener("click", async () => {
    await loadCities();
    const i = cityData.key.indexOf(fold(b.dataset.city));
    if (i >= 0) chooseHome(i);
  }));
  homeSearch.addEventListener("focus", () => loadCities());
  homeSearch.addEventListener("input", async () => {
    const q = fold(homeSearch.value.trim());
    if (!q) { homeMatches = []; renderHomeResults(); return; }
    await loadCities();
    const starts = [], contains = [];
    cityData.key.forEach((k, i) => { if (k.startsWith(q)) starts.push(i); else if (q.length > 2 && k.includes(q)) contains.push(i); });
    homeMatches = starts.concat(contains).slice(0, 8); // already sorted by population
    homeActive = homeMatches.length ? 0 : -1;
    renderHomeResults();
  });
  homeSearch.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { homeActive = Math.min(homeMatches.length - 1, homeActive + 1); renderHomeResults(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { homeActive = Math.max(0, homeActive - 1); renderHomeResults(); e.preventDefault(); }
    else if (e.key === "Enter" && homeActive >= 0) chooseHome(homeMatches[homeActive]);
    else if (e.key === "Escape") { homeMatches = []; renderHomeResults(); }
  });
  homeSearch.addEventListener("blur", () => setTimeout(() => { homeResults.style.display = "none"; }, 150));
  $("home-locate").addEventListener("click", async () => {
    if (!navigator.geolocation) { toast("Location isn't available in this browser."); return; }
    toast("Finding you… (your location stays on this device)");
    await loadCities();
    navigator.geolocation.getCurrentPosition((pos) => {
      const unit = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(pos.coords.longitude, pos.coords.latitude, 0), new Cesium.Cartesian3());
      const n = nearestCity(unit);
      setHome(n.index);
      if (n.km > 30) toast(`Using ${cityData.cities[n.index][0]}, the nearest big city`);
    }, () => toast("Couldn't get your location. Type a city instead."), { timeout: 10000, maximumAge: 600000 });
  });

  // ---------- Animating time (journeys, tours, clips) ----------
  let journey = null;
  const ease = (u) => (u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2);
  function stopJourney() {
    if (!journey) return;
    journey.stopped = true;
    journey = null;
    homeCard.classList.remove("playing"); updateHome();
    if ($("home-play").textContent.includes("Pause")) $("home-play").textContent = "▶ Continue";
  }
  // Move time from `from` to `to` over `seconds`, optionally keeping a moving point in view.
  // With bySlider, time moves at a steady pace along the timeline (which gives recent
  // eras more room) instead of a steady number of years per second.
  function animateTime(from, to, seconds, follow, done, bySlider = false) {
    stopJourney(); stopPlaying(); setSpin(0);
    const j = { stopped: false };
    journey = j;
    const start = performance.now();
    const height = Math.min(16000000, Math.max(8000000, viewer.camera.positionCartographic.height));
    // Dragging the globe hands the camera back to the person (time keeps moving);
    // zooming keeps following, at the new height.
    if (follow) {
      const canvas = viewer.scene.canvas;
      let down = null;
      const onDown = (e) => { down = [e.clientX, e.clientY]; };
      const onMove = (e) => { if (down && e.buttons && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) j.free = true; };
      const onUp = () => { down = null; };
      canvas.addEventListener("pointerdown", onDown);
      canvas.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      j.cleanup = () => { canvas.removeEventListener("pointerdown", onDown); canvas.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp); };
    }
    const frame = (now) => {
      if (j.stopped) { if (j.cleanup) j.cleanup(); return; }
      const u = Math.min(1, (now - start) / (seconds * 1000));
      const t = bySlider ? toTime(toPos(from) + (toPos(to) - toPos(from)) * u) : from + (to - from) * ease(u);
      setTime(t);
      if (follow && !j.free) {
        const [lat, lon] = unitToDeg(follow(t));
        const h = Math.min(30000000, Math.max(1500000, viewer.camera.positionCartographic.height || height));
        viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, h) });
      }
      if (u < 1) requestAnimationFrame(frame);
      else { if (j.cleanup) j.cleanup(); if (journey === j) journey = null; if (done) done(); }
    };
    requestAnimationFrame(frame);
    return j;
  }
  scene.canvas.addEventListener("pointerdown", () => { if (journey && !journey.tour) stopJourney(); });
  // About 7½ minutes from 250 Ma to today, at a steady pace along the timeline (the user asked
  // for it 10x slower than the first 45 s). While it plays the card shrinks to one line and
  // today's countries are drawn on top, so you can see where the city was against today's map.
  const JOURNEY_FROM = 250, JOURNEY_SECONDS = 450;
  $("home-play").addEventListener("click", () => {
    if (journey) { stopJourney(); $("home-play").textContent = "▶ Continue"; return; }
    if (scale === "near") setScale("deep");
    const resume = $("home-play").textContent.includes("Continue") && time > 0.01;
    const from = resume ? time : JOURNEY_FROM;
    const seconds = JOURNEY_SECONDS * (toPos(0) - toPos(from)) / (toPos(0) - toPos(JOURNEY_FROM));
    $("home-play").textContent = "❚❚ Pause";
    if (!outlineToggle.checked) { outlineToggle.checked = true; updateOutlines(); saveStateSoon(); flashBanner(); }
    const j = animateTime(from, 0, Math.max(2, seconds), (t) => movedUnit(home.plate, home.unit, t), () => { homeCard.classList.remove("playing"); updateHome(); $("home-play").textContent = "↺ Play again"; }, true);
    j.home = true;
    homeCard.classList.add("playing"); updateHome();
  });

  // ---------- Guided tours ----------
  // Each stop: time, a present-day place to look at (carried on its plate), camera height
  // in km, a caption and optionally a pin.
  const TOURS = [
    {
      id: "india", title: "India meets Asia", blurb: "The fastest trip of any continent, and how it built the Himalayas",
      stops: [
        { t: 150, at: [20, 78], h: 14000, text: "150 million years ago India is part of Gondwana, wedged between Africa, Madagascar, Antarctica and Australia." },
        { t: 120, at: [20, 78], h: 14000, text: "Around 120 million years ago India breaks away and starts to drift north." },
        { t: 80, at: [20, 78], h: 14000, text: "India speeds up to 15–20 cm a year, one of the fastest plate motions ever measured. The Tethys Ocean ahead of it shrinks." },
        { t: 66, at: [19, 74], h: 12000, text: "66 million years ago huge volcanic eruptions flood western India with lava: the Deccan Traps, at the same time as the asteroid impact." },
        { t: 50, at: [28, 84], h: 12000, text: "About 50 million years ago India hits Asia. The ocean floor between them has been swallowed, and the two continents start to crumple." },
        { t: 20, at: [30, 85], h: 11000, text: "India keeps pushing. The crust thickens into the Himalayas and the Tibetan Plateau, the highest land on Earth." },
        { t: 0, at: [28, 84], h: 11000, text: "Today India still moves north by about 4–5 cm a year, and the Himalayas are still rising." },
      ],
    },
    {
      id: "pangaea", title: "Pangaea breaks up", blurb: "From one supercontinent to the map we know",
      stops: [
        { t: 300, at: [10, 0], h: 22000, text: "300 million years ago almost all land is joined in one supercontinent, Pangaea, surrounded by a single ocean, Panthalassa." },
        { t: 200, at: [30, -40], h: 20000, text: "200 million years ago Pangaea starts to rip apart. The central Atlantic opens between North America and Africa, and lava floods the rift." },
        { t: 150, at: [0, 20], h: 22000, text: "By 150 million years ago the north (Laurasia) and south (Gondwana) are separating, and Gondwana itself is starting to split." },
        { t: 100, at: [-10, -20], h: 20000, text: "100 million years ago the South Atlantic opens as South America and Africa pull apart. You can still see how their coasts fit." },
        { t: 50, at: [10, 30], h: 22000, text: "50 million years ago Australia leaves Antarctica, and India is reaching Asia." },
        { t: 0, at: [10, 0], h: 22000, text: "Today's map. The Atlantic is still widening by a few centimetres a year, about as fast as your fingernails grow." },
      ],
    },
    {
      id: "impact", title: "The dinosaur-killing impact", blurb: "66 million years ago, the worst day in Earth's history",
      stops: [
        { t: 68, at: [21.3, -89.5], h: 12000, text: "68 million years ago dinosaurs rule every continent. The Gulf of Mexico is a warm, shallow sea." },
        { t: 66, at: [21.3, -89.5], h: 9000, pin: [21.3, -89.5, "Chicxulub"], text: "66 million years ago a rock about 10 km wide hits the sea floor off Mexico's Yucatán coast. It leaves the Chicxulub crater, 180 km across, and wipes out three quarters of all species, including every non-bird dinosaur." },
        { t: 66, at: [19, 74], h: 12000, pin: [19, 74, "Deccan Traps"], text: "At the same time, India's Deccan Traps are pouring out lava. Scientists still debate how much they added to the disaster." },
        { t: 60, at: [21.3, -89.5], h: 14000, text: "Mammals spread into the empty world. The crater is buried under limestone; today it lies hidden under the Yucatán Peninsula." },
      ],
    },
    {
      id: "iceage", title: "Ice Age land bridges", blurb: "20,000 years ago, when the sea was 120 m lower", near: true,
      stops: [
        { y: 20400, at: [64, -170], h: 6000, text: "20,000 years ago so much water is locked in ice sheets that the sea is about 120 m lower. Asia and Alaska are joined by Beringia, the land bridge the first Americans walked across." },
        { y: 20400, at: [3, 108], h: 7000, text: "Sumatra, Java and Borneo are part of Asia. This lost land is called Sundaland." },
        { y: 20400, at: [-8, 140], h: 7000, text: "Australia, New Guinea and Tasmania form one continent, Sahul." },
        { y: 20400, at: [54, 3], h: 5000, text: "Britain is joined to Europe by Doggerland, now under the North Sea." },
        { y: 20400, at: [9, 80], h: 5000, text: "Sri Lanka is joined to India." },
        { y: 0, at: [9, 80], h: 9000, text: "As the ice melted, the sea rose and drowned these bridges. Most were gone by about 8,000 years ago." },
      ],
    },
  ];
  const tourEl = $("tour"), tourList = $("tour-list");
  // Tours move slowly (the user asked for 5x slower than the first version): 11 s to glide
  // between stops, then a long pause to read. Next ▶ skips ahead.
  const TOUR_SLOW = 5, TOUR_MOVE = 2.2 * TOUR_SLOW;
  let tour = null; // { def, i, paused, timer }
  const tourPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const pinEl = document.createElement("div");
  pinEl.className = "home-label tour-pin"; pinEl.hidden = true;
  document.body.appendChild(pinEl);
  let pin = null;
  scene.postRender.addEventListener(() => {
    if (!pin) { pinEl.hidden = true; return; }
    const occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, viewer.camera.positionWC);
    const win = Cesium.SceneTransforms.worldToWindowCoordinates(scene, pin.point.position, new Cesium.Cartesian2());
    const visible = win && occluder.isPointVisible(pin.point.position);
    pinEl.hidden = !visible;
    if (visible) pinEl.style.transform = `translate(${win.x + 10}px, ${win.y - 26}px)`;
  });
  function clearPin() { tourPoints.removeAll(); pin = null; pinEl.hidden = true; }
  function stopTime(s) { return s.y !== undefined ? s.y / 1e6 : s.t; }
  function showStop() {
    const s = tour.def.stops[tour.i];
    $("tour-title").textContent = `🧭 ${tour.def.title} · ${tour.i + 1} of ${tour.def.stops.length}`;
    $("tour-text").textContent = s.text;
    $("tour-dots").innerHTML = tour.def.stops.map((_, k) => `<i class="${k === tour.i ? "on" : ""}"></i>`).join("");
    clearTimeout(tour.timer);
    clearPin();
    const t1 = stopTime(s);
    const place = placeOf(s.at[0], s.at[1]);
    const [lat, lon] = unitToDeg(movedUnit(place.plate, place.unit, t1));
    viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, s.h * 1000), duration: TOUR_MOVE });
    const myTour = tour;
    const arrive = () => {
      if (tour !== myTour) return;
      if (s.pin) {
        const p = placeOf(s.pin[0], s.pin[1]);
        const v = movedUnit(p.plate, p.unit, t1);
        pin = { point: tourPoints.add({ position: Cesium.Cartesian3.multiplyByScalar(v, 6378137 + trackLift(), new Cesium.Cartesian3()), pixelSize: 14, color: Cesium.Color.WHITE, outlineColor: Cesium.Color.fromCssColorString("#e0453a"), outlineWidth: 3 }) };
        pinEl.textContent = s.pin[2];
        scene.requestRender();
      }
      scheduleNext();
    };
    if (Math.abs(t1 - time) > 1e-6) { const j = animateTime(time, t1, TOUR_MOVE, null, arrive); j.tour = true; }
    else setTimeout(arrive, TOUR_MOVE * 1000);
  }
  function scheduleNext() {
    clearTimeout(tour.timer);
    if (tour.paused) return;
    const words = tour.def.stops[tour.i].text.split(" ").length;
    tour.timer = setTimeout(() => { if (tour && tour.i < tour.def.stops.length - 1) { tour.i++; showStop(); } }, TOUR_SLOW * Math.max(6000, words * 320));
  }
  async function startTour(id) {
    const def = TOURS.find((d) => d.id === id);
    if (!def) return;
    tourList.hidden = true; closeMenu();
    if (ground) exitGround();
    await loadCities();
    setSpin(0); stopPlaying();
    if (def.near && scale !== "near") setScale("near");
    if (!def.near && scale === "near") setScale("deep");
    hideCards(tourEl); info.hidden = true;
    tour = { def, i: 0, paused: false, timer: null };
    tourEl.hidden = false;
    document.body.classList.add("tour-mode"); closePanel(); updateMiniTime();
    $("tour-pause").textContent = "❚❚";
    showStop();
    saveStateSoon();
  }
  function endTour() {
    if (!tour) return;
    clearTimeout(tour.timer);
    tour = null; stopJourney(); clearPin();
    tourEl.hidden = true;
    document.body.classList.remove("tour-mode"); updateMiniTime();
    saveStateSoon();
  }
  $("tour-exit").addEventListener("click", endTour);
  $("tour-next").addEventListener("click", () => { if (tour && tour.i < tour.def.stops.length - 1) { tour.i++; showStop(); } });
  $("tour-back").addEventListener("click", () => { if (tour && tour.i > 0) { tour.i--; showStop(); } });
  $("tour-pause").addEventListener("click", () => {
    if (!tour) return;
    tour.paused = !tour.paused;
    $("tour-pause").textContent = tour.paused ? "▶︎▶︎" : "❚❚";
    $("tour-pause").setAttribute("aria-label", tour.paused ? "Resume tour" : "Pause tour");
    if (tour.paused) clearTimeout(tour.timer); else scheduleNext();
  });
  for (const d of TOURS) {
    const b = document.createElement("button");
    b.setAttribute("role", "menuitem");
    b.innerHTML = `${d.title}<small>${d.blurb}</small>`;
    b.addEventListener("click", () => startTour(d.id));
    tourList.appendChild(b);
  }
  function openTourList(anchor) {
    tourList.hidden = false;
    const r = anchor.getBoundingClientRect();
    tourList.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - tourList.offsetWidth - 8))}px`;
    tourList.style.top = `${Math.max(8, r.top - tourList.offsetHeight - 6)}px`;
  }
  $("menu-tours").addEventListener("click", () => setTimeout(() => openTourList($("menu-btn")), 0));
  document.addEventListener("pointerdown", (e) => { if (!tourList.contains(e.target) && !e.target.closest("#menu-tours")) tourList.hidden = true; });

  // ---------- Earth on this day ----------
  // One event from the timeline per calendar day, shown to first-time visitors (not on
  // shared links) until dismissed for the day.
  const todayCard = $("today-card");
  const dayIndex = Math.floor(Date.now() / 86400000 - new Date().getTimezoneOffset() / 1440);
  const todayPick = (() => {
    const pool = EVENTS.filter(([t]) => t > 0).map(([t, text]) => ({ t, text, near: false }))
      .concat(NEAR_EVENTS.filter(([y]) => y > 0).map(([y, text]) => ({ t: y / 1e6, y, text, near: true })));
    return pool[((dayIndex % pool.length) + pool.length) % pool.length];
  })();
  function showTodayCard() {
    const p = todayPick;
    const when = p.near ? `${fmt(Math.round(p.y / 100) * 100)} years ago` : `${fmt(p.t)} million years ago`;
    $("today-text").innerHTML = `<h3>${when}</h3><p>${p.text}.</p>`;
    todayCard.hidden = false;
  }
  $("today-close").addEventListener("click", () => { todayCard.hidden = true; try { localStorage.setItem("et-today", String(dayIndex)); } catch {} });
  $("today-go").addEventListener("click", () => {
    todayCard.hidden = true;
    try { localStorage.setItem("et-today", String(dayIndex)); } catch {}
    const p = todayPick;
    if (p.near && scale !== "near") setScale("near");
    if (!p.near && scale === "near") setScale("deep");
    animateTime(time, p.t, 3, null, null);
  });
  // First visit: one clear thing to do (type your city). The daily card is for returning visitors.
  function maybeShowTodayCard(sharedLink) {
    let seen = null, visited = null;
    try { seen = localStorage.getItem("et-today"); visited = localStorage.getItem("et-visited"); localStorage.setItem("et-visited", "1"); } catch {}
    if (!sharedLink && visited && seen !== String(dayIndex)) showTodayCard();
  }

  // ---------- Clips: GIF or MP4 of a stretch of time ----------
  const clip = $("clip");
  const CLIP_TIMES = [[1000, "1 billion years ago"], [540, "540 million years ago"], [300, "300 million years ago (Pangaea)"], [250, "250 million years ago"], [200, "200 million years ago"], [150, "150 million years ago"], [100, "100 million years ago"], [66, "66 million years ago"], [50, "50 million years ago"], [0, "Today"], [-50, "50 million years from now"], [-250, "250 million years from now"]];
  function fillClipTimes() {
    for (const [id, def] of [["clip-from", 250], ["clip-to", 0]]) {
      const sel = $(id);
      sel.innerHTML = "";
      const opts = scale === "near"
        ? [[0.0498, "49,800 years ago"], [0.03, "30,000 years ago"], [0.02, "20,000 years ago"], [0.01, "10,000 years ago"], [0, "Today"], [-0.0498, "49,800 years from now"]]
        : CLIP_TIMES;
      for (const [t, label] of opts) { const o = document.createElement("option"); o.value = String(t); o.textContent = label; sel.appendChild(o); }
      sel.value = String(scale === "near" ? (id === "clip-from" ? 0.02 : 0) : def);
    }
  }
  const canMP4 = typeof VideoEncoder !== "undefined";
  function openClip() {
    closeMenu();
    fillClipTimes();
    if (!canMP4) { $("clip-format").value = "gif"; $("clip-format").querySelector('option[value="mp4"]').disabled = true; }
    $("clip-follow").parentElement.style.display = home ? "" : "none";
    $("clip-follow-name").textContent = home ? cityData.cities[home.index][0] : "";
    $("clip-what").textContent = home ? `Records ${cityData.cities[home.index][0]}'s journey with the current layers.` : "Records the globe as it is now, with the current layers, while time runs.";
    $("clip-progress").hidden = true;
    $("clip-go").disabled = false;
    clip.showModal();
  }
  $("clip-btn").addEventListener("click", openClip);
  $("home-clip").addEventListener("click", openClip);
  let clipCancel = false, clipRunning = false;
  $("clip-cancel").addEventListener("click", () => { if (clipRunning) clipCancel = true; else clip.close(); });

  function overlayText(ctx, W, H, t, toClip) {
    const s = W / 720;
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.9)"; ctx.shadowBlur = 6 * s;
    ctx.fillStyle = "#fff";
    ctx.font = `700 ${26 * s}px system-ui, -apple-system, sans-serif`;
    const when = whenText(t);
    ctx.fillText(when[0].toUpperCase() + when.slice(1), 20 * s, H - 46 * s);
    ctx.font = `${14 * s}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.fillText("Earth Timescaped · adityainranchi.github.io/earth-timescaped", 20 * s, H - 20 * s);
    if (home && homePoint) {
      const win = Cesium.SceneTransforms.worldToWindowCoordinates(scene, homePoint.position, new Cesium.Cartesian2());
      if (win) {
        const [cx, cy] = toClip(win);
        ctx.font = `700 ${15 * s}px system-ui, -apple-system, sans-serif`;
        const label = cityData.cities[home.index][0];
        const x = cx + 10 * s, y = cy - 12 * s, w = ctx.measureText(label).width + 14 * s;
        ctx.shadowBlur = 0;
        ctx.fillStyle = "#f2b84b";
        ctx.beginPath(); ctx.roundRect(x, y - 15 * s, w, 21 * s, 10 * s); ctx.fill();
        ctx.fillStyle = "#1b1300"; ctx.fillText(label, x + 7 * s, y);
      }
    }
    ctx.restore();
  }
  // Render one frame and copy it, cropped to the clip's aspect, into ctx
  function grabFrame(ctx, W, H, t) {
    return new Promise((resolve) => {
      const once = () => {
        scene.postRender.removeEventListener(once);
        const src = scene.canvas;
        const sAspect = src.width / src.height, dAspect = W / H;
        let sw = src.width, sh = src.height;
        if (sAspect > dAspect) sw = sh * dAspect; else sh = sw / dAspect;
        ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
        ctx.drawImage(src, (src.width - sw) / 2, (src.height - sh) / 2, sw, sh, 0, 0, W, H);
        // screen (CSS px) position -> position in the cropped, scaled clip
        const dpr = src.width / scene.canvas.clientWidth, k = W / sw;
        const toClip = (win) => [(win.x * dpr - (src.width - sw) / 2) * k, (win.y * dpr - (src.height - sh) / 2) * k];
        overlayText(ctx, W, H, t, toClip);
        resolve();
      };
      scene.postRender.addEventListener(once);
      scene.requestRender();
    });
  }
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  $("clip-go").addEventListener("click", async () => {
    if (clipRunning) return;
    const from = Number($("clip-from").value), to = Number($("clip-to").value);
    if (from === to) { $("clip-status").textContent = "Pick two different times."; $("clip-progress").hidden = false; return; }
    const seconds = Number($("clip-len").value), format = $("clip-format").value;
    const follow = home && $("clip-follow").checked;
    const fps = format === "gif" ? 12 : 24;
    const N = Math.round(seconds * fps);
    // Square-ish on phones (portrait), wide on computers
    const portrait = scene.canvas.clientHeight > scene.canvas.clientWidth;
    const W = format === "gif" ? (portrait ? 400 : 480) : (portrait ? 720 : 1280);
    const H = format === "gif" ? (portrait ? 500 : 300) : (portrait ? 900 : 720);
    const out = document.createElement("canvas");
    out.width = W; out.height = H;
    const ctx = out.getContext("2d", { willReadFrequently: format === "gif" });
    clipRunning = true; clipCancel = false;
    $("clip-go").disabled = true; $("clip-cancel").textContent = "Cancel";
    $("clip-progress").hidden = false; $("clip-bar").value = 0; $("clip-status").textContent = "Starting…";
    document.body.classList.add("recording");
    stopJourney(); stopPlaying(); setSpin(0); if (tour) endTour();
    const height = viewer.camera.positionCartographic.height;
    let blob = null;
    try {
      let enc = null, muxer = null, gif = null, gifenc = null;
      if (format === "gif") {
        gifenc = await import("./vendor/gifenc.esm.js");
        gif = gifenc.GIFEncoder();
      } else {
        const { Muxer, ArrayBufferTarget } = await import("./vendor/mp4-muxer.mjs");
        muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: "avc", width: W, height: H }, fastStart: "in-memory" });
        enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => console.error(e) });
        const config = { codec: "avc1.640028", width: W, height: H, bitrate: 6e6, framerate: fps };
        if (!(await VideoEncoder.isConfigSupported(config)).supported) config.codec = "avc1.42001f";
        enc.configure(config);
      }
      for (let i = 0; i < N; i++) {
        if (clipCancel) throw new Error("cancelled");
        const t = from + (to - from) * ease(i / (N - 1));
        await setTime(t);
        if (follow) {
          const [lat, lon] = unitToDeg(movedUnit(home.plate, home.unit, t));
          viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, Math.min(16000000, Math.max(8000000, height))) });
        }
        await nextFrame();
        await grabFrame(ctx, W, H, t);
        if (gif) {
          const { data } = ctx.getImageData(0, 0, W, H);
          const palette = gifenc.quantize(data, 256);
          gif.writeFrame(gifenc.applyPalette(data, palette), W, H, { palette, delay: Math.round(1000 / fps) });
        } else {
          const vf = new VideoFrame(out, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
          enc.encode(vf, { keyFrame: i % (fps * 2) === 0 });
          vf.close();
          if (enc.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 10));
        }
        $("clip-bar").value = (i + 1) / N;
        $("clip-status").textContent = `Frame ${i + 1} of ${N}`;
      }
      if (gif) { gif.finish(); blob = new Blob([gif.bytes()], { type: "image/gif" }); }
      else { await enc.flush(); muxer.finalize(); blob = new Blob([muxer.target.buffer], { type: "video/mp4" }); }
    } catch (e) {
      if (e.message !== "cancelled") { console.error(e); $("clip-status").textContent = "Sorry, the clip couldn't be made in this browser. Try GIF."; }
      else $("clip-status").textContent = "Cancelled.";
    }
    document.body.classList.remove("recording");
    clipRunning = false;
    $("clip-go").disabled = false; $("clip-cancel").textContent = "Close";
    if (!blob) return;
    const name = `earth-timescaped${home ? "-" + fold(cityData.cities[home.index][0]).replace(/[^a-z0-9]+/g, "-") : ""}.${format === "gif" ? "gif" : "mp4"}`;
    $("clip-status").textContent = `Done: ${(blob.size / 1e6).toFixed(1)} MB`;
    const file = new File([blob], name, { type: blob.type });
    if (touchDevice && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: "Earth Timescaped" }); return; } catch (e) { if (e.name === "AbortError") return; }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });

  // ---------- Start ----------
  let pendingGround = null;
  const startTime = loadState();
  updateOutlines();
  ensureTracks();
  ui.slider.value = String(toPos(startTime));
  renderSelected();
  updateBackdrop();
  drawTracks();
  await setTime(startTime);
  if (pendingGround) {
    groundHour.value = String(skyHourOffset);
    enterGround(pendingGround[0], pendingGround[1]);
  }
  if (pendingHome) {
    await loadCities();
    const unit = Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(pendingHome[1], pendingHome[0], 0), new Cesium.Cartesian3());
    setHome(nearestCity(unit).index, { fly: !new URLSearchParams(location.search).get("v") });
  }
  maybeShowTodayCard(startedWithLink);
  setTimeout(() => (bubbleArmed = true), 1500);
  if (outlineToggle.checked) flashBanner();
  window.__setTime = setTime;
  // A small interface for the Ask box (chat.js), which works out answers from this data
  window.EarthAPI = {
    Cesium, viewer, scene, manifest, steps, countryIndex, countryName,
    get time() { return time; }, get scale() { return scale; }, get ground() { return ground; },
    get home() { return home && cityData ? { ...home, city: cityData.cities[home.index] } : null; },
    get lastSpot() { return lastSpot; }, get magnetic() { return magnetic; }, get seaLevels() { return seaLevels; },
    get cityData() { return cityData; },
    NEAR_MAX, tMinDeep: T_NEW, tMaxDeep: T_OLD,
    setScale, setTime, nearestStepIndex, loadData, elevAt, countryAt, whenText, describe,
    loadCities, placeOf, movedUnit, unitToDeg, nearestCity, paleoLatitude, band, poleAt, dipPolesAt, polarityAt, chronAt,
    enterGround, exitGround, groundSkyReport, groundMidnight, stopPlaying, stopJourney,
    showStars() { if (!skyToggle.checked) { skyToggle.checked = true; updateSky(); saveStateSoon(); } },
    showPoles() {
      let changed = false;
      if (!truePoleToggle.checked) { truePoleToggle.checked = true; changed = true; }
      if (!magPoleToggle.checked) { magPoleToggle.checked = true; changed = true; }
      if (changed) { updateMagnetic(true); saveStateSoon(); }
    },
    flyTo(lat, lon, km = 9000, seconds = 2) {
      return new Promise((resolve) => viewer.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, km * 1000), duration: seconds, complete: resolve, cancel: resolve }));
    },
  };
  window.dispatchEvent(new Event("earth-ready"));
  window.__ready = true;
})();
