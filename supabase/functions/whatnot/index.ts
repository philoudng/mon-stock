// Vault Philou — import des lives Whatnot (Supabase Edge Function « whatnot »)
// Appelée par stock.philoudng.fr (onglet Whatnot → « Importer depuis Whatnot »), avec la session du compte en ligne.
// Seul le propriétaire (owner_user_id dans bot_config) peut l'utiliser.
// Le jeton Whatnot (token d'accès personnel, lecture seule) est dans le secret WHATNOT_TOKEN : il ne quitte jamais le serveur.
// API utilisée : Whatnot Seller API REST v2 (bêta) — GET /shows puis GET /analytics/shows/{id} (permission read:reports).
// Réglage Supabase de cette fonction : « Verify JWT » désactivé (la session est vérifiée ici, et le navigateur doit pouvoir faire sa requête préalable CORS).

const SB_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
const WN = 'https://api.whatnot.com/seller-api/rest/v2';
const ORIGINS = ['https://stock.philoudng.fr', 'https://philoudng.github.io'];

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
function keyHeaders(extra = {}) {
  const key = serviceKey();
  const h: Record<string, string> = { apikey: key, ...extra };
  if (!key.startsWith('sb_') && !h.Authorization) h.Authorization = 'Bearer ' + key;
  return h;
}
async function db(path: string) {
  const r = await fetch(SB_URL + '/rest/v1/' + path, { headers: keyHeaders({ 'Content-Type': 'application/json' }) });
  const t = await r.text();
  if (!r.ok) throw new Error('db ' + r.status + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : null;
}

function cors(origin: string) {
  const ok = ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
function reply(origin: string, status: number, obj: unknown) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors(origin), 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// Qui appelle ? (la session du site est vérifiée par Supabase Auth)
async function callerId(req: Request) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const r = await fetch(SB_URL + '/auth/v1/user', { headers: keyHeaders({ Authorization: 'Bearer ' + m[1] }) });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  if (!u || !u.id) return null;
  // Double authentification (v84) : compte avec facteur vérifié → jeton aal2 obligatoire
  if (Array.isArray(u.factors) && u.factors.some((f: any) => f && f.status === 'verified')) {
    let aal = '';
    try { const p = m[1].split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); aal = JSON.parse(atob(p + '='.repeat((4 - p.length % 4) % 4))).aal || ''; } catch (_) { aal = ''; }
    if (aal !== 'aal2') return null;
  }
  return String(u.id);
}
async function ownerId() {
  const rows = await db('bot_config?select=value&key=eq.owner_user_id');
  return rows && rows[0] ? String(rows[0].value || '') : '';
}

function wnToken() {
  return String(Deno.env.get('WHATNOT_TOKEN') || '').trim().replace(/^Bearer\s+/i, '').replace(/^["'`]+|["'`]+$/g, '').trim();
}
async function wn(path: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(WN + path, { headers: { Authorization: 'Bearer ' + wnToken(), Accept: 'application/json' } });
    const t = await r.text();
    let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) { /* texte brut */ }
    if (r.status === 429 && attempt < 2) { // trop de requêtes : on patiente un peu
      const wait = Math.min(8000, 1000 * (Number(r.headers.get('retry-after')) || 2 ** (attempt + 1)));
      await new Promise(res => setTimeout(res, wait));
      continue;
    }
    return { status: r.status, ok: r.ok, body: j, text: t.slice(0, 500) };
  }
  return { status: 429, ok: false, body: null, text: '' };
}
const listOf = (b: any) => Array.isArray(b) ? b : (b && (Array.isArray(b.data) ? b.data : Array.isArray(b.shows) ? b.shows : Array.isArray(b.items) ? b.items : Array.isArray(b.results) ? b.results : [])) || [];
const nextOf = (b: any) => (b && (b.next_cursor || b.nextCursor || (b.page_info && b.page_info.has_next_page && b.page_info.end_cursor))) || null;
const idOf = (s: any) => s && (s.id || s.show_id || s.uuid) ? String(s.id || s.show_id || s.uuid) : '';

// La doc publique ne liste pas les valeurs de statut des shows : on essaie les plus probables.
const STATUSES = ['ended', 'completed', 'past', 'ENDED', 'COMPLETED'];
async function listEndedShows(max: number) {
  const tried: string[] = [];
  let firstRaw: unknown = null;
  for (const st of STATUSES) {
    const q = (c?: string) => `/shows?status=${encodeURIComponent(st)}&limit=50` + (c ? `&cursor=${encodeURIComponent(c)}` : '');
    const first = await wn(q());
    tried.push(`${st}:${first.status}`);
    if (first.status === 401 || first.status === 403) return { fail: first, tried, shows: [], status: null, firstRaw };
    if (!first.ok) continue;
    if (firstRaw === null) firstRaw = first.body;
    let shows = listOf(first.body), cur = nextOf(first.body), pages = 1;
    while (cur && pages < 10 && shows.length < max) {
      const p = await wn(q(cur));
      if (!p.ok) break;
      shows = shows.concat(listOf(p.body)); cur = nextOf(p.body); pages++;
    }
    if (shows.length) return { fail: null, tried, shows: shows.slice(0, max), status: st, firstRaw };
  }
  return { fail: null, tried, shows: [], status: null, firstRaw };
}

