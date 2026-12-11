// Stock Philou — ventes Stripe (Supabase Edge Function « stripe »)
// Webhook Stripe : à chaque paiement réussi d'un lien de paiement (Payment Link / Checkout),
// ajoute une vente par article dans Stock Philou (table stock_entries du propriétaire).
// Événements à cocher dans Stripe : checkout.session.completed, checkout.session.async_payment_succeeded,
//   checkout.session.async_payment_failed, checkout.session.expired et charge.refunded (boutique, v79).
// Secrets Supabase : STRIPE_WEBHOOK_SECRET (whsec_…, donné par Stripe à la création du webhook)
//                    STRIPE_API_KEY (clé restreinte rk_… : Checkout Sessions et Products en écriture, Prices en écriture,
//                    PaymentIntents, Charges et Balance en lecture pour les frais réels)
// Réglage Supabase de cette fonction : « Verify JWT » désactivé (Stripe n'envoie pas de JWT ; la signature Stripe est vérifiée ici).
// Jeu de la vente : métadonnée « jeu » du produit Stripe (pokemon, onepiece, lorcana, riftbound, babaticket, divers) ; sinon « divers ».

const SB_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
const JEUX = ['pokemon', 'onepiece', 'lorcana', 'riftbound', 'babaticket', 'divers'];
const TOLERANCE = 300; // secondes, comme les bibliothèques Stripe

function serviceKey() {
  const k = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (k) return k;
  try {
    const j = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    const v = Object.values(j)[0];
    if (typeof v === 'string') return v;
  } catch (_) { /* rien */ }
  return '';
}
function keyHeaders(extra: Record<string, string> = {}) {
  const key = serviceKey();
  const h: Record<string, string> = { apikey: key, ...extra };
  if (!key.startsWith('sb_') && !h.Authorization) h.Authorization = 'Bearer ' + key;
  return h;
}
async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(SB_URL + '/rest/v1/' + path, { ...init, headers: keyHeaders({ 'Content-Type': 'application/json', ...(init.headers as Record<string, string> || {}) }) });
  const t = await r.text();
  if (!r.ok) throw new Error('db ' + r.status + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : null;
}
const reply = (status: number, obj: unknown) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

