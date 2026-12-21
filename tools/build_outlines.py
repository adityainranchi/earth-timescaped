"""Today's country outlines as plain lines, for the "Today's countries" overlay.

Usage: python build_outlines.py countries_web.geojson data/outlines_today.json

Merges every country's outline into one set of lines (shared borders appear once),
drops small islands, simplifies them, adds points every degree (so long straight borders follow
the map, not a chord) and writes [[lon, lat], ...] lines rounded to 0.01 degrees.
"""
import json
import sys

from shapely.geometry import shape
from shapely.ops import linemerge, unary_union

TOLERANCE = 0.12
MIN_AREA = 1.0  # square degrees: smaller islands are left out to keep the overlay light

src, out = sys.argv[1:3]
feats = json.load(open(src))["features"]


def parts(geom):
    polys = list(geom.geoms) if geom.geom_type == "MultiPolygon" else [geom]
    big = max(polys, key=lambda p: p.area)
    return [p for p in polys if p.area >= MIN_AREA or p is big]


edges = unary_union([p.boundary for f in feats if f["geometry"] for p in parts(shape(f["geometry"]))])
merged = linemerge(edges)
lines = []
for ln in (merged.geoms if hasattr(merged, "geoms") else [merged]):
    ln = ln.simplify(TOLERANCE).segmentize(1.0)
    pts = [[round(x, 2), round(y, 2)] for x, y in ln.coords]
    if len(pts) >= 2:
        lines.append(pts)
json.dump({"lines": lines}, open(out, "w"), separators=(",", ":"))
print(len(lines), "lines,", sum(len(l) for l in lines), "points")
