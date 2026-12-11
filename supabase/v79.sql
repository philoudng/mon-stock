-- Stock Philou v79 : boutique en ligne (réservations anti double-vente, photos)
-- (à coller une fois dans Supabase → SQL Editor → Run ; peut être relancé sans risque)

-- 1) Réservations : un article mis au panier puis envoyé au paiement est bloqué le temps du paiement
create table if not exists public.shop_reservations (
  id         bigint generated always as identity primary key,
  user_id    uuid        not null references auth.users (id) on delete cascade,
  entry_id   text        not null,
  qte        int         not null check (qte > 0),
  session_id text        not null,
  ip         text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists shop_reservations_entry on public.shop_reservations (user_id, entry_id);
create index if not exists shop_reservations_session on public.shop_reservations (session_id);
alter table public.shop_reservations enable row level security;
revoke all on public.shop_reservations from anon, authenticated;

-- Réserve toutes les lignes d'un panier d'un coup, ou rien (verrou par boutique : deux clients ne
-- peuvent pas prendre le même dernier exemplaire). p_avail = exemplaires en vente par article, hors réservations.
create or replace function public.shop_reserve(p_user uuid, p_lines jsonb, p_avail jsonb, p_tag text, p_minutes int, p_ip text)
returns jsonb language plpgsql set search_path = '' as $$
declare r record; v_res int; v_max int; v_bad jsonb := '[]'::jsonb; v_open int;
begin
  perform pg_advisory_xact_lock(hashtext('boutique:' || p_user::text));
  delete from public.shop_reservations where user_id = p_user and expires_at < now();
  if p_ip is not null then
    select count(distinct session_id) into v_open from public.shop_reservations where user_id = p_user and ip = p_ip;
    if v_open >= 3 then return jsonb_build_object('ok', false, 'error', 'trop'); end if;
  end if;
  for r in select x->>'e' as e, greatest((x->>'q')::int, 0) as q from jsonb_array_elements(p_lines) x loop
    select coalesce(sum(qte), 0) into v_res from public.shop_reservations where user_id = p_user and entry_id = r.e;
    v_max := coalesce((p_avail->>r.e)::int, 0) - v_res;
    if r.q < 1 or r.q > v_max then v_bad := v_bad || jsonb_build_object('e', r.e, 'dispo', greatest(v_max, 0)); end if;
  end loop;
  if jsonb_array_length(v_bad) > 0 then return jsonb_build_object('ok', false, 'error', 'dispo', 'lignes', v_bad); end if;
  insert into public.shop_reservations (user_id, entry_id, qte, session_id, ip, expires_at)
  select p_user, x->>'e', (x->>'q')::int, p_tag, p_ip, now() + make_interval(mins => p_minutes) from jsonb_array_elements(p_lines) x;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.shop_reserve(uuid, jsonb, jsonb, text, int, text) from public, anon, authenticated;
grant execute on function public.shop_reserve(uuid, jsonb, jsonb, text, int, text) to service_role;

-- 2) Photos de la boutique : dossier public, chaque compte n'écrit que dans son propre dossier
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('boutique', 'boutique', true, 4194304, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = 4194304, allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];
drop policy if exists "boutique ajouter" on storage.objects;
drop policy if exists "boutique modifier" on storage.objects;
drop policy if exists "boutique supprimer" on storage.objects;
create policy "boutique ajouter" on storage.objects for insert to authenticated
  with check (bucket_id = 'boutique' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "boutique modifier" on storage.objects for update to authenticated
  using (bucket_id = 'boutique' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "boutique supprimer" on storage.objects for delete to authenticated
  using (bucket_id = 'boutique' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- 3) Ménage des réservations expirées (en plus du nettoyage fait à chaque panier)
select cron.schedule('stock-philou-boutique-menage', '*/15 * * * *', $$ delete from public.shop_reservations where expires_at < now(); $$);
select jobid, jobname, schedule, active from cron.job order by jobid;
