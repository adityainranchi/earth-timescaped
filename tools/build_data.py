"""Build static GeoJSON time slices for the EarthTimescaped globe.

Usage: python build_data.py MODEL_DIR COUNTRIES_GEOJSON OUT_DIR

MODEL_DIR is the Müller et al. (2022) plate model folder (Rotations/, Coastlines/,
ContinentalPolygons/, StaticPolygons/, Topologies/).
Past: reconstructed with pyGPlates every STEP Myr back to MAX_AGE.
Future: present geometry moved forward by extrapolating each plate's motion over
the last 10 Myr (a projection, not a prediction).
"""
import glob
import json
import math
import os
import sys

import pygplates
from shapely import STRtree, make_valid
from shapely.geometry import Polygon, shape

STEP = 5  # past keyframes (the PaleoDEMs come every 5 Myr)
FUTURE_STEP = 10
MAX_AGE = 1000
MID_AGE = 540  # every DEEP_STEP Myr up to here, then every ANCIENT_STEP
ANCIENT_STEP = 20
DENSE_AGE = 100  # every STEP Myr up to here, then every DEEP_STEP
DEEP_STEP = 10
FUTURE_MAX = 250
FUTURE_NEAR = 50  # every FUTURE_STEP Myr up to here, then every FUTURE_FAR_STEP (speculative)
FUTURE_FAR_STEP = 20
STAGE = 10.0  # Myr window used to extrapolate future motion
DECIMALS = 2

model_dir, countries_path, out_dir = sys.argv[1:4]
os.makedirs(out_dir, exist_ok=True)


def files(sub, pattern="*.gpml*"):
    return sorted(glob.glob(os.path.join(model_dir, sub, pattern)))


rotation_model = pygplates.RotationModel(files("Rotations", "*.rot"))
static_polygons = pygplates.FeatureCollection(files("StaticPolygons")[0])
coastlines = pygplates.FeatureCollection(files("Coastlines")[0])
continents = pygplates.FeatureCollection(files("ContinentalPolygons")[0])
topologies = [pygplates.FeatureCollection(f) for f in files("Topologies")]

# ---- Countries: present-day polygons, split by the plates they sit on ----
with open(countries_path) as fh:
    ne = json.load(fh)

wrapper = pygplates.DateLineWrapper()

# pygplates turns polygons split across plates into polylines, so the split is
# done here with shapely in lon/lat instead: each country piece gets the plate ID
# of the present-day static plate polygon it falls in.
plate_shapes = []
for sp in static_polygons:
    if not sp.is_valid_at_time(0):
        continue
    for g in sp.get_geometries():
        for wp in wrapper.wrap(g, tessellate_degrees=0.5):
            pts = [(p.get_longitude(), p.get_latitude()) for p in wp.get_exterior_points()]
            if len(pts) >= 3:
                poly = make_valid(Polygon(pts))
                if not poly.is_empty:
                    plate_shapes.append((poly, sp.get_reconstruction_plate_id()))
plate_tree = STRtree([s for s, _ in plate_shapes])


def polygons_of(geom):
    if isinstance(geom, Polygon):
        return [geom]
    if hasattr(geom, "geoms"):
        return [p for g in geom.geoms for p in polygons_of(g)]
    return []


def to_sphere_feature(poly, iso, plate_id):
    pts = [(lat, lon) for lon, lat in list(poly.exterior.coords)[:-1]]
    if len(pts) < 3:
        return None
    f = pygplates.Feature()
    f.set_geometry(pygplates.PolygonOnSphere(pts))
    f.set_name(iso)
    f.set_reconstruction_plate_id(plate_id)
    return f


country_features = []
country_index = []
for feat in ne["features"]:
    p = feat["properties"]
    iso = p.get("ADM0_A3") or p.get("ISO_A3")
    name = p.get("NAME") or p.get("ADMIN")
    country_index.append({"id": iso, "name": name, "continent": p.get("CONTINENT")})
    cshape = make_valid(shape(feat["geometry"]))
    covered = None
    for i in plate_tree.query(cshape):
        pshape, plate_id = plate_shapes[i]
        piece = cshape.intersection(pshape)
        for poly in polygons_of(piece):
            if poly.area < 1e-8:
                continue
            f = to_sphere_feature(poly, iso, plate_id)
            if f:
                country_features.append(f)
        covered = pshape if covered is None else covered.union(pshape)
    # Anything not inside a plate polygon (tiny gaps) stays fixed to its nearest plate.
    rest = cshape if covered is None else cshape.difference(covered)
    for poly in polygons_of(rest):
        if poly.area < 1e-2:
            continue
        idx = plate_tree.nearest(poly.representative_point())
        f = to_sphere_feature(poly, iso, plate_shapes[idx][1])
        if f:
            country_features.append(f)