// --- Signature Stripe : HMAC-SHA256 de « t.corps_brut » avec le secret du webhook, comparé aux valeurs v1
const enc = new TextEncoder();
function hex(buf: ArrayBuffer) { return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join(''); }
function sameHex(a: string, b: string) { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
async function verify(body: string, header: string, secret: string, now = Math.floor(Date.now() / 1000)) {
  const parts = header.split(',').map(p => p.trim().split('='));
  const t = Number((parts.find(p => p[0] === 't') || [])[1]);
  const v1 = parts.filter(p => p[0] === 'v1').map(p => p[1] || '');
  if (!t || !v1.length) return 'en-tête Stripe-Signature illisible';
  if (Math.abs(now - t) > TOLERANCE) return 'horodatage trop ancien';
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${body}`)));
  return v1.some(s => sameHex(s, sig)) ? null : 'signature invalide';
}

async function stripeGet(path: string) {
  const key = (Deno.env.get('STRIPE_API_KEY') || '').trim();
  if (!key) throw new Error('STRIPE_API_KEY manquant');
  const r = await fetch('https://api.stripe.com/v1/' + path, { headers: { Authorization: 'Bearer ' + key } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('stripe ' + r.status + ' ' + JSON.stringify(j && j.error && j.error.message || j).slice(0, 200));
  return j;
}

function parisDate(unix: number) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(unix * 1000));
}
const cents = (n: number) => Math.round(n) / 100;

// Construit les ventes Stock Philou d'une Checkout Session payée
export function ventesFrom(session: any, items: any[]) {
  const date = parisDate(session.created || Math.floor(Date.now() / 1000));
  const who = session.customer_details && (session.customer_details.name || session.customer_details.email) || '';
  const port = session.total_details && session.total_details.amount_shipping ? cents(session.total_details.amount_shipping) : 0;
  const cur = String(session.currency || 'eur').toUpperCase();
  return items.map((li: any, i: number) => {
    const prod = li.price && typeof li.price.product === 'object' ? li.price.product : null;
    const meta = (prod && prod.metadata) || {};
    const jeu = JEUX.includes(String(meta.jeu || '').toLowerCase()) ? String(meta.jeu).toLowerCase() : 'divers';
    const qte = Math.max(1, Number(li.quantity) || 1);
    const montant = cents(li.amount_total != null ? li.amount_total : li.amount_subtotal || 0);
    const d: Record<string, unknown> = {
      kind: 'tcg', jeu, sens: 'vente',
      libelle: String(li.description || (prod && prod.name) || 'Vente Stripe').slice(0, 80),
      qte, pu: cents((li.amount_total != null ? li.amount_total : li.amount_subtotal || 0) / qte), montant,
      plateforme: 'Stripe', moyen: 'plateforme', date, createdAt: Date.now() + i,
      stripe: { session: session.id, ligne: li.id || i, client: who ? String(who).slice(0, 80) : undefined, port: i === 0 && port ? port : undefined, devise: cur !== 'EUR' ? cur : undefined },
    };
    if (meta.categorie) d.categorie = String(meta.categorie).slice(0, 40);
    if (meta.cout && isFinite(Number(String(meta.cout).replace(',', '.')))) { const c = Number(String(meta.cout).replace(',', '.')); d.cpu = c; d.cout = Math.round(c * qte * 100) / 100; }
    return d;
  });
}

async function ownerId() {
  const rows = await db('bot_config?select=value&key=eq.owner_user_id');
  return rows && rows[0] ? String(rows[0].value || '') : '';
}


// ======== v79 · Boutique : commandes payées, frais réels, remboursements, articles épuisés
const SITE = 'https://stock.philoudng.fr/';
const r2 = (n: number) => Math.round(n * 100) / 100;
const qteOfE = (e: any) => Math.max(1, Math.round(e.qte || 1));
const puOfE = (e: any) => typeof e.pu === 'number' ? e.pu : (e.montant || 0) / qteOfE(e);
const clipS = (s: any, n: number) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
async function cfgAll() { const rows = await db('bot_config?select=key,value'); const c: any = {}; (rows || []).forEach((r: any) => { c[r.key] = r.value; }); return c; }
async function notifyEvt(n: any) {
  try { const c = await cfgAll(); await fetch(SB_URL + '/functions/v1/notif?task=event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron': c.cron_secret || '' }, body: JSON.stringify(n) }); } catch (_) { /* pas grave */ }
}
async function ownerEntries(owner: string) {
  const rows = await db(`stock_entries?select=id,data&user_id=eq.${owner}&deleted=eq.false&limit=10000`);
  return (rows || []).filter((r: any) => r.data && typeof r.data === 'object').map((r: any) => ({ ...r.data, _id: r.id }));
}
async function stripeTry(path: string) { try { return await stripeGet(path); } catch (_) { return null; } }
const cmdIdOf = (sid: string) => 'cmd-' + sid.slice(-24);
async function releaseSession(sid: string) {
  await db(`shop_reservations?session_id=eq.${encodeURIComponent(sid)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }).catch(() => {});
}

