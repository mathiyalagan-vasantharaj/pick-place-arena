-- Pick-Place Arena: players, attempts and marks.
-- Paste this whole file into Supabase > SQL Editor > New query > Run. Safe to run again.
--
-- Security model: the browser only knows the PUBLIC (publishable / anon) key. That key may NOT read or
-- change the tables directly (row level security, no policies). It may only call these functions:
--   start_attempt   -> registers a player once per email and hands out the round layouts (seeds)
--   finish_attempt  -> stores the scored results once, only with the secret token from start_attempt
--   add_episode     -> stores one played round (seed + command log) for the robot-learning dataset
--   submit_feedback -> stores the optional review once, after the scored games
-- You read everything in the Supabase dashboard (Table Editor, or the results_overview view).

create table if not exists public.attempts (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  full_name     text not null check (char_length(full_name) between 2 and 120),
  email         text not null check (char_length(email) <= 200 and email ~* '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  consent       boolean not null check (consent),
  control       text not null check (control in ('keyboard', 'hand')),
  seeds         int[] not null,
  token         uuid not null default gen_random_uuid(),
  status        text not null default 'started' check (status in ('started', 'finished')),
  rounds        jsonb,          -- one result object per scored round
  logs          jsonb,          -- per round: every control tick [x, y, z, yaw, gripper] for replay checks
  total_score   numeric,        -- mean score of the scored rounds (0-100)
  mean_accuracy numeric,
  total_seconds numeric,
  user_agent    text,
  verified      boolean,        -- filled in by the replay check (Step 7)
  verify_note   text
);

-- columns added in the data-collection release (safe to run on an existing table)
alter table public.attempts add column if not exists dataset_consent boolean not null default false;  -- optional: data may train robot models
alter table public.attempts add column if not exists app_version text;                                  -- DATA_VERSION of the website
alter table public.attempts add column if not exists feedback jsonb;                                    -- optional review after the games

-- one attempt per email address (case does not matter)
create unique index if not exists attempts_one_per_email on public.attempts (lower(email));

alter table public.attempts enable row level security;
revoke all on table public.attempts from anon, authenticated;

-- ------------------------------------------------------------------ start
drop function if exists public.start_attempt(text, text, boolean, text, int, text);
create or replace function public.start_attempt(p_name text, p_email text, p_consent boolean,
                                                p_control text, p_rounds int default 2, p_user_agent text default null,
                                                p_dataset_consent boolean default false, p_app_version text default null)
returns table (attempt_id uuid, token uuid, seeds int[])
language plpgsql security definer set search_path = public as $$
declare
  r public.attempts;
begin
  if not coalesce(p_consent, false) then
    raise exception 'Please accept the data notice to take part.' using errcode = '22023';
  end if;
  if p_rounds not between 1 and 5 then
    raise exception 'Invalid number of rounds.' using errcode = '22023';
  end if;
  if exists (select 1 from public.attempts a where lower(a.email) = lower(trim(p_email))) then
    raise exception 'This email address has already been used for an attempt.' using errcode = '23505';
  end if;
  insert into public.attempts (full_name, email, consent, control, seeds, user_agent, dataset_consent, app_version)
  values (trim(p_name), lower(trim(p_email)), p_consent, p_control,
          array(select floor(random() * 2147483647)::int from generate_series(1, p_rounds)),
          left(p_user_agent, 300), coalesce(p_dataset_consent, false), left(p_app_version, 40))
  returning * into r;
  return query select r.id, r.token, r.seeds;
end $$;

-- ------------------------------------------------------------------ finish
create or replace function public.finish_attempt(p_id uuid, p_token uuid, p_rounds jsonb, p_logs jsonb)
returns void
language plpgsql security definer set search_path = public as $$
declare
  a public.attempts;
begin
  select * into a from public.attempts where id = p_id and token = p_token and status = 'started' for update;
  if not found then
    raise exception 'Attempt not found or already finished.' using errcode = 'P0002';
  end if;
  -- the rounds must be exactly the layouts this attempt was given, in order
  if jsonb_typeof(p_rounds) <> 'array' or jsonb_array_length(p_rounds) <> cardinality(a.seeds)
     or array(select (r ->> 'seed')::int from jsonb_array_elements(p_rounds) r) <> a.seeds then
    raise exception 'Results do not match this attempt.' using errcode = '22023';
  end if;
  update public.attempts set
    status        = 'finished',
    finished_at   = now(),
    rounds        = p_rounds,
    logs          = p_logs,
    total_score   = (select round(avg((r ->> 'score')::numeric), 1) from jsonb_array_elements(p_rounds) r),
    mean_accuracy = (select round(avg((r ->> 'accuracy_pct')::numeric), 1) from jsonb_array_elements(p_rounds) r),
    total_seconds = (select round(sum((r ->> 'seconds')::numeric), 2) from jsonb_array_elements(p_rounds) r)
  where id = a.id;
end $$;

revoke all on function public.start_attempt(text, text, boolean, text, int, text, boolean, text) from public;
revoke all on function public.finish_attempt(uuid, uuid, jsonb, jsonb) from public;
grant execute on function public.start_attempt(text, text, boolean, text, int, text, boolean, text) to anon, authenticated;
grant execute on function public.finish_attempt(uuid, uuid, jsonb, jsonb) to anon, authenticated;

-- ------------------------------------------------------------------ your overview (dashboard only)
-- (results_overview is created at the end of this file, after the episodes table)

-- ------------------------------------------------------------------ score checker (verify/verify.mjs)
-- The checker uses the SECRET key, which acts as the service_role. It may read attempts and write only
-- the two verification columns.
grant select on table public.attempts to service_role;
grant update (verified, verify_note) on table public.attempts to service_role;

-- ================================================================== DATASET (training data)
-- Every round a player plays (practice, scored, bonus) is one episode: seed + command log. Because the
-- physics replays exactly, an episode can be turned into images + robot states later (dataset export).
-- Deleting an attempt deletes its episodes too (on delete cascade), e.g. when someone asks to be removed.

create table if not exists public.episodes (
  id          bigint generated always as identity primary key,
  attempt_id  uuid not null references public.attempts (id) on delete cascade,
  created_at  timestamptz not null default now(),
  kind        text not null check (kind in ('practice', 'scored', 'extra')),
  version     text not null,         -- code + model version that recorded it (DATA_VERSION in js/game.js)
  seed        bigint not null,
  control     text not null check (control in ('keyboard', 'hand')),
  result      jsonb not null,        -- score, accuracy, time, per-cube outcome, finished_by, ticks
  log         jsonb not null,        -- every 16 ms: [x, y, z, yaw, gripper]
  meta        jsonb,                 -- calibration, fps, camera fps, screen size
  verified    boolean,               -- filled in by verify/verify.mjs (replay)
  labels      jsonb                  -- filled in by verify/verify.mjs: success, cubes placed, quality
);
alter table public.episodes add column if not exists task text not null default 'sort';   -- 'sort', 'stack' ('sequence' = arena-1)
-- full simulation snapshot about once per second: [tick, qpos(30), qvel(27), qdes(7)] (arena-2 and later).
-- Lets the dataset exporter re-sync a replay at every snapshot, so an episode stays usable even if it drifts.
alter table public.episodes add column if not exists states jsonb;
create index if not exists episodes_attempt on public.episodes (attempt_id);
alter table public.episodes enable row level security;
revoke all on table public.episodes from anon, authenticated;

drop function if exists public.add_episode(uuid, uuid, text, text, bigint, text, jsonb, jsonb, jsonb);
drop function if exists public.add_episode(uuid, uuid, text, text, bigint, text, jsonb, jsonb, jsonb, text);
create or replace function public.add_episode(p_id uuid, p_token uuid, p_kind text, p_version text, p_seed bigint,
                                              p_control text, p_result jsonb, p_log jsonb, p_meta jsonb default null,
                                              p_task text default 'sort', p_states jsonb default null)
returns void
language plpgsql security definer set search_path = public as $$
declare
  a public.attempts;
begin
  select * into a from public.attempts where id = p_id and token = p_token;
  if not found then raise exception 'Attempt not found.' using errcode = 'P0002'; end if;
  if (select count(*) from public.episodes e where e.attempt_id = a.id) >= 60 then
    raise exception 'Episode limit reached for this attempt.' using errcode = '22023';
  end if;
  if jsonb_typeof(p_log) <> 'array' or jsonb_array_length(p_log) > 12000 then     -- 180 s x 62.5 ticks + margin
    raise exception 'Invalid episode log.' using errcode = '22023';
  end if;
  if p_kind = 'scored' and not (p_seed = any (a.seeds)) then
    raise exception 'Scored episode does not belong to this attempt.' using errcode = '22023';
  end if;
  if p_task not in ('sort', 'stack', 'sequence') then raise exception 'Unknown task.' using errcode = '22023'; end if;
  if p_states is not null and (jsonb_typeof(p_states) <> 'array' or jsonb_array_length(p_states) > 400) then
    raise exception 'Invalid episode states.' using errcode = '22023';
  end if;
  insert into public.episodes (attempt_id, kind, version, seed, control, result, log, meta, task, states)
  values (a.id, p_kind, left(p_version, 40), p_seed, p_control, p_result, p_log, p_meta, p_task, p_states);
end $$;

revoke all on function public.add_episode(uuid, uuid, text, text, bigint, text, jsonb, jsonb, jsonb, text, jsonb) from public;
grant execute on function public.add_episode(uuid, uuid, text, text, bigint, text, jsonb, jsonb, jsonb, text, jsonb) to anon, authenticated;

-- ------------------------------------------------------------------ optional review after the games
create or replace function public.submit_feedback(p_id uuid, p_token uuid, p_feedback jsonb)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_feedback) <> 'object' or length(p_feedback::text) > 4000 then
    raise exception 'Invalid feedback.' using errcode = '22023';
  end if;
  update public.attempts set feedback = p_feedback || jsonb_build_object('at', now())
  where id = p_id and token = p_token and status = 'finished' and feedback is null;
  if not found then raise exception 'Feedback not possible for this attempt.' using errcode = 'P0002'; end if;
