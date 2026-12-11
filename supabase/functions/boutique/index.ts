// @ts-nocheck
// Stock Philou — boutique en ligne publique (Supabase Edge Function « boutique »)
// Vitrine (stock.philoudng.fr/boutique/) : liste des articles mis en vente, panier → paiement Stripe Checkout.
// Les articles payés sont réservés le temps du paiement (table shop_reservations) : deux clients ne peuvent pas
// acheter le même dernier exemplaire. La vente est enregistrée par la fonction « stripe » (webhook signé).
// « Verify JWT » désactivé : page publique. Secret : STRIPE_API_KEY (clé restreinte, Checkout Sessions en écriture).
//   GET  ?task=liste             boutique + articles disponibles
//   POST ?task=panier            { lignes:[{id,q}], livraison } → { url } du paiement Stripe
//   GET  ?task=statut&session=…  état d'une commande (page « merci »)
//   POST ?task=annule&session=…  paiement abandonné : libère les articles tout de suite
//   GET  ?task=img&u=…           illustration d'un site de cartes, renvoyée avec CORS (visuels Instagram du site)

const SB_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
const SITE = 'https://stock.philoudng.fr/', SHOP = SITE + 'boutique/';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (o, status, extra) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...(extra || {}) } });
function serviceKey() {
  const k = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'); if (k) return k;
  try { const j = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); const v = Object.values(j)[0]; if (typeof v === 'string') return v; } catch (_) { /* rien */ }
  return '';
}
async function db(path, init) {
  init = init || {}; const key = serviceKey();
  const h = { apikey: key, 'Content-Type': 'application/json', ...(init.headers || {}) }; if (!key.startsWith('sb_')) h.Authorization = 'Bearer ' + key;
  const r = await fetch(SB_URL + '/rest/v1/' + path, { ...init, headers: h });
  const t = await r.text(); if (!r.ok) throw new Error('db ' + r.status + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : null;
}
let cfgCache = null, cfgAt = 0;
async function config() {
  if (cfgCache && Date.now() - cfgAt < 30000) return cfgCache;
  const rows = await db('bot_config?select=key,value'); const c = {}; (rows || []).forEach(r => { c[r.key] = r.value; });
  cfgCache = c; cfgAt = Date.now(); return c;
}
const cents = n => Math.round(n * 100) / 100;
const qteOf = e => Math.max(1, Math.round(e.qte || 1));
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const httpsOnly = u => /^https:\/\/[^\s"'<>]+$/.test(String(u || '')) ? String(u) : '';

// ---- Données du propriétaire
async function ownerId() { const c = await config(); return /^[0-9a-f-]{36}$/i.test(c.owner_user_id || '') ? c.owner_user_id : ''; }
async function entries(uid) {
  const rows = await db(`stock_entries?select=id,data&user_id=eq.${uid}&deleted=eq.false&limit=10000`);
  return (rows || []).filter(r => r.data && typeof r.data === 'object').map(r => ({ ...r.data, _id: r.id }));
}
export const SHOP_DEFAULTS = { ouverte: true, nom: 'Boutique Philou', slogan: 'Cartes, displays et billets', logo: '', insta: '', email: '', infos: '',
  livraisons: [{ id: 'suivi', nom: 'Envoi suivi', prix: 5, delai: '2 à 4 jours ouvrés', adresse: true }], pays: ['FR', 'BE', 'LU', 'CH', 'MC'], fraisPct: 1.5, fraisFixe: 0.25 };
export function shopSettings(raw) {
  const d = raw.find(e => e.kind === 'boutique') || {};
  const s = { ...SHOP_DEFAULTS, ...d };
  s.livraisons = (Array.isArray(d.livraisons) && d.livraisons.length ? d.livraisons : SHOP_DEFAULTS.livraisons)
    .filter(l => l && l.nom && isFinite(+l.prix)).map((l, i) => ({ id: String(l.id || 'l' + i).slice(0, 20), nom: clip(l.nom, 60), prix: Math.max(0, cents(+l.prix)), delai: clip(l.delai || '', 60), adresse: l.adresse !== false }));
  s.pays = (Array.isArray(s.pays) && s.pays.length ? s.pays : SHOP_DEFAULTS.pays).filter(p => /^[A-Z]{2}$/.test(p)).slice(0, 40);
  return s;
}
// Articles en vente : achats du stock marqués « en boutique », avec ce qu'il en reste
export function shopItems(raw) {
  const sold = new Map();
  raw.forEach(t => { if (t.kind === 'tcg' && t.sens === 'vente' && t.achatId) sold.set(t.achatId, (sold.get(t.achatId) || 0) + qteOf(t)); });
  return raw.filter(t => t.kind === 'tcg' && t.sens === 'achat' && t.shop && t.shop.on && t.shop.prix > 0).map(t => {
    const rem = Math.max(0, qteOf(t) - (sold.get(t._id) || 0));
    const max = Math.max(0, Math.min(rem, t.shop.qte > 0 ? Math.round(t.shop.qte) : rem));
    const photos = (Array.isArray(t.shop.photos) && t.shop.photos.length ? t.shop.photos : Array.isArray(t.img) ? t.img.map(u => String(u).replace('/low.webp', '/high.webp')) : []).map(httpsOnly).filter(Boolean).slice(0, 8);
    return { t, rem, max, item: { id: t._id, titre: clip(t.shop.titre || t.libelle || 'Article', 120), prix: cents(t.shop.prix), desc: clip(t.shop.desc || '', 3000), etat: clip(t.shop.etat || '', 40), jeu: t.jeu || 'divers', photos, depuis: t.shop.depuis || t.date || '' } };
  });
}
async function reservedMap(uid) {
  const rows = (await db(`shop_reservations?select=entry_id,qte&user_id=eq.${uid}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}`)) || [];
  const m = new Map(); rows.forEach(r => m.set(r.entry_id, (m.get(r.entry_id) || 0) + r.qte)); return m;
}
function publicShop(s) {
  return { nom: s.nom, slogan: s.slogan, logo: httpsOnly(s.logo), insta: String(s.insta || '').replace(/^@/, '').replace(/[^\w.]/g, '').slice(0, 40), email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email || '') ? s.email : '',
    infos: clip(s.infos, 4000), livraisons: s.livraisons.map(({ id, nom, prix, delai, adresse }) => ({ id, nom, prix, delai, adresse })), ouverte: s.ouverte !== false };
}

// ---- Stripe (formulaire « a[b][0]=c »)
function flat(obj, prefix, out) {
  out = out || [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') flat(v, key, out); else out.push([key, String(v)]);
  }
  return out;
}
async function stripe(method, path, params) {
  const key = String(Deno.env.get('STRIPE_API_KEY') || '').trim();
  if (!key) throw new Error('paiement pas encore branché (clé Stripe manquante)');
  const r = await fetch('https://api.stripe.com/v1/' + path, { method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded' }, body: params ? new URLSearchParams(flat(params)).toString() : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Stripe ' + r.status + ' : ' + ((j.error && j.error.message) || 'erreur'));
  return j;
}
async function notify(n) {
  try { const c = await config(); await fetch(SB_URL + '/functions/v1/notif?task=event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron': c.cron_secret || '' }, body: JSON.stringify(n) }); } catch (_) { /* pas grave */ }
}
async function ipTag(req) {
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || req.headers.get('cf-connecting-ip') || '';
  if (!ip) return null;
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('boutique:' + ip)));
  return Array.from(h.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('');
}