country_features = pygplates.FeatureCollection(country_features)

# For the future projection each country moves as one block with its largest plate,
# so small, fast-moving terranes don't tear countries apart.
_area = {}
for f in country_features:
    key = (f.get_name(), f.get_reconstruction_plate_id())
    _area[key] = _area.get(key, 0) + f.get_geometry().get_area()
dominant_plate = {}
for (iso, pid), a in sorted(_area.items(), key=lambda kv: kv[1]):
    dominant_plate[iso] = pid


def r(x):
    return round(x, DECIMALS)


def to_geojson_geoms(geometry):
    """Wrap a pygplates geometry at the dateline and return GeoJSON geometries."""
    out = []
    if isinstance(geometry, pygplates.PolygonOnSphere):
        for wp in wrapper.wrap(geometry, tessellate_degrees=2):
            ring = [[r(p.get_longitude()), r(p.get_latitude())] for p in wp.get_exterior_points()]
            if len(ring) >= 3:
                ring.append(ring[0])
                out.append(("Polygon", [ring]))
    elif isinstance(geometry, pygplates.PolylineOnSphere):
        for wl in wrapper.wrap(geometry, tessellate_degrees=2):
            line = [[r(p.get_longitude()), r(p.get_latitude())] for p in wl.get_points()]
            if len(line) >= 2:
                out.append(("LineString", line))
    return out


SIMPLIFY = 0.04  # degrees; output polygons are simplified for fast drawing on the web


def simplify_ring(ring):
    if len(ring) < 8:
        return ring
    poly = Polygon(ring).simplify(SIMPLIFY, preserve_topology=True)
    if poly.is_empty or not isinstance(poly, Polygon):
        return ring
    out = [[r(x), r(y)] for x, y in poly.exterior.coords]
    return out if len(out) >= 4 else ring


def merge(geoms):
    kinds = {k for k, _ in geoms}
    if kinds == {"Polygon"}:
        return {"type": "MultiPolygon", "coordinates": [[simplify_ring(c[0])] for _, c in geoms]}
    if kinds == {"LineString"}:
        return {"type": "MultiLineString", "coordinates": [c for _, c in geoms]}
    raise ValueError(kinds)


def reconstruct(features, time):
    recon = []
    pygplates.reconstruct(features, rotation_model, recon, float(time))
    return [(rf.get_feature(), rf.get_reconstructed_geometry()) for rf in recon]


def future_rotation(plate_id, years_ahead):
    """Rotation that continues a plate's last-STAGE-Myr motion for years_ahead Myr."""
    stage = rotation_model.get_rotation(0.0, plate_id, STAGE)  # STAGE Ma -> present
    if stage.represents_identity_rotation():
        return stage
    pole, angle = stage.get_euler_pole_and_angle()
    return pygplates.FiniteRotation(pole, angle * years_ahead / STAGE)


def future_move(features, years_ahead, plate_of=None):
    out = []
    for f in features:
        if not f.is_valid_at_time(0):
            continue
        pid = plate_of(f) if plate_of else f.get_reconstruction_plate_id()
        rot = future_rotation(pid, years_ahead)
        for g in f.get_geometries():
            out.append((f, rot * g))
    return out


def collect(pairs, props_fn, group_key=None):
    """Turn (feature, geometry) pairs into GeoJSON features, optionally merged by key."""
    groups = {}
    order = []
    for feat, geom in pairs:
        geoms = to_geojson_geoms(geom)
        if not geoms:
            continue
        props = props_fn(feat)
        key = group_key(feat) if group_key else id(geom)
        if key not in groups:
            groups[key] = (props, [])
            order.append(key)
        groups[key][1].extend(geoms)
    out = []
    for key in order:
        props, geoms = groups[key]
        for kind in ("Polygon", "LineString"):
            part = [g for g in geoms if g[0] == kind]
            if part:
                out.append({"type": "Feature", "properties": props, "geometry": merge(part)})
    return out


