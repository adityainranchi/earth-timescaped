"""Simplify Natural Earth countries for the web.

Usage: python prepare_countries.py ne_10m_admin_0_countries_ind.shp out.geojson

Simplifies borders to TOLERANCE degrees and drops tiny islands (keeping at least the
largest piece of every country), so each time step stays small and draws quickly.
"""
import sys

import geopandas as gpd
from shapely.geometry import MultiPolygon, Polygon

TOLERANCE = 0.04
MIN_AREA = 0.02  # square degrees (~250 km² at the equator)

src, out = sys.argv[1:3]
g = gpd.read_file(src)


def slim(geom):
    geom = geom.simplify(TOLERANCE, preserve_topology=True)
    parts = list(geom.geoms) if isinstance(geom, MultiPolygon) else [geom]
    parts = [p for p in parts if isinstance(p, Polygon) and not p.is_empty]
    if not parts:
        return None
    biggest = max(parts, key=lambda p: p.area)
    keep = [p for p in parts if p.area >= MIN_AREA or p is biggest]
    return MultiPolygon(keep)


g["geometry"] = g.geometry.apply(slim)
g = g[g.geometry.notna()]
g.to_file(out, driver="GeoJSON")
print(len(g), "countries")
