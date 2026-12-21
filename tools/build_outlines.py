"""Today's coastlines and country borders as plain lines, for the "Today's countries" overlay.

Usage: python build_outlines.py countries_web.geojson data/outlines_today.json

Drops small islands, merges every country's outline (shared borders appear once) and
splits it into coastlines and land borders. Lines are simplified, given points every
degree (so long straight borders follow the map, not a chord) and written as
{"coast": [[[lon, lat], ...], ...], "borders": [...]} rounded to 0.01 degrees.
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


polys = [p for f in feats if f["geometry"] for p in parts(shape(f["geometry"]))]
edges = unary_union([p.boundary for p in polys])
coast = unary_union(polys).buffer(0).boundary
borders = edges.difference(coast.buffer(0.01))


def lines(geom):
    merged = linemerge(geom) if geom.geom_type == "MultiLineString" else geom
    res = []
    for ln in (merged.geoms if hasattr(merged, "geoms") else [merged]):
        if ln.geom_type != "LineString":
            continue
        ln = ln.simplify(TOLERANCE).segmentize(1.0)
        pts = [[round(x, 2), round(y, 2)] for x, y in ln.coords]
        if len(pts) >= 2:
            res.append(pts)
    return res


data = {"coast": lines(coast), "borders": lines(borders)}
json.dump(data, open(out, "w"), separators=(",", ":"))
for k, v in data.items():
    print(k, len(v), "lines,", sum(len(l) for l in v), "points")