const money = (o: any) => {
  if (o == null) return null;
  const v = typeof o === 'object' ? o.amount : o;
  const n = parseFloat(String(v));
  return isFinite(n) ? Math.round(n * 100) / 100 : null;
};
const int = (v: any) => (v == null || v === '' || !isFinite(Number(v))) ? null : Math.round(Number(v));
const num = (v: any) => (v == null || v === '' || !isFinite(Number(v))) ? null : Number(v);

function normalize(show: any, a: any) {
  const src = a || {};
  const cur = (src.sales && src.sales.currency) || (src.estimated_earnings && src.estimated_earnings.currency) || null;
  return {
    show_id: String(src.show_id || idOf(show)),
    title: src.title || (show && show.title) || '',
    date: src.start_time || (show && (show.start_time || show.scheduled_start_time || show.scheduled_start_at || show.start_at)) || null,
    calc: src.calculation_status || null,
    sales: money(src.sales),
    earnings: money(src.estimated_earnings),
    aov: money(src.average_order_value),
    orders: int(src.orders_count),
    buyers: int(src.buyers_count),
    newBuyers: int(src.first_time_buyers_count),
    giveawayOrders: int(src.giveaway_orders_count),
    giveaway: money(src.giveaway_spend),
    minutes: int(src.stream_minutes),
    peak: int(src.max_concurrent_viewers),
    views: int(src.total_views),
    uniques: int(src.distinct_viewers_count),
    rating: num(src.average_rating),
    returningBuyers: int(src.returning_buyers_count),
    winners: int(src.giveaway_winners_count),
    winnersNew: int(src.first_time_giveaway_winners_count),
    winnersReturning: int(src.returning_giveaway_winners_count),
    shares: int(src.buyer_shares_count),
    impressions: num(src.show_impression_count),
    ctr: num(src.show_clickthrough_rate),
    currency: cur,
  };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin') || '';
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== 'GET') return reply(origin, 405, { error: 'method', message: 'Méthode non prise en charge.' });
  try {
    const [who, owner] = await Promise.all([callerId(req), ownerId()]);
    if (!who || !owner || who !== owner) return reply(origin, 401, { error: 'auth', message: 'Connecte-toi à ton compte en ligne (en bas de page) pour importer tes lives.' });
    if (!wnToken()) return reply(origin, 503, { error: 'no_token', message: 'Le jeton Whatnot n’est pas encore enregistré dans Supabase (secret WHATNOT_TOKEN).' });

    const url = new URL(req.url);
    const debug = url.searchParams.get('debug') === '1';
    const max = Math.max(1, Math.min(200, Number(url.searchParams.get('max')) || 60));

    const me = await wn('/users/me');
    if (me.status === 401) return reply(origin, 502, { error: 'wn_401', message: 'Whatnot refuse le jeton : il est peut-être expiré ou mal collé. Régénère-le et remplace le secret WHATNOT_TOKEN.' });

    const L = await listEndedShows(max);
    if (L.fail) {
      const f = L.fail;
      const msg = f.status === 401 ? 'Whatnot refuse le jeton : il est peut-être expiré ou mal collé. Régénère-le et remplace le secret WHATNOT_TOKEN.'
        : 'Le jeton n’a pas la permission de lire tes shows. Crée un jeton avec la lecture des shows et des rapports (read:shows, read:reports).';
      return reply(origin, 502, { error: 'wn_' + f.status, message: msg, diag: { tried: L.tried, whatnot: f.text } });
    }

    const out: unknown[] = [];
    let firstA: unknown = null, denied = 0;
    const queue = L.shows.slice();
    async function worker() {
      while (queue.length) {
        const s = queue.shift();
        const id = idOf(s);
        if (!id) continue;
        const a = await wn('/analytics/shows/' + encodeURIComponent(id));
        if (a.status === 403) { denied++; continue; }
        if (!a.ok) { out.push({ ...normalize(s, null), calc: 'ERROR_' + a.status }); continue; }
        if (firstA === null) firstA = a.body;
        out.push(normalize(s, a.body));
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    if (denied && !out.length) return reply(origin, 502, { error: 'wn_403_reports', message: 'Le jeton n’a pas la permission de lire les statistiques des shows. Ajoute la lecture des rapports (read:reports) au jeton.' });

    const res: Record<string, unknown> = { ok: true, statusUsed: L.status, tried: L.tried, count: out.length, lives: out };
    if (debug) res.debug = { me: me.body || me.text, firstShowsPage: L.firstRaw, firstAnalytics: firstA };
    return reply(origin, 200, res);
  } catch (e) {
    return reply(origin, 500, { error: 'server', message: 'Erreur du serveur : ' + String((e as Error)?.message || e).slice(0, 200) });
  }
});
