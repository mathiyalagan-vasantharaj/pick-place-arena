# Pick-Place Arena 🦾

Teleoperate a **Franka Emika Panda** robot arm in your browser with your **hand (webcam)** or **keyboard**, and sort three colored cubes into their matching zones. Scored on **accuracy** and **time**.

**▶ Play:** https://mathiyalagan-vasantharaj.github.io/pick-place-arena/  (Chrome or Edge recommended)

## How it works

| Part | Technology |
|---|---|
| Physics | [MuJoCo](https://mujoco.org) 4.1 compiled to WebAssembly, running in the browser |
| Robot | Franka Emika Panda + Franka Hand from [MuJoCo Menagerie](https://github.com/google-deepmind/mujoco_menagerie) (Apache-2.0) |
| Control | Cartesian target → damped-least-squares inverse kinematics with null-space posture control |
| Rendering | three.js |
| Hand tracking | MediaPipe Hand Landmarker, in the page: the video never leaves your computer |
| Gestures | open hand = move, fist = clutch (pause), pinch = toggle gripper; One Euro filter, hysteresis |
| Results | Supabase (Postgres, EU) with row level security: one attempt per email, server-chosen layouts |
| Fair scores | Every game is logged and replayed in the same physics by `verify/verify.mjs` |

## Run locally

```bash
python -m http.server 8000      # then open http://localhost:8000
```

Python prototype (desktop window): `python -m arena.teleop_keyboard` · tests: `python -m pytest -q`

## Score checker

```bash
npm install
export SUPABASE_URL='https://<project>.supabase.co'
export SUPABASE_SECRET_KEY='sb_secret_...'     # never commit this
npm run verify
```

## Project layout

```
index.html, style.css, js/   browser app (arena, game, IK, hand tracking, session, backend)
models/                      MuJoCo scene (arena.xml) + Franka Panda
vendor/                      MuJoCo WASM, three.js, MediaPipe (pinned copies)
supabase/schema.sql          database tables, security and functions
verify/                      replay-based score checker (Node)
arena/, tests/               Python prototype and tests
```