export function orderFrom(s: any, raw: any[], fee: number, feeReal: boolean, num: string) {
  const lines = String((s.metadata && s.metadata.lignes) || '').split(',').map(x => x.split(':')).filter(x => x[0]).map(([e, q]) => ({ e, q: Math.max(1, +q || 1) }));
  const li = (s.line_items && s.line_items.data) || [];
  const total = (s.amount_total || 0) / 100, ship = ((s.total_details && s.total_details.amount_shipping) || 0) / 100;
  const net = r2(total - fee);
  const date = parisDate(s.created || Math.floor(Date.now() / 1000));
  const sold = new Map(); raw.forEach(t => { if (t.kind === 'tcg' && t.sens === 'vente' && t.achatId) sold.set(t.achatId, (sold.get(t.achatId) || 0) + qteOfE(t)); });
  const amounts = lines.map((l, i) => {
    const m = li.find((x: any) => x.price && x.price.product && typeof x.price.product === 'object' && x.price.product.metadata && x.price.product.metadata.entry === l.e) || li[i];
    return m ? (m.amount_total != null ? m.amount_total : m.amount_subtotal || 0) / 100 : 0;
  });
  const cmdId = cmdIdOf(s.id);
  let left = net; const ventes: any[] = [];
  lines.forEach((l, i) => {
    const a = raw.find(t => t._id === l.e);
    const share = amounts[i] + (i === 0 ? ship : 0);
    const m = i === lines.length - 1 ? r2(left) : r2(total > 0 ? net * share / total : 0); left = r2(left - m);
    const cout = a && !a.obtenu ? r2(puOfE(a) * l.q) : 0;
    const d: any = { kind: 'tcg', jeu: a ? a.jeu : 'divers', sens: 'vente', libelle: clipS(a ? a.libelle : (li[i] && li[i].description) || 'Vente boutique', 120), qte: l.q, pu: r2(m / l.q), montant: m,
      plateforme: 'Boutique', moyen: 'plateforme', date, createdAt: Date.now() + i, commande: cmdId, brut: r2(share), frais: r2(share - m),
      stripe: { session: s.id, ligne: i } };
    if (a) { d.achatId = a._id; d.cout = cout; d.cpu = r2(cout / l.q); if (Array.isArray(a.img) && a.img.length) d.img = a.img.slice(0, 2); if (a.lien) d.lien = a.lien; }
    ventes.push({ id: `stripe-${s.id}${lines.length > 1 ? '-' + (i + 1) : ''}`, d });
  });
  const cd = s.customer_details || {}, sh = (s.collected_information && s.collected_information.shipping_details) || s.shipping_details || null, ad = (sh && sh.address) || cd.address || {};
  const cmd = { kind: 'commande', num, date: new Date((s.created || Date.now() / 1000) * 1000).toISOString(), statut: 'payee',
    client: { nom: clipS((sh && sh.name) || cd.name || '', 80), email: clipS(cd.email || '', 120), tel: clipS(cd.phone || '', 40) },
    adresse: sh ? { l1: clipS(ad.line1, 120), l2: clipS(ad.line2, 120), cp: clipS(ad.postal_code, 20), ville: clipS(ad.city, 80), pays: clipS(ad.country, 2) } : null,
    livraison: { id: (s.metadata && s.metadata.livraison) || '', nom: clipS((s.shipping_cost && s.shipping_cost.shipping_rate && s.shipping_cost.shipping_rate.display_name) || '', 60), prix: ship },
    lignes: lines.map((l, i) => { const a = raw.find(t => t._id === l.e); return { e: l.e, titre: clipS((a && a.shop && a.shop.titre) || (a && a.libelle) || (li[i] && li[i].description) || 'Article', 120), q: l.q, pu: r2(amounts[i] / l.q) }; }),
    total: r2(total), frais: r2(fee), fraisReels: feeReal, net, session: s.id, pi: typeof s.payment_intent === 'string' ? s.payment_intent : (s.payment_intent && s.payment_intent.id) || '', ventes: ventes.map(v => v.id) };
  return { cmdId, cmd, ventes, lines, sold };
}

