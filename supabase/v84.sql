-- ===== Stock Philou · v84 · Sécurité du compte
-- Double authentification (TOTP de Supabase Auth) exigée par la base dès qu'un facteur est vérifié,
-- codes de secours, appareils connectés (sessions) et alertes de nouvelle connexion.
-- Migration non destructive : rien n'est supprimé, les règles existantes restent en place.

-- 1) Accès autorisé ? (session toujours active — une session révoquée perd l'accès tout de suite —
--    et double authentification validée (aal2) dès qu'un facteur est vérifié sur le compte)
create or replace function public.acces_ok() returns boolean
language sql stable security definer set search_path = '' as $$
  select (coalesce(auth.jwt()->>'session_id', '') = ''
          or exists (select 1 from auth.sessions s where s.id = (auth.jwt()->>'session_id')::uuid))
     and (coalesce(auth.jwt()->>'aal', 'aal1') = 'aal2'
          or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified'));
$$;
revoke all on function public.acces_ok() from public, anon;
grant execute on function public.acces_ok() to authenticated, service_role;

-- Règles RESTRICTIVES : elles s'ajoutent aux règles « ses lignes » existantes (les deux doivent être vraies)
do $$ declare t text; begin
  foreach t in array array['stock_entries','notifications','notif_settings','push_subscriptions','price_points','notif_deliveries','shop_reservations','bot_config'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists "acces securise" on public.%I', t);
      execute format('create policy "acces securise" on public.%I as restrictive for all to authenticated using ((select public.acces_ok())) with check ((select public.acces_ok()))', t);
    end if;
  end loop;
end $$;
drop policy if exists "acces securise" on storage.objects;
create policy "acces securise" on storage.objects as restrictive for all to authenticated using ((select public.acces_ok())) with check ((select public.acces_ok()));

-- 2) Appareils connectés : la liste de ses sessions, et la déconnexion d'une session
create or replace function public.mes_sessions()
returns table(id uuid, cree timestamptz, vu timestamptz, appareil text, ip text, niveau text, actuelle boolean)
language sql stable security definer set search_path = '' as $$
  select s.id, s.created_at, greatest(s.updated_at, s.refreshed_at::timestamptz, s.created_at), coalesce(s.user_agent, ''), coalesce(host(s.ip), ''),
         coalesce(s.aal::text, 'aal1'), s.id::text = coalesce(auth.jwt()->>'session_id', '')
  from auth.sessions s where s.user_id = auth.uid() and public.acces_ok()
  order by greatest(s.updated_at, s.refreshed_at::timestamptz, s.created_at) desc limit 50;
$$;
create or replace function public.revoquer_session(sid uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not public.acces_ok() then raise exception 'double authentification requise' using errcode = '42501'; end if;
  delete from auth.sessions where id = sid and user_id = auth.uid();
  return found;
end $$;
revoke all on function public.mes_sessions() from public, anon;
revoke all on function public.revoquer_session(uuid) from public, anon;
grant execute on function public.mes_sessions() to authenticated;
grant execute on function public.revoquer_session(uuid) to authenticated;

-- 3) Codes de secours (hachés avec bcrypt, jamais stockés en clair) et limite d'essais
create table if not exists public.mfa_secours (
  user_id uuid not null references auth.users(id) on delete cascade,
  code_hash text not null,
  cree_le timestamptz not null default now(),
  utilise_le timestamptz,
  primary key (user_id, code_hash)
);
alter table public.mfa_secours enable row level security;   -- aucune règle : pas d'accès direct, seulement par les fonctions
create table if not exists public.secu_tentatives (
  user_id uuid not null references auth.users(id) on delete cascade,
  le timestamptz not null default now()
);
alter table public.secu_tentatives enable row level security;
create index if not exists secu_tentatives_user_le on public.secu_tentatives(user_id, le);

create or replace function public.secours_generer(codes text[]) returns int
language plpgsql security definer set search_path = '' as $$
declare n int := coalesce(array_length(codes, 1), 0);
begin
  if auth.uid() is null then raise exception 'non connecté' using errcode = '42501'; end if;
  if coalesce(auth.jwt()->>'aal', 'aal1') <> 'aal2' then raise exception 'double authentification requise' using errcode = '42501'; end if;
  if n < 6 or n > 16 then raise exception 'nombre de codes invalide'; end if;
  if exists (select 1 from unnest(codes) c where length(regexp_replace(c, '[^A-Za-z0-9]', '', 'g')) < 10) then raise exception 'code trop court'; end if;
  delete from public.mfa_secours where user_id = auth.uid();
  insert into public.mfa_secours(user_id, code_hash)
    select auth.uid(), extensions.crypt(upper(regexp_replace(c, '[^A-Za-z0-9]', '', 'g')), extensions.gen_salt('bf', 10)) from unnest(codes) c;
  return n;
end $$;
create or replace function public.secours_restants() returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.mfa_secours where user_id = auth.uid() and utilise_le is null;
$$;
create or replace function public.secours_effacer() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(auth.jwt()->>'aal', 'aal1') <> 'aal2' then raise exception 'double authentification requise' using errcode = '42501'; end if;
  delete from public.mfa_secours where user_id = auth.uid();
end $$;
-- Code de secours : retire la double authentification du compte (à réactiver ensuite) ; 5 essais par heure
create or replace function public.secours_utiliser(code text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare h text; c text := upper(regexp_replace(coalesce(code, ''), '[^A-Za-z0-9]', '', 'g'));
begin
  if auth.uid() is null then raise exception 'non connecté' using errcode = '42501'; end if;
  if (select count(*) from public.secu_tentatives where user_id = auth.uid() and le > now() - interval '1 hour') >= 5 then
    raise exception 'trop d''essais, réessaie dans une heure' using errcode = '42501';
  end if;
  select s.code_hash into h from public.mfa_secours s
    where s.user_id = auth.uid() and s.utilise_le is null and s.code_hash = extensions.crypt(c, s.code_hash) limit 1;
  if h is null then
    insert into public.secu_tentatives(user_id) values (auth.uid());
    return false;
  end if;
  update public.mfa_secours set utilise_le = now() where user_id = auth.uid() and code_hash = h;
  delete from auth.mfa_factors where user_id = auth.uid();
  delete from public.secu_tentatives where user_id = auth.uid();
  return true;
end $$;
revoke all on function public.secours_generer(text[]) from public, anon;
revoke all on function public.secours_restants() from public, anon;
revoke all on function public.secours_effacer() from public, anon;
revoke all on function public.secours_utiliser(text) from public, anon;
grant execute on function public.secours_generer(text[]) to authenticated;
grant execute on function public.secours_restants() to authenticated;
grant execute on function public.secours_effacer() to authenticated;
grant execute on function public.secours_utiliser(text) to authenticated;

-- 4) Alertes de nouvelle connexion : chaque session n'est signalée qu'une fois (lu par la fonction « notif »)
create table if not exists public.secu_sessions_vues (
  session_id uuid primary key,
  vu_le timestamptz not null default now()
);
alter table public.secu_sessions_vues enable row level security;
create or replace function public.secu_nouvelles_sessions()
returns table(id uuid, user_id uuid, cree timestamptz, appareil text, ip text, premiere boolean)
language plpgsql security definer set search_path = '' as $$
declare init boolean;
begin
  select not exists (select 1 from public.secu_sessions_vues) into init;
  delete from public.secu_sessions_vues v where v.vu_le < now() - interval '90 days' and not exists (select 1 from auth.sessions s where s.id = v.session_id);
  return query
    with nv as (
      insert into public.secu_sessions_vues(session_id)
        select s.id from auth.sessions s where not exists (select 1 from public.secu_sessions_vues v where v.session_id = s.id)
      on conflict do nothing returning session_id
    )
    select s.id, s.user_id, s.created_at, coalesce(s.user_agent, ''), coalesce(host(s.ip), ''), init
    from auth.sessions s join nv on nv.session_id = s.id;
end $$;
revoke all on function public.secu_nouvelles_sessions() from public, anon, authenticated;
grant execute on function public.secu_nouvelles_sessions() to service_role;

-- Vérification rapide
select public.acces_ok() as acces_sans_jeton,
       (select count(*) from pg_policy where polname = 'acces securise') as regles,
       extensions.crypt('TEST', extensions.gen_salt('bf', 4)) like '$2%' as bcrypt_ok;
