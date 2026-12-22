/* Earth Timescaped: the Ask box.
 *
 * A small question-answering assistant that runs entirely in the browser (no server, no AI
 * service). It reads a question in plain words, picks out a time ("66 million years ago",
 * "in 20 million years", "when the dinosaurs died"), a place (a city, a country, "here") and
 * what is being asked (stars, poles, coastline, sea level, where a place was), moves the globe
 * there, and works the answer out from the same reconstruction data the globe draws.
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const fmt = (n) => Math.round(n).toLocaleString("en-IN");
  const round100 = (n) => Math.round(n / 100) * 100;
  const KM_PER_DEG = 111.2;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let E = null; // window.EarthAPI, once the globe is ready
  let C = null; // Cesium

  // ---------- Understanding the question ----------

  // Times named by an event instead of a number (Ma; negative = future)
  const NAMED_TIMES = [
    [/dinosaurs? (died|went extinct|extinction|were wiped)|extinction of the dinosaurs|chicxulub|asteroid (hit|impact|struck)|k-?pg|k-?t boundary|end of the dinosaurs/, 66],
    [/pangaea|pangea|supercontinent/, 250],
    [/great dying|permian extinction/, 252],
    [/last ice age|ice age|last glacial maximum|\blgm\b/, 0.0204],
    [/cambrian explosion/, 535],
    [/rodinia/, 900],
    [/first dinosaurs/, 230],
    [/himalaya.*(form|rise|began)|india (hit|collided|crashed)/, 50],
  ];
  const UNIT = { billion: 1000, bn: 1000, b: 1000, ga: 1000, gya: 1000, million: 1, m: 1, mn: 1, myr: 1, myrs: 1, ma: 1, mya: 1, thousand: 1e-3, k: 1e-3, ka: 1e-3, kyr: 1e-3, kya: 1e-3, kyrs: 1e-3, year: 1e-6, years: 1e-6, yr: 1e-6, yrs: 1e-6 };
  const FUTURE = /(from now|in the future|into the future|ahead|later|hence|to come|in future)/;

  function parseTime(q) {
    // "66 million years ago", "in 20 million years", "20 Myr in the future", "12,000 years ago", "66 Ma"
    const re = /(?:\b(in)\s+)?(\d[\d,]*(?:\.\d+)?)\s*(billion|bn|million|mn|myrs?|mya|ma|ga|gya|thousand|kyrs?|kya|ka|k|m|b|years?|yrs?)\b(\s*(?:years?|yrs?)\b)?([^.?!,;]{0,30})/g;
    let m;
    while ((m = re.exec(q))) {
      const n = Number(m[2].replace(/,/g, ""));
      const unit = m[3], tail = m[5] || "";
      if (!Number.isFinite(n)) continue;
      if (/^(m|b|k)$/.test(unit) && !m[4]) continue; // "450 m above sea level" is not a time
      const ma = n * UNIT[unit];
      const future = /^(mya|ma|ga|gya|kya|ka)$/.test(unit) ? false : FUTURE.test(tail) || (m[1] === "in" && !/\b(ago|back|before|past)\b/.test(tail));
      return { t: future ? -ma : ma, exact: true };
    }
    for (const [re2, t] of NAMED_TIMES) if (re2.test(q)) return { t, exact: false, named: true };
    if (/\b(today|now|right now|present day|nowadays|at present|currently|tonight)\b/.test(q) && !/at this (point|moment) in time/.test(q)) return { t: 0, exact: true };
    return null;
  }

  // Places: cities (from the globe's list of 3,840), countries, continents, "here"
  const CITY_STOP = new Set(["nice", "mesa", "van", "gary", "hail", "hue", "aba", "naga", "kota", "tsu", "osh", "jos", "luan", "gaya", "ife", "oyo", "uyo", "mito", "jian", "split", "mobile", "reading", "bath", "orange", "victoria", "independence", "providence", "concord", "columbia", "cork", "derby", "hope", "eagle", "temple", "sale", "university", "college", "central", "north", "south", "east", "west", "sur", "san", "santa", "best", "most", "deal", "march", "may", "lake", "union", "salt", "rain"]);
  const COUNTRY_ALIAS = {
    "america": "USA", "the us": "USA", "usa": "USA", "u.s.": "USA", "united states": "USA", "united states of america": "USA", "the states": "USA",
    "uk": "GBR", "britain": "GBR", "great britain": "GBR", "england": "GBR", "scotland": "GBR", "wales": "GBR",
    "holland": "NLD", "burma": "MMR", "persia": "IRN", "ceylon": "LKA", "bharat": "IND", "hindustan": "IND",
    "korea": "KOR", "south korea": "KOR", "north korea": "PRK", "czech republic": "CZE", "uae": "ARE", "emirates": "ARE",
    "ivory coast": "CIV", "drc": "COD", "congo": "COD", "russia": "RUS", "turkey": "TUR", "vatican": "VAT",
  };
  const CONTINENTS = [
    ["north america", 45, -100, "North America"], ["south america", -15, -60, "South America"], ["africa", 5, 20, "Africa"],
    ["europe", 50, 15, "Europe"], ["asia", 45, 90, "Asia"], ["australia", -25, 134, "Australia"], ["antarctica", -80, 30, "Antarctica"],
    ["himalayas", 29, 84, "the Himalayas"], ["himalaya", 29, 84, "the Himalayas"], ["sahara", 23, 12, "the Sahara"], ["alps", 46.5, 10, "the Alps"],
    ["andes", -20, -67, "the Andes"], ["rockies", 43, -110, "the Rocky Mountains"], ["amazon", -4, -62, "the Amazon"], ["mount everest", 27.99, 86.93, "Mount Everest"], ["everest", 27.99, 86.93, "Mount Everest"],
    ["greenland", 72, -40, "Greenland"], ["iceland", 64.9, -18.6, "Iceland"], ["arctic", 85, 0, "the Arctic"],
  ];
  let countryCentres = null; // id -> [lat, lon] (centre of the country's largest piece today)
  let countryKeys = null; // [[folded name, id]] longest first

  async function loadCountryCentres() {
    if (countryCentres) return;
    const todayStep = E.steps[E.nearestStepIndex(0)];
    const data = await E.loadData(todayStep);
    countryCentres = {};
    for (const f of data.countries.features) {
      let best = null, bestA = 0;
      for (const poly of f.geometry.coordinates) {
        const ring = poly[0];
        let a = 0, cx = 0, cy = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const k = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
          a += k; cx += (ring[j][0] + ring[i][0]) * k; cy += (ring[j][1] + ring[i][1]) * k;
        }
        if (Math.abs(a) > bestA) { bestA = Math.abs(a); best = [cy / (3 * a), cx / (3 * a)]; }
      }
      const id = f.properties.id;
      if (best && (!countryCentres[id] || bestA > countryCentres[id].a)) countryCentres[id] = { lat: best[0], lon: best[1], a: bestA };
    }
    countryKeys = E.countryIndex.map((c) => [fold(c.name), c.id]);
    for (const [k, id] of Object.entries(COUNTRY_ALIAS)) countryKeys.push([k, id]);
    countryKeys.sort((a, b) => b[0].length - a[0].length);
  }
  const wordAt = (text, key) => {
    const i = text.indexOf(key);
    if (i < 0) return -1;
    const before = i === 0 ? " " : text[i - 1], after = text[i + key.length] || " ";
    return /[a-z0-9]/.test(before) || /[a-z0-9]/.test(after) ? wordAt2(text, key, i + 1) : i;
  };
  function wordAt2(text, key, from) {
    let i = text.indexOf(key, from);
    while (i >= 0) {
      const before = i === 0 ? " " : text[i - 1], after = text[i + key.length] || " ";
      if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return i;
      i = text.indexOf(key, i + 1);
    }
    return -1;
  }

  function findCity(q, raw) {
    const cd = E.cityData;
    if (!cd) return null;
    const words = q.replace(/[^a-z0-9' -]/g, " ").split(/\s+/).filter(Boolean);
    let best = null;
    for (let n = 3; n >= 1 && !best; n--) {
      for (let i = 0; i + n <= words.length; i++) {
        const phrase = words.slice(i, i + n).join(" ");
        if (phrase.length < 3 || (n === 1 && CITY_STOP.has(phrase))) continue;
        const idx = cityIndex.get(phrase);
        if (idx === undefined) continue;
        // short names that are also English words only count when typed with a capital
        if (n === 1 && phrase.length <= 4 && !new RegExp(`\\b${phrase[0].toUpperCase()}${phrase.slice(1)}\\b`).test(raw) && !KNOWN_SHORT.has(phrase)) continue;
        best = { idx, pos: i };
        break;
      }
    }
    if (!best) return null;
    const c = cd.cities[best.idx];
    return { kind: "city", name: c[0], lat: c[3], lon: c[4], country: c[2], plate: c[6], index: best.idx };
  }
  const KNOWN_SHORT = new Set(["pune", "lima", "rome", "kyiv", "agra", "doha", "baku", "oslo", "riga", "lyon", "giza", "bonn", "cebu", "suez", "brno", "kobe", "omsk", "perm", "yazd", "metz"]);
  let cityIndex = null;

  async function parsePlace(q, raw) {
    if (/\b(here|this (spot|place|location|point)|where i am|where i'm|my location|i am standing|i'm standing|standing here)\b/.test(q)) {
      if (E.ground) return { kind: "here", name: "this spot", lat: E.ground.todayLat, lon: E.ground.todayLon };
      if (E.lastSpot) return { kind: "here", name: E.lastSpot.title, lat: E.lastSpot.lat, lon: E.lastSpot.lon };
      if (E.home) return { kind: "home", name: E.home.city[0], lat: E.home.city[3], lon: E.home.city[4] };
      return { kind: "unknown-here" };
    }
    if (/\bmy (home|city|town|place)\b/.test(q) && E.home) return { kind: "home", name: E.home.city[0], lat: E.home.city[3], lon: E.home.city[4] };
    // coordinates: "23.3N 85.3E" or "23.3, 85.3"
    const ll = q.match(/(-?\d{1,2}(?:\.\d+)?)\s*°?\s*([ns])?[\s,]+(-?\d{1,3}(?:\.\d+)?)\s*°?\s*([ew])?/);
    if (ll && (ll[2] || ll[4] || /lat|lon|coordinates/.test(q))) {
      let lat = Number(ll[1]), lon = Number(ll[3]);
      if (ll[2] === "s") lat = -Math.abs(lat);
      if (ll[4] === "w") lon = -Math.abs(lon);
      if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { kind: "point", name: `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`, lat, lon };
    }
    await loadCountryCentres();
    const city = findCity(q, raw);
    // continents and regions (before countries, so "South America" isn't read as "America")
    for (const [k, lat, lon, name] of CONTINENTS) {
      if (wordAt2(q, k, 0) >= 0 && !(city && city.name.length > k.length)) return { kind: "region", name, label: /^the /.test(name) || /everest/i.test(name) ? name : `the middle of ${name}`, lat, lon };
    }
    let country = null;
    for (const [k, id] of countryKeys) {
      if (k.length < 3 && k !== "uk") continue;
      if (wordAt2(q, k, 0) >= 0) { country = id; break; }
    }
    if (!country && /\bUS\b/.test(raw)) country = "USA";
    if (city && (!country || fold(city.name).length >= 4)) {
      // "Ranchi, India": the city wins; "Georgia" style clashes: the country wins if it was named in full
      if (!country || fold(E.countryName[country] || "") !== fold(city.name)) return city;
    }
    if (country && countryCentres[country]) {
      const c = countryCentres[country];
      const nm = E.countryName[country] || country;
      return { kind: "country", id: country, name: nm, label: `the middle of today's ${nm}`, lat: c.lat, lon: c.lon };
    }
    return city;
  }

  function parseIntents(q) {
    const it = new Set();
    if (/\b(stars?|constellations?|night sky|the sky|sky|polaris|pole star|planets?|milky way|zodiac)\b/.test(q)) it.add("sky");
    if (/\b(magnetic|true north|true south|geographic north|compass|poles?)\b|\bfrom (the )?(north|south)\b|\bnorth pole|south pole|how far.*\b(north|south)\b(?! america| korea| india| africa| pole star)/.test(q)) it.add("pole");
    if (/\b(coast(line)?s?|shore(line)?s?|shifted|shift|drifted|drift|moved|move|east|west|travell?ed|displace)/.test(q) && !/\b(east|west) of\b/.test(q)) it.add("coast");
    if (/\b(sea[- ]level|water[- ]level|ocean level|sea (rise|rose|was)|flood(ed|ing)?|under ?water|submerged|risen|rise in (the )?sea|how much water)\b|\b(lower|higher|deeper|shallower) (was |were |is )?the (sea|ocean)s?\b|\bhow (high|low|deep) (was|is|were|will) (the )?(sea|ocean)s?\b|\bsea (height|levels?)\b|\b(sea|ocean)s? (was |were )?(lower|higher)\b/.test(q)) it.add("sea");
    if (/\b(turn|rotate|spin|show|focus|focused|fly|go to|take me|centre|center|zoom|look at|point at)\b/.test(q)) it.add("show");
    if (/\b(where (was|is|will|would)|latitude|located|position|what was (at|here|there)|climate|tropic|equator|hot|cold)\b/.test(q)) it.add("where");
    if (/\b(stand|standing|ground view|horizon|elevation|altitude|height|mountains?|hills?)\b/.test(q)) it.add("stand");
    if (/\b(night|midnight|dark)\b/.test(q)) it.add("night");
    if (/^(help|\?|what can (you|i) (do|ask)|how does this work|examples?)/.test(q.trim())) it.add("help");
    return it;
  }

  // ---------- Working out answers from the data ----------

  const unitOf = (lat, lon) => C.Cartesian3.normalize(C.Cartesian3.fromDegrees(lon, lat, 0), new C.Cartesian3());
  function placeAt(place, t) {
    // where a present-day spot is drawn at time t (it rides on the plate of its nearest city)
    const p = place.plate !== undefined ? { unit: unitOf(place.lat, place.lon), plate: place.plate } : E.placeOf(place.lat, place.lon);
    const v = E.movedUnit(p.plate, p.unit, t);
    const [lat, lon] = E.unitToDeg(v);
    return { v, lat, lon, unit: p.unit, plate: p.plate };
  }
  const arcKm = (a, b) => Math.acos(Math.max(-1, Math.min(1, C.Cartesian3.dot(a, b)))) * 6371;
  const degNS = (lat) => `${Math.abs(lat).toFixed(0)}°${lat >= 0 ? "N" : "S"}`;
  const degEW = (lon) => `${Math.abs(lon).toFixed(0)}°${lon >= 0 ? "E" : "W"}`;
  function compass(az) {
    const names = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
    return names[Math.round((((az % 360) + 360) % 360) / 45) % 8];
  }
  function whenPhrase(t) {
    const w = E.whenText(t);
    return w === "today" ? "today" : w;
  }
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const label = (place) => esc(place.label || place.name);

  // Elevation (m, relative to that era's sea) under a unit vector on a keyframe map
  function elevOn(data, v) {
    const [lat, lon] = E.unitToDeg(v);
    return E.elevAt(data, lon, lat);
  }
  // Walk east and west along the ground from v until the land/sea changes
  function coastDistances(data, v, sea) {
    const east = C.Cartesian3.normalize(C.Cartesian3.cross(C.Cartesian3.UNIT_Z, v, new C.Cartesian3()), new C.Cartesian3());
    const startH = elevOn(data, v) - sea;
    const land = startH >= 0;
    const out = { land, height: startH };
    const q = new C.Cartesian3(), a = new C.Cartesian3(), b = new C.Cartesian3();
    for (const [key, sign] of [["east", 1], ["west", -1]]) {
      out[key] = null;
      for (let d = 20; d <= 6000; d += 20) {
        const r = d / 6371;
        C.Cartesian3.multiplyByScalar(v, Math.cos(r), a);
        C.Cartesian3.multiplyByScalar(east, sign * Math.sin(r), b);
        C.Cartesian3.add(a, b, q);
        const h = elevOn(data, q) - sea;
        if ((h >= 0) !== land) { out[key] = d; break; }
      }
    }
    return out;
  }
  function stepData(t) {
    const step = E.steps[E.nearestStepIndex(t)];
    return E.loadData(step).then((data) => ({ step, data }));
  }
  function seaNear(t) {
    // ±50,000-year scale: Spratt & Lisiecki (2016) sea level, metres relative to today
    const s = E.seaLevels;
    if (!s || t <= 0) return 0;
    const k = (t * 1e6) / 1000, i = Math.min(s.length - 2, Math.floor(k)), f = k - i;
    return s[i] * (1 - f) + s[i + 1] * f;
  }
  // Rough published ranges of global sea level relative to today, by age (Ma):
  // Haq (2014) and Miller et al. (2005, 2020), smoothed. Estimates differ widely.
  const SEA_RANGES = [
    [2.6, -120, 10, "Ice ages came and went, so the sea swung between about 120 m lower and a few metres higher than today."],
    [5, 10, 25, null], [15, 20, 50, null], [34, 30, 80, null], [50, 50, 100, null], [66, 50, 150, null], [90, 100, 250, null],
    [120, 50, 150, null], [150, 50, 150, null], [200, 0, 50, null], [250, -20, 50, null], [300, -50, 100, null], [450, 100, 250, null], [541, 50, 200, null],
  ];
  function seaRange(t) {
    if (t <= 2.6) return { lo: -120, hi: 10, note: SEA_RANGES[0][3] };
    if (t > 541) return null;
    for (let i = 1; i < SEA_RANGES.length; i++) {
      const [t1, lo1, hi1] = SEA_RANGES[i];
      if (t <= t1) {
        const [t0, lo0, hi0] = SEA_RANGES[i - 1];
        const u = (t - t0) / (t1 - t0);
        return { lo: Math.round((lo0 + u * (lo1 - lo0)) / 10) * 10, hi: Math.round((hi0 + u * (hi1 - hi0)) / 10) * 10 };
      }
    }
    return null;
  }

  // ---------- Answers ----------

  async function answerWhere(place, t) {
    const now = placeAt(place, 0), then = placeAt(place, t);
    const plat = E.paleoLatitude(then.v, t);
    const moved = arcKm(now.v, then.v);
    const near = E.nearestCity(then.v, place.index !== undefined ? place.index : -1);
    const n = E.cityData.cities[near.index];
    const nearText = near.km < 400 ? `close to where ${esc(n[0])} (${esc(n[2])}) is today` : `about ${fmt(round100(near.km))} km from where ${esc(n[0])} (${esc(n[2])}) is today`;
    if (Math.abs(t) < 1e-4) return `<p>Today ${label(place)} is at ${degNS(place.lat)}, ${E.band(place.lat)}.</p>`;
    const verb = t > 0 ? "was" : "will be";
    return `<p>${cap(whenPhrase(t))}, ${label(place)} ${verb} at about <b>${degNS(plat)}</b>, ${E.band(plat)}, ${nearText}. ${t > 0 ? `It has travelled about <b>${fmt(round100(moved))} km</b> since then.` : `That's about <b>${fmt(round100(moved))} km</b> from where it is now.`}</p>`;
  }

  async function answerCoast(place, t) {
    if (Math.abs(t) < 1e-4) return `<p>Pick a time to compare with, for example "how far has the coast of ${label(place)} moved since 66 million years ago?"</p>`;
    const now = placeAt(place, 0), then = placeAt(place, t);
    const moved = arcKm(now.v, then.v);
    let dlon = then.lon - now.lon;
    if (dlon > 180) dlon -= 360; if (dlon < -180) dlon += 360;
    const midLat = (then.lat + now.lat) / 2;
    const dEast = dlon * Math.cos((midLat * Math.PI) / 180) * KM_PER_DEG, dNorth = (then.lat - now.lat) * KM_PER_DEG;
    const ew = Math.abs(dEast) < 50 ? "" : `<b>${fmt(round100(Math.abs(dEast)))} km ${dEast > 0 ? "east" : "west"}</b>`;
    const ns = Math.abs(dNorth) < 50 ? "" : `<b>${fmt(round100(Math.abs(dNorth)))} km ${dNorth > 0 ? "north" : "south"}</b>`;
    const parts = [ew, ns].filter(Boolean).join(" and ");
    const verb = t > 0 ? "sat" : "will sit";
    let html = `<p><b>How far the land moved.</b> ${cap(whenPhrase(t))} ${label(place)} ${verb} ${parts || "almost exactly"} ${parts ? "of" : "at"} where it is today on the globe, about ${fmt(round100(moved))} km in a straight line. ${t > 0 ? `So since then the whole coast has shifted ${dEast > 50 ? "west" : dEast < -50 ? "east" : ""}${Math.abs(dEast) > 50 && Math.abs(dNorth) > 50 ? " and " : ""}${dNorth > 50 ? "south" : dNorth < -50 ? "north" : ""} by that much, carried by its plate.` : ""}</p>`;
    // where the sea was then, east and west of the spot, versus today
    const [{ data: dThen, step: sThen }, { data: dNow, step: sNow }] = await Promise.all([stepData(t), stepData(0)]);
    const sea = Math.abs(t) < E.NEAR_MAX ? seaNear(t) : 0;
    const vThen = E.movedUnit(then.plate, then.unit, sThen.time);
    const vNow = E.movedUnit(now.plate, now.unit, sNow.time);
    const a = coastDistances(dThen, vThen, sea), b = coastDistances(dNow, vNow, 0);
    const side = (x, key) => (x[key] === null ? "more than 6,000 km" : `${fmt(Math.round(x[key] / 10) * 10)} km`);
    if (!a.land) {
      html += `<p><b>Where the sea was.</b> ${cap(whenPhrase(t))} this spot ${t > 0 ? "was" : "will be"} <b>under the sea</b>, about ${fmt(round100(-a.height))} m deep${a.height > -300 ? " (a shallow sea over the continent)" : ""}. The nearest land ${t > 0 ? "was" : "will be"} ${side(a, "west")} to the west and ${side(a, "east")} to the east. Today it is ${b.land ? `dry land ${fmt(round100(b.height))} m above sea level` : `${fmt(round100(-b.height))} m under the sea`}.</p>`;
    } else {
      html += `<p><b>Where the coast was.</b> ${cap(whenPhrase(t))} the sea ${t > 0 ? "was" : "will be"} ${side(a, "west")} to the west and ${side(a, "east")} to the east of this spot. Today it is ${side(b, "west")} west and ${side(b, "east")} east${b.land ? "" : " (today the spot is under the sea)"}.</p>`;
    }
    // how much of today's land around here was under water then
    const share = floodedShare(place, dThen, sThen, sea);
    if (share) html += `<p>Of the ${share.n} big cities ${share.label} in my list, <b>${share.wet}</b> stand on ground that ${t > 0 ? "was" : "will be"} under the sea ${whenPhrase(t)}.</p>`;
    html += `<p class="muted">Distances are on the 1° elevation grid (about 110 km), measured along the ${t > 0 ? "past" : "future"} map's east–west line.</p>`;
    return html;
  }
  function floodedShare(place, data, step, sea) {
    const cd = E.cityData;
    let idx = [];
    if (place.kind === "country") idx = cd.cities.map((c, i) => (fold(c[2]).startsWith(fold(place.name).slice(0, 10)) ? i : -1)).filter((i) => i >= 0);
    else {
      const u = unitOf(place.lat, place.lon);
      cd.unit.forEach((cu, i) => { if (arcKm(u, cu) < 600) idx.push(i); });
    }
    if (idx.length < 4) return null;
    let wet = 0;
    for (const i of idx) {
      const c = cd.cities[i];
      const v = E.movedUnit(c[6], cd.unit[i], step.time);
      if (elevOn(data, v) - sea < 0) wet++;
    }
    return { n: idx.length, wet, label: place.kind === "country" ? `in today's ${esc(place.name)}` : `within 600 km of ${esc(place.name)}` };
  }

  function answerSea(t, place) {
    if (Math.abs(t) < 1e-4) return "<p>Sea level today is the zero line. Ask about a time, for example \"how much lower was the sea in the last ice age?\"</p>";
    if (t < 0) {
      return `<p><b>Sea level.</b> Nobody can say what sea level will be ${whenPhrase(t)}; it depends on how much ice is left on land. The globe keeps today's sea level for the future. (If all of today's ice melted, the sea would rise about 70 m.)</p>`;
    }
    if (t < E.NEAR_MAX) {
      const s = seaNear(t);
      return `<p><b>Sea level.</b> ${cap(whenPhrase(t))} the sea was about <b>${fmt(Math.abs(s))} m ${s < 0 ? "lower" : "higher"}</b> than today (Spratt &amp; Lisiecki 2016). ${s < -60 ? "Huge ice sheets locked up the water, so shallow seas were dry land." : ""}</p>`;
    }
    const r = seaRange(t);
    if (!r) return `<p><b>Sea level.</b> Before about 540 million years ago there's no reliable record of global sea level.</p>`;
    if (r.note) return `<p><b>Sea level.</b> ${r.note}</p>`;
    const word = (x) => (x >= 0 ? `${fmt(x)} m higher` : `${fmt(-x)} m lower`);
    const range = r.lo >= 0 ? `about <b>${fmt(r.lo)}–${fmt(r.hi)} m higher</b> than today` : `somewhere between ${word(r.lo)} and ${word(r.hi)} than today`;
    return `<p><b>Sea level.</b> ${cap(whenPhrase(t))} global sea level was ${range}. That's a rough range from published reconstructions (Haq 2014; Miller et al. 2005), which disagree by tens of metres. ${r.lo > 40 ? "With little or no ice at the poles and young, buoyant sea floor, shallow seas spread over the low parts of continents." : ""} The map's coastlines for this time come from the PALEOMAP reconstruction, which already includes the flooding.</p>`;
  }

  function answerPole(place, t) {
    const now = placeAt(place, 0), then = placeAt(place, t);
    const plat = E.paleoLatitude(then.v, t);
    const toN = (90 - plat) * KM_PER_DEG, toS = (90 + plat) * KM_PER_DEG;
    const todayN = (90 - place.lat) * KM_PER_DEG;
    const verb = t > 0 ? "was" : t < 0 ? "will be" : "is";
    let html = `<p><b>True north.</b> ${cap(whenPhrase(t))} ${label(place)} ${verb} at about ${degNS(plat)}, so about <b>${fmt(round100(toN))} km from the true North Pole</b> (the spin axis) and ${fmt(round100(toS))} km from the South Pole.${Math.abs(t) > 1e-4 ? ` Today it's ${fmt(round100(todayN))} km from the North Pole, so that's ${fmt(round100(Math.abs(todayN - toN)))} km ${toN < todayN ? "closer" : "farther"}.` : ""}</p>`;
    if (Math.abs(t) < 0.0003) {
      const year = new Date().getUTCFullYear();
      const dp = E.dipPolesAt(year);
      if (dp) {
        const km = arcKm(now.v, unitOf(dp.n[0], dp.n[1]));
        html += `<p><b>Magnetic north.</b> Right now the north magnetic pole (where a compass needle points straight down) is at ${degNS(dp.n[0])}, ${degEW(dp.n[1])}, about <b>${fmt(round100(km))} km</b> from ${label(place)}. It drifts tens of kilometres a year, currently towards Siberia (IGRF-14).</p>`;
      }
    } else {
      const pol = E.polarityAt(t);
      html += `<p><b>Magnetic north.</b> Averaged over a few thousand years the magnetic poles sit on the spin axis, so magnetic north ${t < 0 ? "will also be" : t > 0 ? "was also" : "is also"} about <b>${fmt(round100(toN))} km</b> away on average, but at any moment it wanders 10–20° (up to about 2,000 km) around it. `;
      if (pol === -1) html += `And ${whenPhrase(t)} the field was <b>reversed</b>${E.chronAt(t) ? "" : ""}: a compass needle would have pointed to the <b>south</b> pole instead.</p>`;
      else if (pol === 1) html += `The field had today's direction then (normal polarity${E.chronAt(t) ? `, chron ${esc(E.chronAt(t))}` : ""}), so a compass would point north as it does now.</p>`;
      else html += t < 0 ? `Whether the field will be flipped by then can't be known: it reverses at random, every few hundred thousand years on average.</p>` : `Whether the field was flipped then isn't recorded (the sea-floor record reaches back about 157 million years).</p>`;
    }
    return html;
  }

  function skyHtml(rep, place, t, askedNow) {
    const hh = Math.floor(rep.lst), mm = Math.floor((rep.lst - hh) * 60);
    const clock = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    const height = rep.eye > 1 ? `${fmt(rep.eye)} m above sea level` : "at sea level";
    let html = `<p><b>Standing ${/^the middle/.test(place.label || "") ? "in " : place.kind === "here" ? "on " : "at "}${label(place)}</b>, ${whenPhrase(t)}, ${height}. From that height the horizon dips ${rep.dip.toFixed(1)}° below level${rep.highestHorizon > 0.3 ? `, and the highest hills or mountains around rise ${rep.highestHorizon.toFixed(1)}° above level` : rep.hidden ? ", and distant high ground hides a few stars right at the horizon" : ", and the land around is flat enough not to hide any stars"}. Local time is ${clock}.</p>`;
    if (rep.sunAlt > -6) {
      html += `<p>The Sun is ${rep.sunAlt > 0 ? "up" : "just below the horizon"}, so ${rep.sunAlt > 0 ? "no stars are visible right now" : "only the brightest stars show"}. Tap <b>Show me midnight</b> to see the night sky from here.</p>`;
      if (rep.sunAlt > 0) return html;
    }
    const visible = rep.stars.filter((s) => s.up && !s.hidden && s.alt > 0).sort((a, b) => a.mag - b.mag);
    const blocked = rep.stars.filter((s) => s.hidden).sort((a, b) => a.mag - b.mag);
    const starText = visible.slice(0, 8).map((s) => `<b>${esc(s.name)}</b> (${s.alt < 15 ? "low in the" : s.alt > 60 ? "high in the" : ""} ${compass(s.az)}, ${s.alt.toFixed(0)}° up)`.replace("( ", "("));
    if (starText.length) html += `<p><b>Brightest stars you'd see:</b> ${starText.join(", ")}.</p>`;
    const cons = rep.constellations.filter((c) => c.rank <= 2 && c.alt > 15 && !c.hidden).sort((a, b) => b.alt - a.alt).slice(0, 8).map((c) => esc(c.name));
    if (cons.length) html += `<p><b>Constellations up:</b> ${cons.join(", ")}.</p>`;
    html += `<p>In all, ${fmt(rep.up)} of the 2,850 brightest stars are above your horizon${rep.hidden ? `, and ${fmt(rep.hidden)} more are hidden ${rep.highestHorizon > 0.3 ? "behind hills and mountains" : "by the land at the horizon"}${blocked.length ? ` (including ${blocked.slice(0, 3).map((s) => esc(s.name)).join(", ")})` : ""}` : ""}.</p>`;
    const p = rep.poleAlt;
    html += `<p>The celestial ${p >= 0 ? "north" : "south"} pole is ${Math.abs(p).toFixed(0)}° above the ${p >= 0 ? "northern" : "southern"} horizon, the same as the latitude of this spot ${whenPhrase(t) === "today" ? "today" : "then"}.${p >= 0 && Math.abs(t) < 0.002 ? " Polaris marks it." : ""}</p>`;
    if (t > 0.5) html += `<p class="muted">Star positions are today's: over ${fmt(t)} million years the stars drift around the galaxy, so the real sky then looked different. What is right is which part of the sky faced this spot, set by its latitude and the tilt of Earth's axis.</p>`;
    else if (t < -0.5) html += `<p class="muted">Star positions are today's; in ${fmt(-t)} million years the stars will have drifted, so treat this as which part of today's sky would face the spot.</p>`;
    return html;
  }

  async function waitForGround() {
    for (let i = 0; i < 40; i++) {
      const g = E.ground;
      if (g && g.obs && g.profile && g.lst !== undefined) return true;
      await sleep(100);
    }
    return false;
  }

  // ---------- Running a question ----------

  const HELP = `<p>I can move the globe and work things out from its data. Try:</p><ul>
    <li>Which stars would I see from Ranchi tonight?</li>
    <li>Show me America 66 million years ago. How far did the coast move, and how high was the sea?</li>
    <li>How far will Ranchi be from true north and magnetic north 20 million years from now?</li>
    <li>Where was Mumbai when the dinosaurs died?</li>
    <li>How much lower was the sea 20,000 years ago?</li></ul>
    <p class="muted">Name a city, a country, or say "here" after tapping a spot or standing on the ground. Times can be in years, thousands or millions of years, ago or from now.</p>`;

  async function ask(raw) {
    const q = fold(raw).replace(/[’‘]/g, "'");
    const intents = parseIntents(q);
    if (intents.has("help") || q.trim().length < 2) return { html: HELP };
    await E.loadCities();
    if (!cityIndex) {
      cityIndex = new Map();
      E.cityData.cities.forEach((c, i) => { const k = fold(c[0]); if (!cityIndex.has(k)) cityIndex.set(k, i); });
    }
    const tm = parseTime(q);
    let place = await parsePlace(q, raw);
    if (place && place.kind === "unknown-here") {
      return { html: "<p>Where's \"here\"? Tap a spot on the globe first (or choose <b>Stand here</b>), or name a city or country, for example \"stars from Pune\".</p>" };
    }
    // Nothing recognised as a question: guess from what was found
    if (!intents.size || (intents.size === 1 && intents.has("show"))) {
      if (place) intents.add("where");
      else if (!tm) return { html: `<p>Sorry, I didn't catch a place, a time or a question there.</p>${HELP}` };
    }
    let t = tm ? tm.t : E.time;
    // keep times inside what the globe can show
    const deepMin = E.tMinDeep, deepMax = E.tMaxDeep;
    const notes = [];
    if (t > deepMax) { notes.push(`The globe goes back ${fmt(deepMax)} million years, so I used that.`); t = deepMax; }
    if (t < deepMin) { notes.push(`The globe looks ahead ${fmt(-deepMin)} million years at most, so I used that.`); t = deepMin; }
    const wantNear = Math.abs(t) < E.NEAR_MAX && Math.abs(t) > 1e-4;
    const buttons = [];

    // 1. time
    E.stopJourney(); E.stopPlaying();
    if (wantNear && E.scale !== "near") E.setScale("near");
    else if (!wantNear && Math.abs(t) > 1e-4 && E.scale === "near") E.setScale("deep");
    if (Math.abs(E.time - t) > 1e-6) await E.setTime(t);

    // 2. what to show
    const wantsSky = intents.has("sky") || (intents.has("stand") && !intents.has("coast") && !intents.has("pole"));
    const skyPlace = place || (E.ground ? { kind: "here", name: "this spot", lat: E.ground.todayLat, lon: E.ground.todayLon } : null);
    if (place && (intents.has("show") || intents.has("where") || intents.has("coast") || intents.has("pole")) && !(wantsSky && !intents.has("show"))) {
      if (E.ground) E.exitGround();
      const at = placeAt(place, t);
      await E.flyTo(at.lat, at.lon, place.kind === "country" || place.kind === "region" ? 9000 : 7000, 2);
    }
    if (intents.has("pole")) E.showPoles();

    // 3. answers
    let html = "";
    if (notes.length) html += `<p class="muted">${notes.join(" ")}</p>`;
    if (!place && !wantsSky && (intents.has("coast") || intents.has("pole") || intents.has("where"))) {
      html += "<p>Which place do you mean? Name a city or country, or tap a spot on the globe and say \"here\".</p>";
    }
    if (place && intents.has("where") && !intents.has("coast")) html += await answerWhere(place, t);
    if (place && intents.has("coast")) html += await answerCoast(place, t);
    if (intents.has("sea")) html += answerSea(t, place);
    if (place && intents.has("pole")) html += answerPole(place, t);

    if (wantsSky) {
      if (!skyPlace) html += "<p>To see the sky, name a place (\"stars from Pune\") or tap a spot on the globe and ask again with \"here\".</p>";
      else {
        E.showStars();
        if (place && intents.has("show") && !E.ground) await sleep(400);
        const sameSpot = E.ground && Math.abs(E.ground.todayLat - skyPlace.lat) < 0.01 && Math.abs(E.ground.todayLon - skyPlace.lon) < 0.01;
        if (!sameSpot) E.enterGround(skyPlace.lat, skyPlace.lon);
        await waitForGround();
        let rep = E.groundSkyReport();
        if (rep && (intents.has("night") || (rep.sunAlt > 0 && !/right now|at this (point|moment)|currently|now\b/.test(q)))) {
          E.groundMidnight();
          await sleep(150);
          rep = E.groundSkyReport();
        }
        if (rep) {
          html += skyHtml(rep, skyPlace, t);
          if (rep.sunAlt > -6) buttons.push(["🌙 Show me midnight", () => { E.groundMidnight(); setTimeout(() => run("Which stars would I see here?", true), 200); }]);
          buttons.push(["🌍 Back to the globe", () => E.exitGround()]);
        } else html += "<p>Sorry, the ground view didn't load in time. Try asking again.</p>";
      }
    }
    if (!html) html = place ? await answerWhere(place, t) : `<p>${cap(whenPhrase(t))}. ${HELP}</p>`;
    return { html, buttons };
  }

  // ---------- Chat panel ----------

  const panel = $("chat"), log = $("chat-log"), form = $("chat-form"), input = $("chat-input");
  let busy = false, greeted = false;

  function add(role, html, buttons = []) {
    const div = document.createElement("div");
    div.className = `msg ${role}`;
    div.innerHTML = html;
    if (buttons.length) {
      const row = document.createElement("div");
      row.className = "msg-actions";
      for (const [label, fn] of buttons) {
        const b = document.createElement("button");
        b.type = "button"; b.textContent = label;
        b.addEventListener("click", fn);
        row.appendChild(b);
      }
      div.appendChild(row);
    }
    log.appendChild(div);
    // show the start of a long answer, not its end
    log.scrollTop = role === "bot" && div.offsetHeight > log.clientHeight * 0.8 ? div.offsetTop - 6 : log.scrollHeight;
    return div;
  }
  function suggestions() {
    const city = E && E.home ? E.home.city[0] : "Ranchi";
    return [
      `Which stars would I see from ${city} tonight?`,
      "Turn the globe to 66 million years ago with America in focus, show me the night sky, and tell me how far the coastline shifted east or west and how much higher the sea was",
      `How far will ${city} be from true north and magnetic north 20 million years from now?`,
      "Where was Mumbai when the dinosaurs died?",
    ];
  }
  function greet() {
    if (greeted) return;
    greeted = true;
    const div = add("bot", "<p>Ask me about any place and time. I'll turn the globe there and work out the answer from the map's own data. This runs on your device, free.</p>");
    const row = document.createElement("div");
    row.className = "chips";
    for (const s of suggestions()) {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = s;
      b.addEventListener("click", () => run(s));
      row.appendChild(b);
    }
    div.appendChild(row);
  }
  async function run(text, quiet) {
    if (busy || !E) return;
    busy = true;
    if (!quiet) add("you", esc(text));
    const thinking = add("bot thinking", "<p>Working it out…</p>");
    try {
      const { html, buttons } = await ask(text);
      thinking.remove();
      add("bot", html, buttons);
    } catch (e) {
      console.error(e);
      thinking.remove();
      add("bot", "<p>Sorry, something went wrong working that out. Try rephrasing it.</p>");
    }
    busy = false;
  }
  function open() {
    panel.hidden = false;
    document.body.classList.add("chat-open");
    greet();
    if (!matchMedia("(pointer: coarse)").matches) input.focus();
  }
  function close() {
    panel.hidden = true;
    document.body.classList.remove("chat-open");
  }
  document.querySelectorAll(".ask-open").forEach((b) => b.addEventListener("click", () => (panel.hidden ? open() : close())));
  $("chat-close").addEventListener("click", close);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    if (matchMedia("(pointer: coarse)").matches) input.blur();
    run(text);
  });
  // keyboard shortcut: "/" opens the Ask box
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !/input|textarea|select/i.test(document.activeElement.tagName)) { e.preventDefault(); open(); }
    else if (e.key === "Escape" && !panel.hidden && document.activeElement === input) close();
  });

  function ready() {
    E = window.EarthAPI;
    C = E.Cesium;
    window.__ask = (text) => run(text); // for tests
    if (window.innerWidth <= 720) input.placeholder = "Ask about a place and time…";
    if (new URLSearchParams(location.search).has("ask")) open();
  }
  if (window.EarthAPI) ready();
  else window.addEventListener("earth-ready", ready, { once: true });
})();
