-- Pick-Place Arena: players, attempts and marks.
-- Paste this whole file into Supabase > SQL Editor > New query > Run. Safe to run again.
--
-- Security model: the browser only knows the PUBLIC (publishable / anon) key. That key may NOT read or
-- change the table directly (row level security, no policies). It may only call two functions:
--   start_attempt  -> registers a player once per email and hands out the round layouts (seeds)
--   finish_attempt -> stores the results once, only with the secret token from start_attempt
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

-- one attempt per email address (case does not matter)
create unique index if not exists attempts_one_per_email on public.attempts (lower(email));

alter table public.attempts enable row level security;
revoke all on table public.attempts from anon, authenticated;

-- ------------------------------------------------------------------ start
create or replace function public.start_attempt(p_name text, p_email text, p_consent boolean,
                                                p_control text, p_rounds int default 2, p_user_agent text default null)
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
  insert into public.attempts (full_name, email, consent, control, seeds, user_agent)
  values (trim(p_name), lower(trim(p_email)), p_consent, p_control,
          array(select floor(random() * 2147483647)::int from generate_series(1, p_rounds)),
          left(p_user_agent, 300))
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

revoke all on function public.start_attempt(text, text, boolean, text, int, text) from public;
revoke all on function public.finish_attempt(uuid, uuid, jsonb, jsonb) from public;
grant execute on function public.start_attempt(text, text, boolean, text, int, text) to anon, authenticated;
grant execute on function public.finish_attempt(uuid, uuid, jsonb, jsonb) to anon, authenticated;

-- ------------------------------------------------------------------ your overview (dashboard only)
create or replace view public.results_overview with (security_invoker = true) as
select full_name, email, control, status, total_score, mean_accuracy, total_seconds,
       created_at, finished_at, verified
from public.attempts
order by total_score desc nulls last, total_seconds asc nulls last;
revoke all on table public.results_overview from anon, authenticated;
