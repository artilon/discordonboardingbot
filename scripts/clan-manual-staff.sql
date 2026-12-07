-- Run once in Supabase SQL Editor; safe to rerun.
begin;
create table if not exists public.clan_manual_staff (
  guild_id text not null,
  rsn_key text not null,
  rsn text not null check (rsn ~ '^[a-zA-Z0-9 _-]{1,12}$'),
  rank text not null check (rank in ('staff', 'jrstaff')),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (guild_id, rsn_key),
  check (rsn_key = lower(trim(rsn)))
);
alter table public.clan_manual_staff enable row level security;
revoke all on public.clan_manual_staff from anon, authenticated;
grant all on public.clan_manual_staff to service_role;
commit;
