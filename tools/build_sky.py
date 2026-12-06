"""Compact star catalogue for the sky around the globe.

Usage: python3 -I tools/build_sky.py <d3-celestial data dir> <hygdata_v41.csv> data/

Source: d3-celestial by Olaf Frohn (BSD-3-Clause), https://github.com/ofrohn/d3-celestial
(stars.6.json: Hipparcos stars to magnitude 6; constellation lines and names; star names).
Proper motions: HYG database v4.1 (astronexus, CC BY-SA 4.0), matched by Hipparcos number.
Output data/sky.json:
  stars: [ra_deg, dec_deg, mag, bv, pmra, pmdec]  (magnitude <= MAG_LIMIT; proper motion mas/yr,
         pmra already multiplied by cos(dec))
  names: [ra_deg, dec_deg, mag, name, pmra, pmdec] for named stars brighter than NAME_MAG
  lines: [[abbr, [[ [ra, dec, pmra, pmdec], ... ], ...]], ...]
  constellations: [[abbr, name, ra_deg, dec_deg, rank]]
"""
import csv, json, os, sys

MAG_LIMIT = 5.5
NAME_MAG = 2.0
src, hyg_path, out = sys.argv[1:4]
pm = {}
with open(hyg_path, newline="", encoding="utf-8") as fh:
    for r in csv.DictReader(fh):
        if r["hip"]:
            pm[r["hip"]] = (round(float(r["pmra"] or 0), 1), round(float(r["pmdec"] or 0), 1))
load = lambda f: json.load(open(os.path.join(src, f), encoding="utf-8"))
ra = lambda lon: round(lon % 360.0, 3)

stars, names = [], []
star_names = load("starnames.json")
all_stars = load("stars.6.json")["features"]
for f in all_stars:
    mag = f["properties"]["mag"]
    if mag > MAG_LIMIT:
        continue
    lon, lat = f["geometry"]["coordinates"]
    pmra, pmdec = pm.get(str(f["id"]), (0.0, 0.0))
    try:
        bv = round(float(f["properties"].get("bv") or 0.6), 2)
    except ValueError:
        bv = 0.6
    stars.append([ra(lon), round(lat, 3), round(mag, 2), bv, pmra, pmdec])
    n = star_names.get(str(f["id"]), {}).get("name", "")
    if n and (mag <= NAME_MAG or n == "Polaris") and n != "Toliman":
        names.append([ra(lon), round(lat, 3), round(mag, 2), n, pmra, pmdec])

# Constellation line vertices are star positions: find each one's star for its proper motion
import math
grid = {}
for f in all_stars:
    x, y = f["geometry"]["coordinates"]
    grid.setdefault((round(x % 360.0), round(y)), []).append((x % 360.0, y, str(f["id"])))


def vertex_pm(x, y):
    x %= 360.0
    best, bd = (0.0, 0.0), 0.05
    for gx in (round(x) - 1, round(x), round(x) + 1):
        for gy in (round(y) - 1, round(y), round(y) + 1):
            for sx, sy, hip in grid.get((gx % 360, gy), []):
                d = math.hypot((sx - x) * math.cos(math.radians(y)), sy - y)
                if d < bd:
                    best, bd = pm.get(hip, (0.0, 0.0)), d
    return list(best)


lines = []
for f in load("constellations.lines.json")["features"]:
    lines.append([f["id"], [[[ra(x), round(y, 3)] + vertex_pm(x, y) for x, y in seg] for seg in f["geometry"]["coordinates"]]])

cons = []
for f in load("constellations.json")["features"]:
    p = f["properties"]
    x, y = p["display"][0], p["display"][1]
    cons.append([f["id"], p["name"], ra(x), round(y, 2), int(p["rank"])])

json.dump({"source": "d3-celestial (Olaf Frohn, BSD-3-Clause): Hipparcos bright stars, IAU constellations; proper motions from HYG v4.1 (CC BY-SA 4.0)",
           "stars": stars, "names": names, "lines": lines, "constellations": cons},
          open(os.path.join(out, "sky.json"), "w", encoding="utf-8"), separators=(",", ":"), ensure_ascii=False)
print(len(stars), "stars,", len(names), "named,", len(lines), "constellations")
