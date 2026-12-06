"""Global sea level for the last 50,000 years, for the ±50,000-year timescale.

Usage: python3 -I tools/build_sealevel.py <spratt2016.txt> data/

Source: Spratt, R.M. & Lisiecki, L.E. (2016), A Late Pleistocene sea level stack, Climate of the
Past 12, 1079-1092 (NOAA Paleoclimatology, study 19982). Column SeaLev_shortPC1, 1-kyr steps.
The stack's zero is at 5 ka; its small positive values after that are within its error, so 0-5 ka is
set to today's level (0 m).
"""
import json, os, sys

src, out = sys.argv[1:3]
rows = []
for line in open(src, encoding="utf-8", errors="replace"):
    if line.startswith("#") or line.startswith("age"):
        continue
    parts = line.split()
    if len(parts) >= 2:
        rows.append((float(parts[0]), float(parts[1])))
rows.sort()
levels = [0.0 if age <= 5 else round(v, 1) for age, v in rows if age <= 60]
json.dump({"source": "Spratt & Lisiecki 2016 sea level stack (NOAA), relative to today", "stepYears": 1000, "metres": levels},
          open(os.path.join(out, "sealevel.json"), "w"), separators=(",", ":"))
print(levels[:25])
