-- Stock Philou v78 : centre de notifications, push, historique des prix
-- (à coller une fois dans Supabase → SQL Editor → Run ; peut être relancé sans risque)

-- 1) Notifications (une ligne par événement, visible dans l'appli)
create table if not exists public.notifications (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  created_at  timestamptz not null default now(),
  cat         text        not null check (cat in ('marche','ventes','stock','finances','systeme')),
  type        text        not null,
  prio        smallint    not null default 2 check (prio between 1 and 3),
  title       text        not null,
  body        text,
  link        text,
  image       text,
  data        jsonb       not null default '{}'::jsonb,
  dedupe      text,
  routed      boolean     not null default false,
  read_at     timestamptz,
  archived_at timestamptz
);
create index if not exists notifications_user_time on public.notifications (user_id, created_at desc);
create index if not exists notifications_dedupe on public.notifications (user_id, dedupe, created_at desc) where dedupe is not null;
create index if not exists notifications_unrouted on public.notifications (created_at) where routed = false;
alter table public.notifications enable row level security;
drop policy if exists "notif lire" on public.notifications;
drop policy if exists "notif ajouter" on public.notifications;
drop policy if exists "notif modifier" on public.notifications;
drop policy if exists "notif supprimer" on public.notifications;
create policy "notif lire"      on public.notifications for select to authenticated using ((select auth.uid()) = user_id);
create policy "notif ajouter"   on public.notifications for insert to authenticated with check ((select auth.uid()) = user_id and cat = 'systeme' and type in ('sync_erreur'));
create policy "notif modifier"  on public.notifications for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "notif supprimer" on public.notifications for delete to authenticated using ((select auth.uid()) = user_id);
grant select, insert, update, delete on public.notifications to authenticated;
revoke all on public.notifications from anon;

-- 2) Envois (Discord, e-mail, push) : état, essais, prochaine tentative
create table if not exists public.notif_deliveries (
  id        bigint generated always as identity primary key,
  notif_id  uuid        not null references public.notifications (id) on delete cascade,
  user_id   uuid        not null references auth.users (id) on delete cascade,
  channel   text        not null check (channel in ('discord','email','push')),
  mode      text        not null default 'instant',
  status    text        not null default 'pending',
  attempts  smallint    not null default 0,
  next_at   timestamptz not null default now(),
  sent_at   timestamptz,
  error     text,
  unique (notif_id, channel)
);
create index if not exists notif_deliveries_todo on public.notif_deliveries (next_at) where status in ('pending','failed');
alter table public.notif_deliveries enable row level security;
drop policy if exists "envois lire" on public.notif_deliveries;
create policy "envois lire" on public.notif_deliveries for select to authenticated using ((select auth.uid()) = user_id);
grant select on public.notif_deliveries to authenticated;
revoke all on public.notif_deliveries from anon;

-- 3) Réglages (prefs : choisis dans l'appli ; state : tenu par le serveur)
create table if not exists public.notif_settings (
  user_id    uuid        primary key default auth.uid() references auth.users (id) on delete cascade,
  prefs      jsonb       not null default '{}'::jsonb,
  state      jsonb       not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.notif_settings enable row level security;
drop policy if exists "reglages lire" on public.notif_settings;
drop policy if exists "reglages ajouter" on public.notif_settings;
drop policy if exists "reglages modifier" on public.notif_settings;
create policy "reglages lire"     on public.notif_settings for select to authenticated using ((select auth.uid()) = user_id);
create policy "reglages ajouter"  on public.notif_settings for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "reglages modifier" on public.notif_settings for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
grant select, insert, update (prefs, updated_at) on public.notif_settings to authenticated;
revoke all on public.notif_settings from anon;

-- 4) Appareils abonnés au push
create table if not exists public.push_subscriptions (
  id         uuid        primary key default gen_random_uuid(),
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  endpoint   text        not null,
  p256dh     text        not null,
  auth       text        not null,
  label      text,
  ua         text,
  cats       text[],
  enabled    boolean     not null default true,
  created_at timestamptz not null default now(),
  last_ok    timestamptz,
  last_err   text,
  fails      smallint    not null default 0,
  unique (user_id, endpoint)
);
alter table public.push_subscriptions enable row level security;
drop policy if exists "push lire" on public.push_subscriptions;
drop policy if exists "push ajouter" on public.push_subscriptions;
drop policy if exists "push modifier" on public.push_subscriptions;
drop policy if exists "push supprimer" on public.push_subscriptions;
create policy "push lire"      on public.push_subscriptions for select to authenticated using ((select auth.uid()) = user_id);
create policy "push ajouter"   on public.push_subscriptions for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "push modifier"  on public.push_subscriptions for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "push supprimer" on public.push_subscriptions for delete to authenticated using ((select auth.uid()) = user_id);
grant select, insert, delete, update (endpoint, p256dh, auth, label, ua, cats, enabled) on public.push_subscriptions to authenticated;
revoke all on public.push_subscriptions from anon;

-- 5) Historique des prix (un relevé par jour et par produit Cardmarket ; « total » = valeur du stock)
create table if not exists public.price_points (
  user_id uuid not null references auth.users (id) on delete cascade,
  ref     text not null,
  day     date not null,
  v       numeric(12,2),
  low     numeric(12,2),
  primary key (user_id, ref, day)
);
alter table public.price_points enable row level security;
drop policy if exists "prix lire" on public.price_points;
create policy "prix lire" on public.price_points for select to authenticated using ((select auth.uid()) = user_id);
grant select on public.price_points to authenticated;
revoke all on public.price_points from anon;