def write(name, features):
    path = os.path.join(out_dir, name)
    with open(path, "w") as fh:
        json.dump({"type": "FeatureCollection", "features": features}, fh, separators=(",", ":"))
    return os.path.getsize(path)


def boundary_type(feature):
    t = feature.get_feature_type()
    if t == pygplates.FeatureType.gpml_mid_ocean_ridge:
        return "ridge"
    if t == pygplates.FeatureType.gpml_subduction_zone:
        return "subduction"
    if t == pygplates.FeatureType.gpml_transform:
        return "transform"
    return "other"


def plate_boundaries(time):
    shared = []
    pygplates.resolve_topologies(topologies, rotation_model, [], float(time), shared)
    out = []
    for sb in shared:
        kind = boundary_type(sb.get_feature())
        for sub in sb.get_shared_sub_segments():
            geoms = to_geojson_geoms(sub.get_resolved_geometry())
            if geoms:
                out.append({"type": "Feature", "properties": {"type": kind}, "geometry": merge(geoms)})
    return out


manifest = {"model": "Müller et al. 2022 (mantle reference frame)", "steps": []}
times = (list(range(-FUTURE_MAX, -FUTURE_NEAR, FUTURE_FAR_STEP)) + list(range(-FUTURE_NEAR, 0, FUTURE_STEP)) + list(range(0, DENSE_AGE + 1, STEP))
         + list(range(DENSE_AGE + DEEP_STEP, MID_AGE + 1, DEEP_STEP))
         + list(range(MID_AGE + ANCIENT_STEP, MAX_AGE + 1, ANCIENT_STEP)))
for t in sorted(times, key=lambda x: -x):  # 100 Ma .. 0 .. -50 (future)
    label = f"{t}Ma" if t >= 0 else f"plus{-t}Myr"
    if t >= 0:
        cty = reconstruct(country_features, t)
        cst = reconstruct(coastlines, t)
        con = reconstruct(continents, t)
    else:
        cty = future_move(country_features, -t, lambda f: dominant_plate[f.get_name()])
        cst = future_move(coastlines, -t)
        con = future_move(continents, -t)
    sizes = {
        "countries": write(f"countries_{label}.geojson",
                           collect(cty, lambda f: {"id": f.get_name()}, lambda f: f.get_name())),
        "coastlines": write(f"coastlines_{label}.geojson", collect(cst, lambda f: {})),
        "continents": write(f"continents_{label}.geojson", collect(con, lambda f: {})),
    }
    step = {"time": t, "label": label, "future": t < 0}
    if t >= 0:
        sizes["boundaries"] = write(f"boundaries_{label}.geojson", plate_boundaries(t))
    step["files"] = {k: f"{k}_{label}.geojson" for k in sizes}
    manifest["steps"].append(step)
    print(label, {k: f"{v/1e6:.2f}MB" for k, v in sizes.items()}, flush=True)

with open(os.path.join(out_dir, "countries_index.json"), "w") as fh:
    json.dump(sorted(country_index, key=lambda c: c["name"]), fh, ensure_ascii=False, indent=0)
with open(os.path.join(out_dir, "manifest.json"), "w") as fh:
    json.dump(manifest, fh, ensure_ascii=False, indent=1)

# ---- Country tracks: centre of each country's largest piece at every step ----
from shapely.geometry import shape as _shape

tracks = {}
for step in manifest["steps"]:
    with open(os.path.join(out_dir, step["files"]["countries"])) as fh:
        fc = json.load(fh)
    for f in fc["features"]:
        if f["geometry"]["type"] != "MultiPolygon":
            continue
        biggest = max(_shape(f["geometry"]).geoms, key=lambda p: p.area)
        c = biggest.representative_point() if not biggest.centroid.within(biggest) else biggest.centroid
        tracks.setdefault(f["properties"]["id"], []).append([step["time"], r(c.x), r(c.y)])
with open(os.path.join(out_dir, "tracks.json"), "w") as fh:
    json.dump(tracks, fh, separators=(",", ":"))
print("tracks", len(tracks))
