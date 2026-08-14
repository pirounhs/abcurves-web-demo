# ABCurves Aim Trainer

A small, dependency-free browser aim trainer for experiencing the released
ABCurves seed-7 model. You move from **A → B**; in assist mode the model
streams the **B → C** continuation as integer mouse ticks inside the virtual
camera.

Everything runs locally in the browser. There is no account, backend, build
step, analytics, or external runtime request.

## Defaults

- CS2 sensitivity: **1.0**
- Valorant sensitivity: **1.0**
- Mode: **ABCurves assist**
- Assist handoff: **90%** on short tasks, ramping to **92%** on longer tasks
- Moving target: one damped, bounce-aware predictive replan

The moving-target prediction deliberately leaves a little residual error. It
estimates the model continuation time, projects the target through possible
wall bounces, and replans once rather than tracking perfectly every frame.

## Run locally

With Python installed:

```sh
python serve.py
```

On Windows, `run.bat` does the same thing. Open `http://localhost:8790/`.

Any ordinary static server also works. `serve.py` adds the isolation headers
directly; static hosts such as GitHub Pages use `coi-sw.js` as the fallback.

## Deploy to GitHub Pages

1. Create a GitHub repository and upload the contents of this folder.
2. Open **Settings → Pages** and set **Source** to **GitHub Actions** once.
3. Push to the `main` branch.

The included `.github/workflows/pages.yml` publishes the site automatically
on every push to `main`. No build command or secret is required.

## Repository map

| Path | Purpose |
|---|---|
| `index.html`, `css/`, `js/`, `fonts/` | Trainer UI and runtime |
| `js/abcmodel/` | Dependency-free JavaScript model pipeline |
| `models/abcurves-seed7.bin` | Released seed-7 weights |
| `coi-sw.js` | Cross-origin-isolation fallback for static hosts |
| `serve.py`, `run.bat` | Optional local server |
| `.github/workflows/pages.yml` | GitHub Pages deployment |

The model and project background come from
[optima-manent/ABCurves](https://github.com/optima-manent/ABCurves), released
under MIT. The trainer is a browser demonstration: it is designed to feel
natural, not to replace USB capture or native measurement.
