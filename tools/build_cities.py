"""Cities for "Where was my home?": names, today's position and the plate each sits on,
plus that plate's rotation at every keyframe, so the viewer can move any city through time.

Usage: python build_cities.py MODEL_DIR ne_10m_populated_places_simple.geojson DATA_DIR

Writes DATA_DIR/cities.json:
  {"times": [keyframe times, Ma, newest first],
   "cities": [[name, region, country, lat, lon, population, plate index], ...],
   "rot": [[x, y, z, w] per keyframe, per plate index] (present-day -> that time)}
Cities: populations of 150,000 or more, plus capitals (Natural Earth, public domain).
Future rotations continue each plate's last 10 Myr of motion, as in build_data.py.
"""
import glob
import json
import os
import sys

import pygplates
from shapely import STRtree, make_valid
from shapely.geometry import Point, Polygon

STAGE = 10.0
MIN_POP = 150000

model_dir, places_path, data_dir = sys.argv[1:4]


def files(sub, pattern="*.gpml*"):
    return sorted(glob.glob(os.path.join(model_dir, sub, pattern)))


rotation_model = pygplates.RotationModel(files("Rotations", "*.rot"))
static_polygons = pygplates.FeatureCollection(files("StaticPolygons")[0])
wrapper = pygplates.DateLineWrapper()
shapes = []
for sp in static_polygons:
    if not sp.is_valid_at_time(0):
        continue
    for g in sp.get_geometries():
        for wp in wrapper.wrap(g, tessellate_degrees=0.5):
            pts = [(p.get_longitude(), p.get_latitude()) for p in wp.get_exterior_points()]
            if len(pts) >= 3:
                poly = make_valid(Polygon(pts))
                if not poly.is_empty:
                    shapes.append((poly, sp.get_reconstruction_plate_id()))
tree = STRtree([s for s, _ in shapes])


def plate_at(lon, lat):
    pt = Point(lon, lat)
    hits = [shapes[i] for i in tree.query(pt) if shapes[i][0].covers(pt)]
    if hits:
        return min(hits, key=lambda h: h[0].area)[1]
    # on a coast just outside every polygon: nearest one
    i = tree.nearest(pt)
    return shapes[i][1]


def future_rotation(pid, years_ahead):
    stage = rotation_model.get_rotation(0.0, pid, STAGE)
    if stage.represents_identity_rotation():
        return stage
    pole, angle = stage.get_euler_pole_and_angle()
    return pygplates.FiniteRotation(pole, angle * years_ahead / STAGE)


def quaternion(rot):
    if rot.represents_identity_rotation():
        return [0.0, 0.0, 0.0, 1.0]
    pole, angle = rot.get_euler_pole_and_angle()
    import math
    x, y, z = pole.to_xyz()
    s = math.sin(angle / 2)
    return [round(v, 7) for v in (x * s, y * s, z * s, math.cos(angle / 2))]


manifest = json.load(open(os.path.join(data_dir, "manifest.json")))
times = sorted((s["time"] for s in manifest["steps"]), reverse=True)

places = json.load(open(places_path))["features"]
cities, plates = [], {}
for f in places:
    p = f["properties"]
    pop = p.get("pop_max") or 0
    capital = "capital" in (p.get("featurecla") or "").lower()
    if pop < MIN_POP and not capital:
        continue
    lat, lon = p["latitude"], p["longitude"]
    pid = plate_at(lon, lat)
    if pid not in plates:
        plates[pid] = len(plates)
    cities.append([p["name"], p.get("adm1name") or "", p.get("adm0name") or "", round(lat, 3), round(lon, 3), int(pop), plates[pid]])

rot = []
for pid in plates:
    row = []
    for t in times:
        r = rotation_model.get_rotation(float(t), pid) if t >= 0 else future_rotation(pid, -t)
        row.append(quaternion(r))
    rot.append(row)

cities.sort(key=lambda c: -c[5])
json.dump({"times": times, "cities": cities, "rot": rot}, open(os.path.join(data_dir, "cities.json"), "w"), ensure_ascii=False, separators=(",", ":"))
print(len(cities), "cities on", len(plates), "plates")
