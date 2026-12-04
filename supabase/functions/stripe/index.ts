// Stock Philou — ventes Stripe (Supabase Edge Function « stripe »)
// Webhook Stripe : à chaque paiement réussi d'un lien de paiement (Payment Link / Checkout),
// ajoute une vente par article dans Stock Philou (table stock_entries du propriétaire).
// Événements à cocher dans Stripe : checkout.session.completed et checkout.session.async_payment_succeeded.
// Secrets Supabase : STRIPE_WEBHOOK_SECRET (whsec_…, donné par Stripe à la création du webhook)
//                    STRIPE_API_KEY (clé restreinte rk_… : lecture des Checkout Sessions et des Products)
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

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return reply(405, { error: 'POST attendu' });
  const secret = (Deno.env.get('STRIPE_WEBHOOK_SECRET') || '').trim();
  if (!secret) return reply(500, { error: 'STRIPE_WEBHOOK_SECRET manquant' });
  const body = await req.text();
  const bad = await verify(body, req.headers.get('stripe-signature') || '', secret);
  if (bad) return reply(400, { error: bad });

  let event: any; try { event = JSON.parse(body); } catch (_) { return reply(400, { error: 'JSON invalide' }); }
  const type = event && event.type;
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
