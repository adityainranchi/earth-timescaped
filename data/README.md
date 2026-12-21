# EarthTimescaped data (step 1)

Static GeoJSON slices for the globe viewer. No backend needed: the site loads these files directly.

## Time steps
- Past: every 5 Myr from 100 Ma to today every 10 Myr from 540 Ma to 100 Ma and every 20 Myr from 1000 Ma to 540 Ma (`1000Ma` ... `0Ma`), reconstructed with pyGPlates. Before ~100 Ma the PaleoDEM sea floor is a flat placeholder depth (that is how the source data is). Before 540 Ma there are no PaleoDEMs: `build_terrain.py` draws continents as plain lowlands with shelves and an even ocean floor.
- Future: `plus10Myr` ... `plus50Myr` every 10 Myr, then `plus70Myr` ... `plus250Myr` every 20 Myr (shown as speculation). A **projection**: each plate keeps moving the way it moved over the last 10 Myr. Countries move as one block with their main plate. Collisions are not modelled, so in the far future some landmasses overlap (for example India slides under China's outline).

## Files per step (see `manifest.json`)
- `countries_<step>.geojson`: today's countries carried back/forward in time. Property `id` = ISO-style code (Natural Earth `ADM0_A3`). Countries that sit on more than one plate are split into pieces that move with their own plate.
- `boundaries_<step>.geojson` (past only): plate boundaries, property `type` = `ridge`, `subduction`, `transform` or `other`.
- 248 countries and territories, borders as shown on India's official maps (all of Jammu & Kashmir and Ladakh inside India). Parts of a country on another plate move with that plate, so in the deep past northern Ladakh travels with Asia.
- `countries_index.json`: list of countries (`id`, `name`, `continent`) for the picker.

Coordinates are lon/lat (WGS84), split at the dateline.

- `elev_<step>.bin`: elevation in metres (Int16, little-endian) on a 0.5° grid, rows 90N→90S, columns 180W→180E; size and layout in `manifest.json` → `terrain`. Era-specific mountains, valleys and sea floor from the PALEOMAP PaleoDEMs, re-aligned onto the Müller et al. 2022 plates (see `tools/build_terrain.py`). Future steps carry today's DEM forward with the plates.
- `plates_<step>.bin`: index into that step's plate table for each mesh vertex (Uint16, 1° grid), and `rot_<step>.bin`: rotation of each of those plates (Float32 quaternion x,y,z,w, present day to time t) for every 1 Myr between the neighbouring steps (`motion.t0`..`t1` in the manifest). The viewer uses these to slide between keyframes smoothly.
- `magnetic.json`: time-averaged magnetic pole position over the mantle for every 1 Myr (Merdith et al. 2021 palaeomagnetic frame mapped into the Müller 2022 mantle frame via Africa, 0–1000 Ma), plus normal-polarity intervals 0–157.5 Ma from Gee & Kent (2007). Built by `tools/build_poles.py`.
- `sky.json`: 2,851 stars brighter than magnitude 5.5 (RA, Dec, magnitude, B-V), 48 star names, constellation lines and label positions, from d3-celestial by Olaf Frohn (BSD-3-Clause, licence in `tools/d3-celestial-LICENSE.txt`), with proper motions (mas/yr) from the HYG database v4.1 (CC BY-SA 4.0). Built by `tools/build_sky.py`.
- `outlines_today.json`: today's coastlines and land borders as plain lines ({"coast": [...], "borders": [...]}, each a list of [lon, lat] lines, shared borders once, simplified 0.12°, islands under 1 square degree dropped), for the "Today's countries where they are now" overlay. Built by `tools/build_outlines.py` from the simplified Natural Earth countries.
- `cities.json`: 3,840 cities (Natural Earth populated places, 150,000+ people or capitals) with the Müller 2022 plate each sits on and that plate's rotation (quaternion, present day -> then) at every keyframe, for "Where was my home?". Built by `tools/build_cities.py`.
- `sealevel.json`: global sea level (m relative to today) for every 1,000 years back to 60 ka, from Spratt & Lisiecki (2016); 0-5 ka set to 0. Built by `tools/build_sealevel.py`. Used by the ±50,000-year timescale to move coastlines.
- `tracks.json`: each country's centre at every step, for drawing its path.

## Rebuild
```
pip install pygplates shapely
# convert ne_10m_admin_0_countries_ind.shp to GeoJSON, simplified 0.02 deg (geopandas)
python build_data.py <muller2022 model folder> countries_ind.geojson out/
python build_terrain.py <muller2022 model folder> <PALEOMAP_Global_Plate_Model folder> paleodem.parquet out/
```

## Sources and credits (must be shown on the site)
- Plate model: Müller, R.D. et al. (2022), "A tectonic-rules-based mantle reference frame since 1 billion years ago", Solid Earth. Built on Merdith, A.S. et al. (2021), Earth-Science Reviews. Data: https://doi.org/10.5281/zenodo.10297173 (EarthByte Group).
- Country borders: Natural Earth 1:10m Admin 0 Countries, India point-of-view edition (`ne_10m_admin_0_countries_ind`, public domain), simplified (tools/prepare_countries.py, 0.04°, islands under ~250 km² dropped). https://www.naturalearthdata.com
- Paleo-elevation: Scotese, C.R. & Wright, N.M. (2018), PALEOMAP Paleodigital Elevation Models (PaleoDEMs) for the Phanerozoic, v2, https://doi.org/10.5281/zenodo.5460860 (CC BY 4.0), with the PALEOMAP plate model (Scotese 2016) used only to re-align them.
- Processing: pyGPlates (GPlates project).
