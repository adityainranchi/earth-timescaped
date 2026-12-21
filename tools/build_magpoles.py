"""Where the magnetic dip poles have actually been since 1900, from the IGRF.

Usage: python3 -I tools/build_magpoles.py <folder containing the ppigrf package> data/

Uses ppigrf (MIT) with IGRF-14 (IAGA, https://doi.org/10.5281/zenodo.14012302). For each year
1900..2030 (2026-2030 is IGRF's own forecast) it finds the north and south dip poles, where
the field points straight down/up (horizontal intensity zero), by a coarse grid search refined
around the minimum. Adds "dipPoles" to data/magnetic.json: [[year, nlat, nlon, slat, slon], ...].
"""
import datetime, json, os, sys

import numpy as np

sys.path.insert(0, sys.argv[1])
import ppigrf  # noqa: E402

out = sys.argv[2]


def horiz(lon, lat, date):
    be, bn, bu = ppigrf.igrf(lon, lat, 0.0, date)
    return np.hypot(np.asarray(be), np.asarray(bn)).squeeze()


def dip_pole(date, north):
    lat0, lat1 = (55.0, 90.0) if north else (-90.0, -55.0)
    lon0, lon1 = -180.0, 180.0
    step = 2.0
    for _ in range(5):
        lats = np.arange(lat0, lat1 + 1e-9, step)
        lons = np.arange(lon0, lon1 + 1e-9, step * 2)
        LON, LAT = np.meshgrid(lons, lats)
        h = horiz(LON.ravel(), LAT.ravel(), date)
        i = int(np.argmin(h))
        la, lo = LAT.ravel()[i], LON.ravel()[i]
        lat0, lat1 = max(-90, la - step * 2), min(90, la + step * 2)
        lon0, lon1 = lo - step * 4, lo + step * 4
        step /= 5
    return round(float(la), 2), round(float(((lo + 180) % 360) - 180), 2)


rows = []
for year in range(1900, 2031):
    d = datetime.datetime(year, 1, 1)
    nla, nlo = dip_pole(d, True)
    sla, slo = dip_pole(d, False)
    rows.append([year, nla, nlo, sla, slo])
    if year % 25 == 0 or year >= 2024:
        print(rows[-1], flush=True)

path = os.path.join(out, "magnetic.json")
m = json.load(open(path))
m["dipPoles"] = rows
m["dipSource"] = "IGRF-14 (IAGA) via ppigrf; dip poles found where horizontal field is zero; 2026-2030 is the IGRF forecast"
json.dump(m, open(path, "w"), separators=(",", ":"))
