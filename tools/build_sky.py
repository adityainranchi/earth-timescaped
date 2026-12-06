"""Compact star catalogue for the sky around the globe.

Usage: python3 -I tools/build_sky.py <d3-celestial data dir> data/

Source: d3-celestial by Olaf Frohn (BSD-3-Clause), https://github.com/ofrohn/d3-celestial
(stars.6.json: Hipparcos stars to magnitude 6; constellation lines and names; star names).
Output data/sky.json:
  stars: [ra_deg, dec_deg, mag, bv]  (magnitude <= MAG_LIMIT)
  names: [ra_deg, dec_deg, mag, name] for named stars brighter than NAME_MAG
  lines: [[abbr, [[ [ra,dec], ... ], ...]], ...]
  constellations: [[abbr, name, ra_deg, dec_deg, rank]]
"""
import json, os, sys

MAG_LIMIT = 5.5
NAME_MAG = 2.0
src, out = sys.argv[1:3]
load = lambda f: json.load(open(os.path.join(src, f), encoding="utf-8"))
ra = lambda lon: round(lon % 360.0, 3)

stars, names = [], []
star_names = load("starnames.json")
for f in load("stars.6.json")["features"]:
    mag = f["properties"]["mag"]
    if mag > MAG_LIMIT:
        continue
    lon, lat = f["geometry"]["coordinates"]
    try:
        bv = round(float(f["properties"].get("bv") or 0.6), 2)
    except ValueError:
        bv = 0.6
    stars.append([ra(lon), round(lat, 3), round(mag, 2), bv])
    n = star_names.get(str(f["id"]), {}).get("name", "")
    if n and (mag <= NAME_MAG or n == "Polaris") and n != "Toliman":
        names.append([ra(lon), round(lat, 3), round(mag, 2), n])

lines = []
for f in load("constellations.lines.json")["features"]:
    lines.append([f["id"], [[[ra(x), round(y, 3)] for x, y in seg] for seg in f["geometry"]["coordinates"]]])

cons = []
for f in load("constellations.json")["features"]:
    p = f["properties"]
    x, y = p["display"][0], p["display"][1]
    cons.append([f["id"], p["name"], ra(x), round(y, 2), int(p["rank"])])

json.dump({"source": "d3-celestial (Olaf Frohn, BSD-3-Clause): Hipparcos bright stars, IAU constellations",
           "stars": stars, "names": names, "lines": lines, "constellations": cons},
          open(os.path.join(out, "sky.json"), "w", encoding="utf-8"), separators=(",", ":"), ensure_ascii=False)
print(len(stars), "stars,", len(names), "named,", len(lines), "constellations")
