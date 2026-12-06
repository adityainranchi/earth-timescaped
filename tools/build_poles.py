"""Magnetic poles and polarity reversals for the viewer.

Usage: python3 -I tools/build_poles.py <muller2022 dir> <merdith2021 dir> <Gee_and_Kent2007_timescale.txt> data/

* Pole position: averaged over a few thousand years, Earth's magnetic field lines up with the
  spin axis (the "geocentric axial dipole"). Merdith et al. 2021 is the same plate model as
  Muller et al. 2022 but in a palaeomagnetic reference frame, so its north is that time-averaged
  magnetic north. The globe is drawn in the Muller 2022 mantle frame. Taking Africa's position
  in both gives the rotation from one frame to the other, and so where the magnetic poles sat
  over the mantle at each time (true polar wander). Future steps keep today's axis.
* Polarity: Gee & Kent (2007) timescale, 0 to 157.5 Ma (Cande & Kent 1995 + Channell et al. 1995).
  Older than that the sea-floor record is gone, so no sequence is given.
"""
import glob, json, os, re, sys
import numpy as np
import pygplates

muller_dir, merdith_dir, ts_file, out_dir = sys.argv[1:5]
m_rot = pygplates.RotationModel(sorted(glob.glob(os.path.join(muller_dir, "Rotations", "*.rot"))))
p_rot = pygplates.RotationModel(sorted(glob.glob(os.path.join(merdith_dir, "Rotations", "*.rot"))))

poles = []
for t in range(0, 1001):
    if t == 0:
        lat, lon = 90.0, 0.0
    else:
        rm = m_rot.get_rotation(float(t), 701, 0.0, 0)
        rp = p_rot.get_rotation(float(t), 701, 0.0, 0)
        north = (rm * rp.get_inverse()) * pygplates.PointOnSphere(90, 0)
        lat, lon = north.to_lat_lon()
    poles.append([t, round(lat, 2), round(lon, 2)])

# Gee & Kent table: "a-b<TAB>name<TAB>c-d<TAB>name" = normal interval, reverse interval
normal = []
for line in open(ts_file, encoding="utf-8", errors="replace"):
    m = re.match(r"\s*([\d.]+)-([\d.]+)\s+(\S+)", line)
    if m:
        normal.append([float(m.group(1)), float(m.group(2)), m.group(3)])
normal.sort()
# merge touching normal intervals
merged = []
for a, b, n in normal:
    if merged and abs(merged[-1][1] - a) < 1e-6:
        merged[-1][1] = b
    else:
        merged.append([a, b, n])
end = 157.53
out = {
    "source": "Pole: Merdith et al. 2021 palaeomagnetic frame mapped into the Muller et al. 2022 mantle frame via Africa. Polarity: Gee & Kent 2007 (Treatise on Geophysics).",
    "poles": poles,
    "normal": [[a, b, n] for a, b, n in merged],
    "recordEnds": end,
}
json.dump(out, open(os.path.join(out_dir, "magnetic.json"), "w"), separators=(",", ":"))
print(len(merged), "normal intervals; pole at 100 Ma:", poles[100], "250 Ma:", poles[250])
