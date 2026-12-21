# Earth Timescaped

A static website: a 3D globe showing how the continents, plates and today's countries moved over the last
billion years (1000 Ma), plus a projection 50 million years into the future and a clearly labelled speculation out to 250 million years.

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

Links carry the view: `?t=52&c=IND~f2b84b,AUS` opens 52 Ma with India (custom colour) and Australia highlighted. The "Copy link" button builds these. The older `?countries=IND,JPN` form still works. `?ts=near&y=21000` opens the ±50,000-year timescale at 21,000 years ago.

## Rebuilding the data
See `data/README.md` and `tools/build_data.py`.