async function shopFinalize(sid: string) {
  const owner = await ownerId(); if (!owner) throw new Error('owner_user_id manquant');
  const cmdId = cmdIdOf(sid);
  const have = await db(`stock_entries?select=id&user_id=eq.${owner}&id=eq.${encodeURIComponent(cmdId)}&limit=1`);
  if (have && have.length) { await releaseSession(sid); return { deja: true }; }
  // Session complète : articles, client, et si la clé le permet, les frais réels Stripe
  let s = await stripeTry(`checkout/sessions/${encodeURIComponent(sid)}?expand[]=line_items.data.price.product&expand[]=payment_intent.latest_charge.balance_transaction`);
  if (!s) s = await stripeGet(`checkout/sessions/${encodeURIComponent(sid)}?expand[]=line_items.data.price.product`);
  if (s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required') return { attente: true };
  const raw = await ownerEntries(owner);
  const set = { fraisPct: 1.5, fraisFixe: 0.25, ...(raw.find(e => e.kind === 'boutique') || {}) };
  const bt = s.payment_intent && s.payment_intent.latest_charge && s.payment_intent.latest_charge.balance_transaction;
  const feeReal = !!(bt && typeof bt === 'object' && typeof bt.fee === 'number');
  const total = (s.amount_total || 0) / 100;
  const fee = feeReal ? bt.fee / 100 : r2(total * (+set.fraisPct || 0) / 100 + (+set.fraisFixe || 0));
  const nums = raw.filter(e => e.kind === 'commande').map(e => +String(e.num || '').replace(/\D/g, '') || 0);
  const num = '#' + String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, '0');
  const o = orderFrom(s, raw, fee, feeReal, num);
  // Ventes d'abord, réservations ensuite : jamais d'instant où l'article paraît libre
  const rows = [{ user_id: owner, id: o.cmdId, data: o.cmd, deleted: false }].concat(o.ventes.map(v => ({ user_id: owner, id: v.id, data: v.d, deleted: false })));
  await db('stock_entries?on_conflict=user_id,id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows) });
  await releaseSession(sid);
  const link = SITE + '?vue=stock&commande=' + encodeURIComponent(o.cmdId);
  const first = raw.find(t => t._id === (o.lines[0] && o.lines[0].e));
  const img = first && first.shop && Array.isArray(first.shop.photos) && first.shop.photos[0] || (first && Array.isArray(first.img) && first.img[0]) || '';
  await notifyEvt({ type: 'commande', prio: 3, title: `Nouvelle commande ${num} · ${new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(o.cmd.total)}`,
    body: `${o.cmd.client.nom || o.cmd.client.email || 'Un client'} · ${o.cmd.lignes.map(l => `${l.q > 1 ? l.q + ' × ' : ''}${l.titre}`).join(', ')}${o.cmd.livraison.nom ? ' · ' + o.cmd.livraison.nom : ''}`,
    link, image: String(img).replace('/low.webp', '/high.webp'), data: { commande: o.cmdId, actions: [{ l: 'Voir la commande', u: link }] }, dedupe: 'commande:' + sid, cd: 24 * 365 });
  // Épuisés : retirés de la boutique d'office (la vitrine ne montre que ce qui reste)
  for (const l of o.lines) {
    const a = raw.find(t => t._id === l.e); if (!a) continue;
    const rem = qteOfE(a) - (o.sold.get(a._id) || 0) - l.q;
    if (rem <= 0) await notifyEvt({ type: 'epuise', title: `« ${clipS((a.shop && a.shop.titre) || a.libelle, 80)} » est épuisé`, body: 'Retiré de la boutique automatiquement.', link: SITE + '?vue=stock&e=' + encodeURIComponent(a._id), data: { e: a._id }, dedupe: 'epuise:' + a._id, cd: 24 });
  }
  return { ok: true, commande: o.cmdId };
}

async function shopRefund(ch: any) {
  const owner = await ownerId(); if (!owner) return { ignored: 'owner' };
  const pi = typeof ch.payment_intent === 'string' ? ch.payment_intent : '';
  if (!pi) return { ignored: 'sans paiement' };
  const raw = await ownerEntries(owner);
  const cmd = raw.find(e => e.kind === 'commande' && e.pi === pi);
  if (!cmd) return { ignored: 'pas une commande de la boutique' };
  const refunded = (ch.amount_refunded || 0) / 100;
  if ((cmd.remb || 0) >= refunded) return { deja: true };
  const ventes = raw.filter(e => e.kind === 'tcg' && e.commande === cmd._id);
  const full = !!ch.refunded || refunded >= (cmd.total || 0) - 0.005;
  const upd: any[] = [];
  let restock = false;
  if (full && cmd.statut === 'payee') {   // pas encore expédiée : vente annulée, les articles reviennent en stock
    ventes.forEach(v => upd.push({ user_id: owner, id: v._id, data: null, deleted: true })); restock = true;
  } else {
    const delta = refunded - (cmd.remb || 0), base = ventes.reduce((s, v) => s + (v.montant || 0), 0);
    let left = r2(delta);
    ventes.forEach((v, i) => { const cut = i === ventes.length - 1 ? left : r2(base > 0 ? delta * (v.montant || 0) / base : delta / ventes.length); left = r2(left - cut);
      const { _id, ...d } = v; upd.push({ user_id: owner, id: _id, data: { ...d, montant: r2(Math.max(0, (v.montant || 0) - cut)), pu: r2(Math.max(0, (v.montant || 0) - cut) / qteOfE(v)), rembourse: r2((v.rembourse || 0) + cut) }, deleted: false }); });
  }
  const { _id, ...c } = cmd;
  upd.push({ user_id: owner, id: _id, data: { ...c, remb: r2(refunded), statut: full ? 'remboursee' : 'remboursee_partiel', rembLe: new Date().toISOString(), remisEnStock: restock || undefined }, deleted: false });
  await db('stock_entries?on_conflict=user_id,id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(upd) });
  const fmt = (n: number) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(n);
  await notifyEvt({ type: 'remboursement', title: `Commande ${cmd.num} remboursée${full ? '' : ' en partie'} (${fmt(refunded)})`,
    body: restock ? 'Pas encore expédiée : la vente est annulée et les articles sont remis en boutique.' : full ? 'La vente reste enregistrée à 0 € (l’article était parti).' : 'Le montant de la vente est réduit d’autant.',
    link: SITE + '?vue=stock&commande=' + encodeURIComponent(_id), data: { commande: _id }, dedupe: `remb:${_id}:${refunded}`, cd: 24 * 365 });
  return { ok: true, restock };
}

async function shopEvent(type: string, obj: any) {
  if (type === 'checkout.session.completed') {
    if (obj.payment_status === 'unpaid') {   // paiement différé (virement…) : on garde les articles 7 jours
      await db(`shop_reservations?session_id=eq.${encodeURIComponent(obj.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ expires_at: new Date(Date.now() + 7 * 864e5).toISOString() }) });
      return { attente: 'paiement différé' };
    }
    return shopFinalize(obj.id);
  }
  if (type === 'checkout.session.async_payment_succeeded') return shopFinalize(obj.id);
  if (type === 'checkout.session.async_payment_failed') {
    await releaseSession(obj.id);
    await notifyEvt({ type: 'paiement_echec', title: 'Paiement échoué sur la boutique', body: `${(obj.customer_details && (obj.customer_details.name || obj.customer_details.email)) || 'Un client'} : le paiement n’a pas abouti, les articles sont de nouveau disponibles.`,
      link: SITE + '?vue=stock&panel=notifs', data: { session: obj.id }, dedupe: 'echec:' + obj.id, cd: 24 * 30 });
    return { ok: true };
  }
  if (type === 'checkout.session.expired') { await releaseSession(obj.id); return { ok: true, libere: true }; }
  return { ignored: type };
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return reply(405, { error: 'POST attendu' });
  const secret = (Deno.env.get('STRIPE_WEBHOOK_SECRET') || '').trim();
  if (!secret) return reply(500, { error: 'STRIPE_WEBHOOK_SECRET manquant' });
  const body = await req.text();
  const bad = await verify(body, req.headers.get('stripe-signature') || '', secret);
  if (bad) return reply(400, { error: bad });

  let event: any; try { event = JSON.parse(body); } catch (_) { return reply(400, { error: 'JSON invalide' }); }
  const type = event && event.type;
  // Boutique (v79) : commandes, paiements différés ou échoués, paniers abandonnés, remboursements
  const o0 = event && event.data && event.data.object;
  try {
    if (type === 'charge.refunded' && o0) return reply(200, await shopRefund(o0));
    if (o0 && typeof type === 'string' && type.startsWith('checkout.session.') && o0.metadata && o0.metadata.shop === '1') return reply(200, await shopEvent(type, o0));
  } catch (e) { return reply(500, { error: String((e as Error)?.message || e).slice(0, 300) }); }
  if (type !== 'checkout.session.completed' && type !== 'checkout.session.async_payment_succeeded') return reply(200, { ignored: type });
  const obj = event.data && event.data.object;
  if (!obj || !obj.id) return reply(200, { ignored: 'sans session' });
  if (type === 'checkout.session.completed' && obj.payment_status === 'unpaid') return reply(200, { attente: 'paiement différé' });
  if (obj.mode && obj.mode !== 'payment') return reply(200, { ignored: 'mode ' + obj.mode });

  try {
    const owner = await ownerId();
    if (!owner) return reply(500, { error: 'owner_user_id manquant dans bot_config' });
    // Déjà enregistrée ? (Stripe peut renvoyer le même événement)
    const prefix = 'stripe-' + obj.id;
    const have = await db(`stock_entries?select=id&user_id=eq.${owner}&id=like.${encodeURIComponent(prefix)}*&limit=1`);
    if (have && have.length) return reply(200, { deja: true });

    const session = await stripeGet(`checkout/sessions/${encodeURIComponent(obj.id)}?expand[]=line_items.data.price.product`);
    if (session.payment_status === 'unpaid') return reply(200, { attente: 'paiement différé' });
    let items = (session.line_items && session.line_items.data) || [];
    if (session.line_items && session.line_items.has_more) {
      const all = await stripeGet(`checkout/sessions/${encodeURIComponent(obj.id)}/line_items?limit=100&expand[]=data.price.product`);
      items = all.data || items;
    }
    const ventes = ventesFrom(session, items);
    if (!ventes.length) return reply(200, { ignored: 'aucun article' });
    const rows = ventes.map((d, i) => ({ user_id: owner, id: ventes.length > 1 ? `${prefix}-${i + 1}` : prefix, data: d, deleted: false }));
    await db('stock_entries?on_conflict=user_id,id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows) });
    return reply(200, { ok: true, ventes: rows.length });
  } catch (e) {
    // 500 : Stripe réessaiera automatiquement plus tard
    return reply(500, { error: String((e as Error)?.message || e).slice(0, 300) });
  }
});