// ---- Tâches
async function liste() {
  const uid = await ownerId(); if (!uid) return json({ ok: false, msg: 'boutique pas configurée' }, 503);
  const raw = await entries(uid), s = shopSettings(raw);
  if (s.ouverte === false) return json({ ok: true, shop: publicShop(s), items: [] }, 200, { 'Cache-Control': 'public, max-age=15' });
  const res = await reservedMap(uid);
  const items = shopItems(raw).filter(x => x.max > 0).map(x => { const r = res.get(x.t._id) || 0; return { ...x.item, dispo: Math.max(0, x.max - r), reserve: r > 0 && x.max - r <= 0 }; });
  items.sort((a, b) => (b.depuis || '').localeCompare(a.depuis || ''));
  return json({ ok: true, shop: publicShop(s), items, paiement: !!String(Deno.env.get('STRIPE_API_KEY') || '').trim() }, 200, { 'Cache-Control': 'public, max-age=15' });
}

async function panier(req) {
  const uid = await ownerId(); if (!uid) return json({ ok: false, msg: 'Boutique indisponible.' }, 503);
  const b = await req.json().catch(() => ({}));
  const want = new Map();
  for (const l of Array.isArray(b.lignes) ? b.lignes.slice(0, 30) : []) { const id = String(l && l.id || ''), q = Math.round(+l.q || 0); if (id && q > 0 && q <= 99) want.set(id, (want.get(id) || 0) + q); }
  if (!want.size) return json({ ok: false, msg: 'Panier vide.' }, 400);
  const raw = await entries(uid), s = shopSettings(raw);
  if (s.ouverte === false) return json({ ok: false, msg: 'La boutique est fermée pour le moment.' }, 403);
  const all = new Map(shopItems(raw).map(x => [x.t._id, x]));
  const lignes = [], avail = {};
  for (const [id, q] of want) { const x = all.get(id); if (!x || x.max < 1) return json({ ok: false, msg: 'Un article n’est plus en vente.', lignes: [{ e: id, dispo: 0 }] }, 409); lignes.push({ e: id, q }); avail[id] = x.max; }
  const liv = s.livraisons.find(l => l.id === b.livraison) || s.livraisons[0];
  const tag = 'tmp:' + crypto.randomUUID();
  const r = await db('rpc/shop_reserve', { method: 'POST', body: JSON.stringify({ p_user: uid, p_lines: lignes, p_avail: avail, p_tag: tag, p_minutes: 35, p_ip: await ipTag(req) }) });
  if (!r || !r.ok) {
    if (r && r.error === 'trop') return json({ ok: false, msg: 'Tu as déjà des paiements en cours : termine-les ou attends 30 minutes.' }, 429);
    return json({ ok: false, msg: 'Quelqu’un est déjà en train d’acheter un de ces articles, ou il n’en reste plus assez.', lignes: (r && r.lignes) || [] }, 409);
  }
  try {
    const items = lignes.map(l => all.get(l.e).item);
    const params = {
      mode: 'payment', locale: 'fr',
      success_url: SHOP + '?merci={CHECKOUT_SESSION_ID}', cancel_url: SHOP + '?annule={CHECKOUT_SESSION_ID}',
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      line_items: lignes.map((l, i) => ({ quantity: l.q, price_data: { currency: 'eur', unit_amount: Math.round(items[i].prix * 100),
        product_data: { name: clip(items[i].titre, 250), images: items[i].photos.slice(0, 1), metadata: { entry: l.e } } } })),
      metadata: { shop: '1', lignes: clip(lignes.map(l => `${l.e}:${l.q}`).join(','), 500), livraison: liv ? liv.id : '' },
      payment_intent_data: { metadata: { shop: '1' }, description: clip(`${s.nom} · ${items.map(i => i.titre).join(', ')}`, 900) },
      custom_text: { submit: { message: 'Tes articles sont réservés pendant 30 minutes, le temps du paiement.' } },
    };
    if (liv) {
      params.shipping_options = [{ shipping_rate_data: { display_name: clip(liv.nom, 50), type: 'fixed_amount', fixed_amount: { amount: Math.round(liv.prix * 100), currency: 'eur' } } }];
      if (liv.adresse) { params.shipping_address_collection = { allowed_countries: s.pays }; params.phone_number_collection = { enabled: true }; }
    }
    const ses = await stripe('POST', 'checkout/sessions', params);
    await db(`shop_reservations?session_id=eq.${encodeURIComponent(tag)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ session_id: ses.id }) });
    notify({ type: 'reserve', title: `Paiement en cours : ${clip(items.map(i => i.titre).join(', '), 120)}`, body: 'Réservé 30 minutes le temps que le client paie.', link: SITE + '?vue=stock&panel=notifs', data: { session: ses.id, ids: lignes.map(l => l.e) }, dedupe: 'reserve:' + ses.id, cd: 1 });
    return json({ ok: true, url: ses.url });
  } catch (e) {
    await db(`shop_reservations?session_id=eq.${encodeURIComponent(tag)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => {});
    const msg = String(e && e.message || e);
    notify({ type: 'api_erreur', title: 'Paiement de la boutique impossible', body: clip(msg, 240), link: SITE + '?vue=stock&panel=notif-reglages', dedupe: 'api:boutique:' + new Date().toISOString().slice(0, 10), cd: 12 });
    return json({ ok: false, msg: /clé Stripe manquante/.test(msg) ? 'Le paiement en ligne n’est pas encore ouvert. Reviens bientôt !' : 'Le paiement n’a pas pu démarrer. Réessaie dans un instant.' }, 502);
  }
}

async function statut(url) {
  const sid = String(url.searchParams.get('session') || ''); if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) return json({ ok: false }, 400);
  const uid = await ownerId(); if (!uid) return json({ ok: false }, 503);
  const rows = (await db(`stock_entries?select=data&user_id=eq.${uid}&id=eq.${encodeURIComponent('cmd-' + sid.slice(-24))}&deleted=eq.false`)) || [];
  if (rows.length) return json({ ok: true, statut: rows[0].data.statut === 'payee' || rows[0].data.statut === 'expediee' ? 'payee' : rows[0].data.statut, num: rows[0].data.num });
  try { const s = await stripe('GET', 'checkout/sessions/' + sid); return json({ ok: true, statut: s.payment_status === 'paid' ? 'traitement' : s.status === 'expired' ? 'expiree' : s.status === 'complete' ? 'attente_paiement' : 'en_attente' }); }
  catch (_) { return json({ ok: true, statut: 'inconnu' }); }
}

