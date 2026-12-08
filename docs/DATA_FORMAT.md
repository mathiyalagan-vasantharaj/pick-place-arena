# Dataset format (data version `arena-2`, git tag `data-v2`)

Every round a player plays (practice, scored, bonus) is stored as one row in the `episodes` table.
Names and emails live only in `attempts` and are never part of an exported dataset.
Export only episodes whose attempt has `dataset_consent = true`.

## One episode

| Column | Content |
|---|---|
| `version` | Code + model version that recorded it (`arena-2`). Replay it with the commit tagged `data-v2`. |
| `task` | `sort` (cubes into matching zones) or `stack` (tower on the pad in a given order). Older `arena-1` rows can also be `sequence`. |
| `kind` | `practice`, `scored` or `extra` (bonus round) |
| `seed` | Recreates the cube layout, zones, pad position and the stack order |
| `control` | `keyboard` or `hand` |
| `log` | One row per control tick (16 ms): `[x, y, z, yaw, gripper, source]`. These are the **actions**: target position of the gripper (m), yaw (rad), gripper 1 = closed, source 0 none / 1 keyboard / 2 hand |
| `states` | Full simulation snapshot about once per second (every 60 ticks) and at the end: `[tick, qpos(30), qvel(27), qdes(7)]` |
| `result` | Score, accuracy, seconds, per-cube outcome, `order`, `placed_order`, `stack_height`, `instruction`, `events`, `idle_ticks` |
| `meta` | Hand calibration, frame rate, camera frame rate, screen size, browser |
| `labels` | Written by `verify/verify.mjs`: `success`, `quality` (`good` / `partial` / `poor`), `replay` (`exact` / `resynced` / `failed`), `drift`, `events`, `instruction` |

### `qpos` layout (30 numbers)
`0–6` arm joints · `7–8` finger joints · `9–15` red cube (x y z qw qx qy qz) · `16–22` green cube · `23–29` blue cube

### `qdes`
The joint targets the inverse kinematics was sending at that moment (controller state). Needed to restart a
replay from a snapshot without a jump.

## How an episode becomes training data (Phase 2)

1. `game.newRound(seed, task)`, then `idle_ticks` physics steps with no input.
2. For each `log` row: set target + gripper, `arena.step()`, record the robot state (joint angles, gripper)
   and render camera images (`cam_front`, `cam_top`, `cam_wrist`; leave out geom group 4 = helper markers).
3. If `labels.replay = 'resynced'`: call `arena.restore()` with each stored snapshot when its tick is reached.
4. Observation = images + robot state. Action = the `log` row of the same tick (or the joint targets).
   Language = `result.instruction`. Filter on `labels.quality = 'good'` for a clean first training set.

## Guarantees

- Same code version + same JavaScript engine family gives a **bit-exact** replay (tested Chrome → Node: 0 mm drift).
- `verify.mjs` compares every replay against the stored snapshots. If a recording does not replay exactly
  (for example another browser engine), it is checked one second at a time from the snapshots and must
  stay within 2 mm, and the saved accuracy must follow from the final stored state.
- Never change physics, the scene, the IK or the scoring without bumping `DATA_VERSION` in `js/game.js` and
  tagging the commit (`git tag data-vN`).
