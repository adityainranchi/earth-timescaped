"""Build per-time-step elevation grids that line up with the Müller et al. (2022) plate model.

Usage: python build_terrain.py MULLER_DIR PALEOMAP_DIR PALEODEM_PARQUET DATA_DIR

The PALEOMAP PaleoDEMs (Scotese & Wright 2018) give era-specific mountains, valleys and
sea floor, but they sit in the PALEOMAP plate model's frame. To place them on our
Müller et al. (2022) continents, each output grid point q at time t is mapped back:

  q (Müller, time t) --Müller plate rotation--> p0 (present day)
  p0 (present day)   --PALEOMAP plate rotation--> q' (PALEOMAP, time t)

and the elevation is sampled at q' in the PaleoDEM for time t. Points that sit on crust
that no longer exists today (so have no present-day position) sample the PaleoDEM at q.
Future steps carry today's DEM forward with the same plate extrapolation as build_data.py.

Output: elev_<label>.bin, Int16 little-endian metres, RES-degree grid, rows from 90N to
90S, columns from 180W to 180E (inclusive), plus a "terrain" block in manifest.json.

For smooth sliding between keyframes it also writes, per keyframe, plates_<label>.bin
(Uint16 index of the plate under every mesh vertex, mesh = every MESH_STRIDE-th grid
node) and one rotations.bin: Float32 unit quaternions [plate][time][x, y, z, w] taking
present-day positions to each whole Myr from -FUTURE_MAX to MAX_AGE.
"""
import glob
import json
import os
import sys

import numpy as np
import pyarrow.parquet as pq
import pygplates

RES = 0.5
STAGE = 10.0
MESH_STRIDE = 2  # mesh = 1 degree
MAX_AGE = 250
FUTURE_MAX = 50

muller_dir, paleomap_dir, dem_path, data_dir = sys.argv[1:5]

m_rot = pygplates.RotationModel(sorted(glob.glob(os.path.join(muller_dir, "Rotations", "*.rot"))))
m_static = pygplates.FeatureCollection(sorted(glob.glob(os.path.join(muller_dir, "StaticPolygons", "*.gpml*")))[0])
# Continental crust wins where moved plates overlap (e.g. ocean floor sliding under a continent).
m_cont = pygplates.FeatureCollection(sorted(glob.glob(os.path.join(muller_dir, "ContinentalPolygons", "*.gpml*")))[0])
p_rot = pygplates.RotationModel(os.path.join(paleomap_dir, "PALEOMAP_PlateModel.rot"))
p_static = pygplates.FeatureCollection(os.path.join(paleomap_dir, "PALEOMAP_PlatePolygons.gpml"))

# ---- PaleoDEMs: 1-degree grids, one per 5 Myr ----
table = pq.read_table(dem_path).to_pandas()
dems = {}
for age, grp in table.groupby("age_ma"):
    grp = grp.sort_values(["latitude", "longitude"], ascending=[False, True])
    w = grp.longitude.nunique()
    h = grp.latitude.nunique()
    grid = grp.elevation_m.to_numpy().reshape(h, w)
    lats = np.sort(grp.latitude.unique())[::-1]
    lons = np.sort(grp.longitude.unique())
    dems[int(age)] = (grid, lats, lons)


def sample(age, lon, lat):
    """Bilinear sample of the PaleoDEM for `age` at arrays lon/lat (degrees)."""
    grid, lats, lons = dems[age]
    lon = ((lon + 180.0) % 360.0) - 180.0
    fx = np.interp(lon, lons, np.arange(len(lons)))
    fy = np.interp(-lat, -lats, np.arange(len(lats)))
    x0 = np.clip(np.floor(fx).astype(int), 0, len(lons) - 2)
    y0 = np.clip(np.floor(fy).astype(int), 0, len(lats) - 2)
    dx, dy = fx - x0, fy - y0
    g = grid
    v = (g[y0, x0] * (1 - dx) * (1 - dy) + g[y0, x0 + 1] * dx * (1 - dy)
         + g[y0 + 1, x0] * (1 - dx) * dy + g[y0 + 1, x0 + 1] * dx * dy)
    return v


# Present-day PALEOMAP plate lookup
p_partitioner = pygplates.PlatePartitioner(p_static, p_rot, reconstruction_time=0.0)

lats = np.arange(90.0, -90.0 - 1e-9, -RES)
lons = np.arange(-180.0, 180.0 + 1e-9, RES)
LON, LAT = np.meshgrid(lons, lats)
H, W = LAT.shape


def future_rotation(plate_id, years_ahead):
    stage = m_rot.get_rotation(0.0, plate_id, STAGE)
    if stage.represents_identity_rotation():
        return stage
    pole, angle = stage.get_euler_pole_and_angle()
    return pygplates.FiniteRotation(pole, angle * years_ahead / STAGE)


def muller_partitioner(t, features):
    if t >= 0:
        return pygplates.PlatePartitioner(features, m_rot, reconstruction_time=float(t))
    moved = []
    for f in features:
        if not f.is_valid_at_time(0):
            continue
        rot = future_rotation(f.get_reconstruction_plate_id(), -t)
        g = f.get_geometry()
        if g is None:
            continue
        nf = pygplates.Feature()
        nf.set_geometry(rot * g)
        nf.set_reconstruction_plate_id(f.get_reconstruction_plate_id())
        moved.append(nf)
    # Geometries are already in place, so partition at time 0 with no rotation.
    return pygplates.PlatePartitioner(moved, pygplates.RotationModel([]), reconstruction_time=0.0)


