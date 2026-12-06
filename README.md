# Earth Timescaped

A static website: a 3D globe showing how the continents, plates and today's countries moved over the last
100 million years, plus a 50-million-year projection into the future.

## Run it locally
Any static web server works, for example:
```
python3 -m http.server 8000
```
then open http://localhost:8000. (Opening index.html directly from disk won't work because browsers block loading data files that way.)

## Publish
Upload the whole folder to GitHub Pages, Cloudflare Pages or Netlify. No backend or API keys needed.

## Contents
- `index.html`, `style.css`, `app.js`: the viewer (CesiumJS, no Cesium ion account needed)
- `cesium/`: CesiumJS 1.148 library files
- `data/`: pre-built time slices (see `data` README in the project files)

Link straight to countries with `?countries=IND,JPN,MDG`.

## Rebuilding the data
See `data/README.md` and `tools/build_data.py`.