async function annule(url) {
  const sid = String(url.searchParams.get('session') || ''); if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) return json({ ok: false }, 400);
  try { const s = await stripe('GET', 'checkout/sessions/' + sid); if (s.status === 'open') await stripe('POST', `checkout/sessions/${sid}/expire`); if (s.status === 'complete') return json({ ok: true, deja: true }); } catch (_) { /* déjà expirée */ }
  await db(`shop_reservations?session_id=eq.${encodeURIComponent(sid)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  return json({ ok: true });
}

// Illustrations des cartes pour le studio Instagram : seuls ces sites, seulement des images (pas un proxy ouvert)
const IMG_HOSTS = /^(assets\.tcgdex\.net|images\.pokemontcg\.io|[a-z0-9-]+\.supabase\.co|(fr|en|asia-en|www)\.onepiece-cardgame\.com|optcgapi\.com)$/;
async function img(url) {
  let p; try { p = new URL(String(url.searchParams.get('u') || '')); } catch (_) { return json({ ok: false }, 400); }
  if (p.protocol !== 'https:' || !IMG_HOSTS.test(p.hostname)) return json({ ok: false, msg: 'site non autorisé' }, 403);
  const r = await fetch(p.href, { headers: { Accept: 'image/*', 'User-Agent': 'StockPhilou/1.0' } });
  const ct = r.headers.get('content-type') || '';
  if (!r.ok || !/^image\//.test(ct)) return json({ ok: false }, 502);
  const buf = await r.arrayBuffer(); if (buf.byteLength > 8e6) return json({ ok: false }, 413);
  return new Response(buf, { headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=604800', ...CORS } });
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url), task = url.searchParams.get('task') || 'liste';
  try {
    if (task === 'liste') return await liste();
    if (task === 'panier' && req.method === 'POST') return await panier(req);
    if (task === 'statut') return await statut(url);
    if (task === 'annule' && req.method === 'POST') return await annule(url);
    if (task === 'img') return await img(url);
    return json({ ok: false, msg: 'tâche inconnue' }, 400);
  } catch (e) { console.error(task, e); return json({ ok: false, msg: 'Erreur du serveur, réessaie dans un instant.' }, 500); }
});