end $$;
revoke all on function public.submit_feedback(uuid, uuid, jsonb) from public;
grant execute on function public.submit_feedback(uuid, uuid, jsonb) to anon, authenticated;

grant select on table public.episodes to service_role;
grant update (verified, labels) on table public.episodes to service_role;

-- overview of the dataset (dashboard only)
drop view if exists public.dataset_overview;
create view public.dataset_overview with (security_invoker = true) as
select e.version, e.task, e.kind, e.control, count(*) as episodes,
       count(*) filter (where e.verified) as verified,
       count(*) filter (where (e.labels ->> 'success')::boolean) as successful,
       count(*) filter (where a.dataset_consent) as usable_for_training,
       count(*) filter (where a.dataset_consent and e.labels ->> 'quality' = 'good') as good_for_training,
       round(sum(jsonb_array_length(e.log)) * 0.016 / 60, 1) as minutes_of_data
from public.episodes e join public.attempts a on a.id = e.attempt_id
group by e.version, e.task, e.kind, e.control order by 1, 2, 3, 4;
revoke all on table public.dataset_overview from anon, authenticated;
grant select on table public.dataset_overview to service_role;

-- ------------------------------------------------------------------ your results overview (dashboard only)
drop view if exists public.results_overview;
create view public.results_overview with (security_invoker = true) as
select full_name, email, control, status, total_score, mean_accuracy, total_seconds,
       created_at, finished_at, verified, dataset_consent,
       (feedback ->> 'difficulty')::int as difficulty, (feedback ->> 'fun')::int as fun, feedback ->> 'comment' as comment,
       (select count(*) from public.episodes e where e.attempt_id = attempts.id) as episodes
from public.attempts
order by total_score desc nulls last, total_seconds asc nulls last;
revoke all on table public.results_overview from anon, authenticated;
grant select on table public.results_overview to service_role;