def build(t):
    dem_age = max(t, 0)
    parts = [muller_partitioner(t, m_cont), muller_partitioner(t, m_static)]
    rot_cache, prot_cache = {}, {}
    plate_grid = np.zeros(LAT.size, dtype=np.int64)
    src_lon = LON.copy().ravel()
    src_lat = LAT.copy().ravel()
    flat_lat, flat_lon = LAT.ravel(), LON.ravel()
    for i in range(flat_lat.size):
        q = pygplates.PointOnSphere(float(flat_lat[i]), float(flat_lon[i]))
        hit = parts[0].partition_point(q) or parts[1].partition_point(q)
        if hit is None:
            continue
        pid = hit.get_feature().get_reconstruction_plate_id()
        plate_grid[i] = pid
        if pid not in rot_cache:
            if t >= 0:
                rot_cache[pid] = m_rot.get_rotation(float(t), pid).get_inverse()
            else:
                rot_cache[pid] = future_rotation(pid, -t).get_inverse()
        p0 = rot_cache[pid] * q
        if t <= 0:
            lat0, lon0 = p0.to_lat_lon()
            src_lat[i], src_lon[i] = lat0, lon0
            continue
        phit = p_partitioner.partition_point(p0)
        if phit is None:
            continue
        ppid = phit.get_feature().get_reconstruction_plate_id()
        if ppid not in prot_cache:
            prot_cache[ppid] = p_rot.get_rotation(float(dem_age), ppid)
        qp = prot_cache[ppid] * p0
        src_lat[i], src_lon[i] = qp.to_lat_lon()
    elev = sample(dem_age, src_lon, src_lat).reshape(H, W)
    return np.clip(np.round(elev), -11000, 9000).astype("<i2"), plate_grid.reshape(H, W)


manifest_path = os.path.join(data_dir, "manifest.json")
with open(manifest_path) as fh:
    manifest = json.load(fh)
plate_grids = {}
for step in manifest["steps"]:
    t = step["time"]
    if t > 0 and t not in dems:
        raise SystemExit(f"No PaleoDEM for {t} Ma")
    elev, plates = build(t)
    name = f"elev_{step['label']}.bin"
    elev.tofile(os.path.join(data_dir, name))
    step["files"]["elevation"] = name
    plate_grids[step["label"]] = plates[::MESH_STRIDE, ::MESH_STRIDE]
    print(step["label"], int(elev.min()), int(elev.max()), flush=True)

# ---- Plate motion for smooth sliding ----
plate_ids = sorted({0} | {int(p) for g in plate_grids.values() for p in np.unique(g)})
index_of = {pid: i for i, pid in enumerate(plate_ids)}
for step in manifest["steps"]:
    g = plate_grids[step["label"]]
    idx = np.vectorize(index_of.get)(g).astype("<u2")
    name = f"plates_{step['label']}.bin"
    idx.tofile(os.path.join(data_dir, name))
    step["files"]["plates"] = name

times = list(range(-FUTURE_MAX, MAX_AGE + 1))


def quaternion(rot):
    if rot.represents_identity_rotation():
        return (0.0, 0.0, 0.0, 1.0)
    pole, angle = rot.get_euler_pole_and_angle()
    x, y, z = pole.to_xyz()
    s_ = np.sin(angle / 2)
    return (x * s_, y * s_, z * s_, np.cos(angle / 2))


quats = np.zeros((len(plate_ids), len(times), 4), dtype="<f4")
for i, pid in enumerate(plate_ids):
    prev = None
    for j, t in enumerate(times):
        if pid == 0:
            q = (0.0, 0.0, 0.0, 1.0)
        elif t >= 0:
            q = quaternion(m_rot.get_rotation(float(t), pid))
        else:
            q = quaternion(future_rotation(pid, -t))
        q = np.array(q)
        if prev is not None and np.dot(q, prev) < 0:
            q = -q  # keep neighbouring quaternions on the same side for smooth interpolation
        quats[i, j] = q
        prev = q
quats.tofile(os.path.join(data_dir, "rotations.bin"))
manifest["motion"] = {
    "plates": plate_ids,
    "times": [times[0], times[-1]],
    "rotations": "rotations.bin",
    "meshStride": MESH_STRIDE,
    "meshWidth": int(plate_grids[manifest["steps"][0]["label"]].shape[1]),
    "meshHeight": int(plate_grids[manifest["steps"][0]["label"]].shape[0]),
}
print("plates", len(plate_ids))

manifest["terrain"] = {
    "format": "int16le",
    "width": W,
    "height": H,
    "resolutionDegrees": RES,
    "north": 90,
    "west": -180,
    "source": "PALEOMAP PaleoDEMs v2 (Scotese & Wright 2018, CC-BY-4.0), warped onto Müller et al. 2022 plates",
}
with open(manifest_path, "w") as fh:
    json.dump(manifest, fh, ensure_ascii=False, indent=1)
