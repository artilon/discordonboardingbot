-- HM completion DM receipts. Run as one block before deploying; safe to rerun.
begin;
create table if not exists public.hm_alert_deliveries (
  guild_id text not null,
  user_id text not null,
  event_key text not null,
  status text not null check (status in ('attempting','sent','failed','opted_out')),
  created_at timestamptz not null default now(),
  primary key (guild_id, user_id, event_key)
);
alter table public.hm_alert_deliveries enable row level security;
revoke all on public.hm_alert_deliveries from anon, authenticated;
grant all on public.hm_alert_deliveries to service_role;
commit;