-- 6) Création sans doublon : rien si la même clé existe depuis moins de p_cd_hours heures
create or replace function public.notif_create(p_user uuid, p_cat text, p_type text, p_prio int, p_title text, p_body text,
  p_link text, p_image text, p_data jsonb, p_dedupe text, p_cd_hours numeric)
returns uuid language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if p_dedupe is not null then
    perform pg_advisory_xact_lock(hashtext(p_user::text || ':' || p_dedupe));
    if exists (select 1 from public.notifications where user_id = p_user and dedupe = p_dedupe
               and created_at > now() - make_interval(secs => greatest(coalesce(p_cd_hours, 24), 0) * 3600)) then
      return null;
    end if;
  end if;
  insert into public.notifications (user_id, cat, type, prio, title, body, link, image, data, dedupe)
  values (p_user, p_cat, p_type, coalesce(p_prio, 2), p_title, p_body, p_link, p_image, coalesce(p_data, '{}'::jsonb), p_dedupe)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.notif_create(uuid, text, text, int, text, text, text, text, jsonb, text, numeric) from public, anon, authenticated;
grant execute on function public.notif_create(uuid, text, text, int, text, text, text, text, jsonb, text, numeric) to service_role;

-- 7) Tâches programmées en échec (lu par la fonction notif)
create or replace function public.notif_cron_failures(p_since timestamptz)
returns table (jobname text, message text, at timestamptz) language sql security definer set search_path = '' as $$
  select j.jobname::text, left(d.return_message, 300), d.end_time
  from cron.job_run_details d join cron.job j on j.jobid = d.jobid
  where d.status = 'failed' and d.end_time > p_since
  order by d.end_time desc limit 10
$$;
revoke all on function public.notif_cron_failures(timestamptz) from public, anon, authenticated;
grant execute on function public.notif_cron_failures(timestamptz) to service_role;

-- 8) Ménage : notifications archivées de plus de 180 jours, envois de plus de 60 jours
create or replace function public.notif_cleanup() returns void language sql set search_path = '' as $$
  delete from public.notifications where archived_at < now() - interval '180 days';
  delete from public.notif_deliveries where status in ('sent','skipped','dead') and coalesce(sent_at, next_at) < now() - interval '60 days';
  delete from public.price_points where day < current_date - 400;
$$;
revoke all on function public.notif_cleanup() from public, anon, authenticated;
grant execute on function public.notif_cleanup() to service_role;

-- 8 bis) bot_config reste réservé au serveur
alter table public.bot_config enable row level security;
revoke all on public.bot_config from anon, authenticated;

-- 9) Clé des tâches programmées + planification (toutes les 5 min ; chaque jour à 6 h 40 UTC, après la mise à jour Cardmarket)
insert into public.bot_config (key, value) values ('cron_secret', encode(extensions.gen_random_bytes(24), 'hex')) on conflict (key) do nothing;
select cron.schedule('stock-philou-notif-tick', '*/5 * * * *', $$ select net.http_post(
  url := 'https://xeptwyjpeidmfxqvbpay.supabase.co/functions/v1/notif?task=tick',
  headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select value from public.bot_config where key = 'cron_secret')),
  body := '{}'::jsonb, timeout_milliseconds := 60000); $$);
select cron.schedule('stock-philou-notif-daily', '40 6 * * *', $$ select net.http_post(
  url := 'https://xeptwyjpeidmfxqvbpay.supabase.co/functions/v1/notif?task=daily',
  headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select value from public.bot_config where key = 'cron_secret')),
  body := '{}'::jsonb, timeout_milliseconds := 120000); $$);
select cron.schedule('stock-philou-notif-menage', '15 3 * * 0', $$ select public.notif_cleanup(); $$);
select jobid, jobname, schedule, active from cron.job order by jobid;
