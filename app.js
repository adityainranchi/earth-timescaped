/* Earth Timescaped: static CesiumJS viewer for pre-built plate reconstruction slices. */
(async function () {
  "use strict";

  const CRUST_TOP = 40000;      // metres; crust is exaggerated so it reads as a 3D layer
  const OVERLAY_H = CRUST_TOP + 600;
  const LINE_H = CRUST_TOP + 1500;
  const COLORS = {
    ocean: Cesium.Color.fromCssColorString("#1d4f86"),
    mantle: Cesium.Color.fromCssColorString("#4a1608"),
    crust: Cesium.Color.fromCssColorString("#b9a27a"),
    crustFuture: Cesium.Color.fromCssColorString("#c2ab86"),
    border: Cesium.Color.fromCssColorString("#2b2418").withAlpha(0.4),
    ridge: Cesium.Color.fromCssColorString("#ff5a4e"),
    subduction: Cesium.Color.fromCssColorString("#4ea3ff"),
    transform: Cesium.Color.fromCssColorString("#7be08a"),
    other: Cesium.Color.fromCssColorString("#c9c9c9").withAlpha(0.6),
  };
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
  scene.globe.baseColor = COLORS.ocean;
  scene.globe.showGroundAtmosphere = true;
  scene.globe.enableLighting = false;
  scene.highDynamicRange = false;
  scene.fog.enabled = false;
  scene.screenSpaceCameraController.minimumZoomDistance = 300000;
  viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(70, 15, 22000000) });

  // ---------- State ----------
  const ui = {
    slider: document.getElementById("time-slider"),
    label: document.getElementById("time-label"),
    ticks: document.getElementById("ticks"),
    play: document.getElementById("play"),
    loading: document.getElementById("loading"),
    search: document.getElementById("country-search"),
    results: document.getElementById("country-results"),
    selectedList: document.getElementById("selected-countries"),
    hint: document.getElementById("selected-hint"),
    borders: document.getElementById("toggle-borders"),
    boundaries: document.getElementById("toggle-boundaries"),
    legend: document.getElementById("boundary-legend"),
    tracks: document.getElementById("toggle-tracks"),
  };

  const [manifest, countryIndex, tracks] = await Promise.all([
    fetch("data/manifest.json").then((r) => r.json()),
    fetch("data/countries_index.json").then((r) => r.json()),
    fetch("data/tracks.json").then((r) => r.json()),
  ]);
  const steps = manifest.steps.slice().sort((a, b) => b.time - a.time); // 100 Ma … 0 … future
  const countryName = Object.fromEntries(countryIndex.map((c) => [c.id, c.name]));
  const selected = new Map(); // id -> CSS colour
  let mode = "both";
  let current = null; // the step bundle on screen
  const cache = new Map(); // step label -> Promise<bundle>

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

  function describe(step) {
    if (step.time === 0) return "Today";
    if (step.time > 0) return `${step.time} million years ago`;
    return `${-step.time} million years from now<span class="proj">projection</span>`;
  }

  // ---------- Geometry helpers ----------
  function ringPositions(ring, height) {
    const flat = [];
    for (let i = 0; i < ring.length - 1; i++) flat.push(ring[i][0], ring[i][1], height);
    return Cesium.Cartesian3.fromDegreesArrayHeights(flat);
  }

  function polygonsOf(feature) {
    const g = feature.geometry;
    if (g.type === "Polygon") return [g.coordinates];
    if (g.type === "MultiPolygon") return g.coordinates;
    return [];
  }

  function linesOf(feature) {
    const g = feature.geometry;
    if (g.type === "LineString") return [g.coordinates];
    if (g.type === "MultiLineString") return g.coordinates;
    return [];
  }

  function polygonInstance(id, ring, color, opts) {
    return new Cesium.GeometryInstance({
      id,
      geometry: new Cesium.PolygonGeometry({
        polygonHierarchy: new Cesium.PolygonHierarchy(ringPositions(ring, 0)),
        height: opts.height,
        extrudedHeight: opts.extrudedHeight,
        perPositionHeight: false,
        arcType: Cesium.ArcType.GEODESIC,
        granularity: Cesium.Math.toRadians(2),
        vertexFormat: opts.lit ? Cesium.PerInstanceColorAppearance.VERTEX_FORMAT : Cesium.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
      }),
      attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color) },
    });
  }

  function outlineInstance(ring, height, color) {
    return new Cesium.GeometryInstance({
      geometry: new Cesium.PolygonOutlineGeometry({
        polygonHierarchy: new Cesium.PolygonHierarchy(ringPositions(ring, 0)),
        height,
        arcType: Cesium.ArcType.GEODESIC,
        granularity: Cesium.Math.toRadians(2),
      }),
      attributes: { color: Cesium.ColorGeometryInstanceAttribute.fromColor(color) },
    });
  }

  function primitive(instances, { lit = false, translucent = false, lines = false } = {}) {
    const appearance = new Cesium.PerInstanceColorAppearance({
      flat: !lit,
      translucent,
      renderState: lines ? { lineWidth: 1 } : undefined,
    });
    return new Cesium.Primitive({
      geometryInstances: instances,
      appearance,
      asynchronous: true,
      releaseGeometryInstances: true,
      allowPicking: !lines,
      show: false,
    });
  }

  function whenReady(prims) {
    return new Promise((resolve) => {
      const check = () => {
        if (prims.every((p) => p.ready)) {
          scene.postRender.removeEventListener(check);
          resolve();
        }
      };
      scene.postRender.addEventListener(check);
      scene.requestRender();
    });
  }

  // ---------- Build one time step ----------
  async function buildStep(step) {
    const get = (k) => (step.files[k] ? fetch(`data/${step.files[k]}`).then((r) => r.json()) : null);
    const [continents, countries, boundaries] = await Promise.all([get("continents"), get("countries"), get("boundaries")]);

    const crustColor = step.time < 0 ? COLORS.crustFuture : COLORS.crust;
    const crustInst = [], holeInst = [];
    continents.features.forEach((f, fi) => polygonsOf(f).forEach((poly, pi) => {
      crustInst.push(polygonInstance(`crust-${fi}-${pi}`, poly[0], crustColor, { height: 0, extrudedHeight: CRUST_TOP, lit: true }));
      holeInst.push(polygonInstance(`hole-${fi}-${pi}`, poly[0], COLORS.mantle, { height: 0 }));
    }));

    const fillInst = [], outlineInst = [];
    const pieceIds = {}; // country id -> instance ids
    countries.features.forEach((f) => {
      const cid = f.properties.id;
      pieceIds[cid] = pieceIds[cid] || [];
      polygonsOf(f).forEach((poly) => {
        const id = `${cid}|${pieceIds[cid].length}`;
        pieceIds[cid].push(id);
        fillInst.push(polygonInstance(id, poly[0], Cesium.Color.WHITE.withAlpha(0.01), { height: OVERLAY_H }));
        outlineInst.push(outlineInstance(poly[0], OVERLAY_H + 100, COLORS.border));
      });
    });

    const bundle = {
      step,
      pieceIds,
      crust: scene.primitives.add(primitive(crustInst, { lit: true })),
      holes: scene.primitives.add(primitive(holeInst)),
      fill: scene.primitives.add(primitive(fillInst, { translucent: true })),
      outline: scene.primitives.add(primitive(outlineInst, { lines: true })),
      lines: null,
    };

    if (boundaries) {
      const lines = new Cesium.PolylineCollection();
      boundaries.features.forEach((f) => linesOf(f).forEach((coords) => {
        const flat = [];
        coords.forEach(([lon, lat]) => flat.push(lon, lat, LINE_H));
        lines.add({
          positions: Cesium.Cartesian3.fromDegreesArrayHeights(flat),
          width: f.properties.type === "other" ? 1.5 : 2.5,
          material: Cesium.Material.fromType("Color", { color: COLORS[f.properties.type] || COLORS.other }),
        });
      }));
      lines.show = false;
      bundle.lines = scene.primitives.add(lines);
    }
    await whenReady([bundle.crust, bundle.holes, bundle.fill, bundle.outline]);
    return bundle;
  }

  function loadStep(step) {
    if (!cache.has(step.label)) cache.set(step.label, buildStep(step));
    return cache.get(step.label);
  }

  // ---------- Apply visual state ----------
  function applyLayers(b) {
    if (!b) return;
    const on = b === current;
    b.crust.show = on && mode !== "ocean";
    b.holes.show = on && mode === "ocean";
    b.fill.show = on && mode !== "ocean";
    b.outline.show = on && mode !== "ocean" && ui.borders.checked;
    if (b.lines) b.lines.show = on && mode !== "crust" && ui.boundaries.checked;
    scene.globe.baseColor = mode === "crust" ? COLORS.mantle : COLORS.ocean;
    scene.globe.showGroundAtmosphere = mode !== "crust";
  }

  function applyHighlights(b) {
    if (!b) return;
    for (const [cid, ids] of Object.entries(b.pieceIds)) {
      const css = selected.get(cid);
      const color = css ? Cesium.Color.fromCssColorString(css).withAlpha(0.9) : Cesium.Color.WHITE.withAlpha(0.01);
      const value = Cesium.ColorGeometryInstanceAttribute.toValue(color);
      for (const id of ids) {
        const attrs = b.fill.getGeometryInstanceAttributes(id);
        if (attrs) attrs.color = value;
      }
    }
  }

  // ---------- Tracks (country paths through time) ----------
  const trackLines = scene.primitives.add(new Cesium.PolylineCollection());
  const trackPoints = scene.primitives.add(new Cesium.PointPrimitiveCollection());
  const trackLabels = scene.primitives.add(new Cesium.LabelCollection());

  function drawTracks() {
    trackLines.removeAll();
    trackPoints.removeAll();
    trackLabels.removeAll();
    if (!ui.tracks.checked || !current) return;
    for (const [cid, css] of selected) {
      const tr = tracks[cid];
      if (!tr) continue;
      const color = Cesium.Color.fromCssColorString(css);
      const pts = tr.slice().sort((a, b) => b[0] - a[0]);
      const pos = pts.map(([, lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, LINE_H + 2000));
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
            font: isNow ? "600 14px system-ui, sans-serif" : "12px system-ui, sans-serif",
            fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cesium.Cartesian2(10, -10),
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
    const bundle = await loadStep(step);
    clearTimeout(loadingTimer);
    ui.loading.style.display = "none";
    if (wanted !== step.label) return; // user moved on
    const prev = current;
    current = bundle;
    applyHighlights(current);
    applyLayers(current);
    if (prev && prev !== current) applyLayers(prev);
    drawTracks();
    // Warm the neighbours so scrubbing feels instant.
    [index - 1, index + 1].forEach((j) => steps[j] && loadStep(steps[j]));
  }

  ui.slider.addEventListener("input", () => showStep(Number(ui.slider.value)));

  let timer = null;
  ui.play.addEventListener("click", () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
      ui.play.textContent = "▶";
      ui.play.setAttribute("aria-label", "Play");
      return;
    }
    if (Number(ui.slider.value) >= steps.length - 1) ui.slider.value = "0";
    ui.play.textContent = "❚❚";
    ui.play.setAttribute("aria-label", "Pause");
    const tick = () => {
      const next = Number(ui.slider.value) + 1;
      if (next >= steps.length) return ui.play.click();
      ui.slider.value = String(next);
      showStep(next);
    };
    tick();
    timer = setInterval(tick, 1200);
  });

  // ---------- Layer controls ----------
  document.querySelectorAll(".segmented button").forEach((btn) =>
    btn.addEventListener("click", () => {
      mode = btn.dataset.mode;
      document.querySelectorAll(".segmented button").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-pressed", String(b === btn));
      });
      applyLayers(current);
    })
  );
  ui.borders.addEventListener("change", () => applyLayers(current));
  ui.boundaries.addEventListener("change", () => {
    ui.legend.style.display = ui.boundaries.checked ? "" : "none";
    applyLayers(current);
  });
  ui.tracks.addEventListener("change", drawTracks);

  // ---------- Country selection ----------
  function renderSelected() {
    ui.selectedList.innerHTML = "";
    for (const [cid, css] of selected) {
      const li = document.createElement("li");
      const color = document.createElement("input");
      color.type = "color";
      color.value = css;
      color.title = "Change colour";
      color.addEventListener("input", () => {
        selected.set(cid, color.value);
        cache.forEach((p) => p.then(applyHighlights));
        drawTracks();
      });
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = countryName[cid] || cid;
      const fly = document.createElement("button");
      fly.textContent = "Go to";
      fly.title = "Fly to this country at the current time";
      fly.addEventListener("click", () => flyTo(cid));
      const rm = document.createElement("button");
      rm.textContent = "✕";
      rm.setAttribute("aria-label", `Remove ${name.textContent}`);
      rm.addEventListener("click", () => removeCountry(cid));
      li.append(color, name, fly, rm);
      ui.selectedList.appendChild(li);
    }
    ui.hint.style.display = selected.size ? "none" : "";
  }

  function addCountry(cid) {
    if (selected.has(cid)) return;
    const used = new Set(selected.values());
    const css = PALETTE.find((c) => !used.has(c)) || PALETTE[selected.size % PALETTE.length];
    selected.set(cid, css);
    renderSelected();
    cache.forEach((p) => p.then(applyHighlights));
    drawTracks();
  }

  function removeCountry(cid) {
    selected.delete(cid);
    renderSelected();
    cache.forEach((p) => p.then(applyHighlights));
    drawTracks();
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
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        choose(c);
      });
      ui.results.appendChild(li);
    });
    ui.results.style.display = matches.length ? "block" : "none";
  }
  function choose(c) {
    addCountry(c.id);
    ui.search.value = "";
    matches = [];
    renderResults();
  }
  ui.search.addEventListener("input", () => {
    const q = ui.search.value.trim().toLowerCase();
    matches = q
      ? countryIndex
          .filter((c) => c.name.toLowerCase().includes(q) && !selected.has(c.id))
          .sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q))
          .slice(0, 12)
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
  new Cesium.ScreenSpaceEventHandler(scene.canvas).setInputAction((click) => {
    const picked = scene.pick(click.position);
    const id = picked && typeof picked.id === "string" ? picked.id : null;
    if (!id || !id.includes("|")) return;
    const cid = id.split("|")[0];
    selected.has(cid) ? removeCountry(cid) : addCountry(cid);
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // ---------- About ----------
  document.getElementById("about-btn").addEventListener("click", () => document.getElementById("about").showModal());

  // ---------- Start ----------
  const preset = new URLSearchParams(location.search).get("countries");
  (preset ? preset.split(",") : []).forEach((c) => countryName[c] && addCountry(c));
  renderSelected();
  await showStep(todayIndex);
})();
