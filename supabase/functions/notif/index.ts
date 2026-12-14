// @ts-nocheck
// Vault Philou — centre de notifications (Supabase Edge Function « notif »)
// Crée, range et envoie les notifications : dans l'appli (table notifications), sur Discord (bot), par e-mail
// (Resend, si le secret RESEND_API_KEY existe) et en push sur téléphone/ordinateur (Web Push, clés VAPID créées
// toutes seules et gardées dans bot_config). Réglages : table notif_settings. « Verify JWT » désactivé :
// les appels de l'appli sont vérifiés ici avec le jeton de session, les tâches programmées avec cron_secret.
//   GET  ?task=vapid            clé publique pour s'abonner au push
//   POST ?task=test             (connecté) notification de test sur un canal / un appareil
//   POST ?task=read&id=…&k=…    marquer lue depuis la notification du téléphone (clé signée)
//   POST ?task=status           (connecté) état des canaux pour la page de réglages
//   POST ?task=tick             (pg_cron, toutes les 5 min) range et envoie, rappels, récaps groupés
//   POST ?task=daily            (pg_cron, chaque matin) prix du marché, alertes et règles du stock
//   POST ?task=event            (autres fonctions) nouvelle notification + envoi immédiat

const SB_URL = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
const SITE = 'https://stock.philoudng.fr/';
const COLOR = 0x3c69aa, GOOD = 0x3d8f5f, BAD = 0xb54d43, WARN = 0xa8772a;
const FOOT = { text: 'Vault Philou · stock.philoudng.fr' };

function serviceKey() {
  const k = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (k) return k;
  try { const j = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); const v = Object.values(j)[0]; if (typeof v === 'string') return v; } catch (_) { /* rien */ }
  return '';
}
function anonKey() {
  const k = Deno.env.get('SUPABASE_ANON_KEY'); if (k) return k;
  try { const j = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') || '{}'); const v = Object.values(j)[0]; if (typeof v === 'string') return v; } catch (_) { /* rien */ }
  return '';
}
async function db(path, init) {
  init = init || {};
  const key = serviceKey();
  const h = { apikey: key, 'Content-Type': 'application/json', ...(init.headers || {}) };
  if (!key.startsWith('sb_')) h.Authorization = 'Bearer ' + key;
  const r = await fetch(SB_URL + '/rest/v1/' + path, { ...init, headers: h });
  const t = await r.text();
  if (!r.ok) throw new Error('db ' + r.status + ' ' + t.slice(0, 200));
  return t ? JSON.parse(t) : null;
}
async function rpc(fn, args) { return db('rpc/' + fn, { method: 'POST', body: JSON.stringify(args) }); }

let cfgCache = null, cfgAt = 0;
async function config(force) {
  if (!force && cfgCache && Date.now() - cfgAt < 30000) return cfgCache;
  const rows = await db('bot_config?select=key,value');
  const c = {}; (rows || []).forEach(r => { c[r.key] = r.value; });
  cfgCache = c; cfgAt = Date.now(); return c;
}
async function setConfig(key, value, keepExisting) {
  await db('bot_config?on_conflict=key', { method: 'POST', headers: { Prefer: (keepExisting ? 'resolution=ignore-duplicates' : 'resolution=merge-duplicates') + ',return=minimal' }, body: JSON.stringify([{ key, value: value || '' }]) });
  cfgCache = null;
}

// ---- Outils
const te = new TextEncoder();
function b64u(buf) { const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64u(s) { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const bin = atob(s); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; }
function concat(...a) { const n = a.reduce((s, x) => s + x.length, 0); const o = new Uint8Array(n); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; }
const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const esc = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function paris(d) {
  const p = {}; new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' })
    .formatToParts(d || new Date()).forEach(x => { p[x.type] = x.value; });
  const h = +p.hour % 24, m = +p.minute;
  return { date: `${p.year}-${p.month}-${p.day}`, min: h * 60 + m, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
const hm = s => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m ? (+m[1] % 24) * 60 + Math.min(59, +m[2]) : null; };
const abs = u => !u ? SITE : /^https?:\/\//.test(u) ? u : SITE + String(u).replace(/^\.?\//, '');
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...CORS } });
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };

// ---- Compte de l'appli (jeton de session envoyé par le site)
async function userFrom(req) {
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok || tok.split('.').length !== 3) return null;
  const key = req.headers.get('apikey') || anonKey();
  const r = await fetch(SB_URL + '/auth/v1/user', { headers: { apikey: key, Authorization: 'Bearer ' + tok } });
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  if (!u || !u.id) return null;
  // Double authentification : si le compte a un facteur vérifié, le jeton doit être de niveau aal2
  if (Array.isArray(u.factors) && u.factors.some(f => f && f.status === 'verified') && jwtAal(tok) !== 'aal2') return null;
  return u;
}
function jwtAal(tok) {
  try { const p = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(atob(p + '='.repeat((4 - p.length % 4) % 4))).aal || 'aal1'; } catch (_) { return ''; }
}
async function userEmail(uid) {
  const key = serviceKey(); const h = { apikey: key }; if (!key.startsWith('sb_')) h.Authorization = 'Bearer ' + key;
  const r = await fetch(SB_URL + '/auth/v1/admin/users/' + uid, { headers: h });
  if (!r.ok) return '';
  const u = await r.json().catch(() => null); return (u && u.email) || '';
}

// ---- Réglages et état (par compte)
async function settingsOf(uid) {
  const rows = await db(`notif_settings?select=prefs,state&user_id=eq.${uid}`);
  const r = rows && rows[0];
  return { prefs: NotifEngine.prefsOf(r && r.prefs), state: (r && r.state) || {}, exists: !!r };
}
async function saveState(uid, state) {
  await db('notif_settings?on_conflict=user_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ user_id: uid, state }]) });
}
async function unreadCount(uid) {
  const key = serviceKey(); const h = { apikey: key, Prefer: 'count=exact', Range: '0-0' }; if (!key.startsWith('sb_')) h.Authorization = 'Bearer ' + key;
  const r = await fetch(`${SB_URL}/rest/v1/notifications?select=id&user_id=eq.${uid}&read_at=is.null&archived_at=is.null`, { headers: h });
  const cr = r.headers.get('content-range') || ''; const n = +(cr.split('/')[1] || 0); return isFinite(n) ? n : 0;
}

// ---- Secrets internes (créés au premier besoin, gardés dans bot_config)
async function secret(name, make) {
  let c = await config(); if (c[name]) return c[name];
  await setConfig(name, await make(), true);
  c = await config(true); return c[name];
}
const randHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
async function readKey(id) {
  const s = await secret('notif_secret', async () => randHex(32));
  const k = await crypto.subtle.importKey('raw', te.encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await crypto.subtle.sign('HMAC', k, te.encode('read:' + id)))).slice(0, 24);
}

// ---- Web Push (RFC 8030 / 8291 aes128gcm / 8292 VAPID), sans bibliothèque
let vapidCache = null;
async function vapid() {
  if (vapidCache) return vapidCache;
  let c = await config();
  if (!c.vapid_public || !c.vapid_private) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    await db('bot_config?on_conflict=key', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify([{ key: 'vapid_public', value: b64u(raw) }, { key: 'vapid_private', value: JSON.stringify(jwk) }]) });
    c = await config(true);
  }
  const key = await crypto.subtle.importKey('jwk', JSON.parse(c.vapid_private), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidCache = { pub: c.vapid_public, key, sub: c.vapid_subject || 'mailto:philoudng@users.noreply.github.com' };
  return vapidCache;
}
async function vapidHeader(endpoint) {
  const v = await vapid();
  const h = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = b64u(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.sub })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, te.encode(h + '.' + p)));
  return `vapid t=${h}.${p}.${b64u(sig)}, k=${v.pub}`;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
export async function pushEncrypt(p256dh, authSecret, plain) {
  const uaPub = unb64u(p256dh), auth = unb64u(authSecret);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const ua = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ua }, as.privateKey, 256));
  const ikm = await hkdf(auth, shared, concat(te.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, concat(plain, new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPub.length); head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = asPub.length; head.set(asPub, 21);
  return concat(head, ct);
}
async function pushSend(sub, payload, urgent) {
  let s = JSON.stringify(payload);
  if (te.encode(s).length > 3000) { payload = { ...payload, body: clip(payload.body, 300), image: undefined }; s = JSON.stringify(payload); }
  const body = await pushEncrypt(sub.p256dh, sub.auth, te.encode(s));
  const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: await vapidHeader(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: urgent ? 'high' : 'normal' }, body });
  const txt = r.ok ? '' : (await r.text().catch(() => '')).slice(0, 160);
  return { ok: r.ok, status: r.status, txt };
}
// Envoie à tous les appareils actifs du compte (filtrés par catégorie) ; enlève les abonnements expirés
async function pushToUser(uid, payload, cat, urgent, onlyId) {
  const subs = (await db(`push_subscriptions?select=id,endpoint,p256dh,auth,cats,fails,enabled&user_id=eq.${uid}${onlyId ? `&id=eq.${onlyId}` : '&enabled=eq.true'}`)) || [];
  const elig = subs.filter(s => onlyId || !Array.isArray(s.cats) || !s.cats.length || s.cats.includes(cat));
  if (!elig.length) return { sent: 0, devices: 0, errors: [] };
  let sent = 0; const errors = [];
  for (const s of elig) {
    try {
      const r = await pushSend(s, payload, urgent);
      if (r.ok) { sent++; await db(`push_subscriptions?id=eq.${s.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ last_ok: new Date().toISOString(), fails: 0, last_err: null }) }); }
      else if (r.status === 404 || r.status === 410) { await db(`push_subscriptions?id=eq.${s.id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); errors.push('appareil désabonné'); }
      else { errors.push(`${r.status} ${r.txt}`); await db(`push_subscriptions?id=eq.${s.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ fails: (s.fails || 0) + 1, last_err: `${r.status} ${r.txt}`.slice(0, 200) }) }); }
    } catch (e) { errors.push(String(e && e.message || e).slice(0, 160)); }
  }
  return { sent, devices: elig.length, errors };
}
// ===== Vault Philou · moteur des notifications (v78, abonnements et relevés bancaires : v83)
// Même code côté serveur (fonction Supabase « notif ») et dans la version Claude : à partir des données du stock,
// des réglages et de l'historique des prix, il propose des notifications. Il ne les envoie pas : chaque
// proposition porte une clé anti-doublon (dedupe) et un délai minimal (cooldown, en heures).
const NotifEngine = (() => {
  const CATS = [
    { id: 'marche', label: 'Marché', desc: 'Prix des cartes et valeur du stock' },
    { id: 'ventes', label: 'Ventes', desc: 'Boutique, commandes et paiements Stripe' },
    { id: 'stock', label: 'Stock', desc: 'Articles qui dorment, infos manquantes, stock faible' },
    { id: 'finances', label: 'Finances', desc: 'Objectifs, rentabilité et récapitulatifs' },
    { id: 'systeme', label: 'Système', desc: 'Synchronisation, intégrations et automatisations' },
  ];
  // ch : canaux par défaut · mode : instant | jour | semaine · prio : 1 info, 2 normale, 3 importante
  // th : seuils réglables · f : champs de réglage affichés (k, l = libellé, u = unité, min, max, step, opts)
  const TYPES = {
    prix_variation: { cat: 'marche', l: 'Hausse ou baisse d’une carte', d: 'Quand la valeur d’une carte de ton stock bouge fortement', ch: ['app', 'push', 'discord'], mode: 'instant', prio: 2, cd: 0,
      th: { seuil: 20, jours: 7, minPrix: 2, minEcart: 1 },
      f: [{ k: 'seuil', l: 'Variation', u: '%', min: 5, max: 200, step: 1 }, { k: 'jours', l: 'Sur', u: 'jours', min: 1, max: 60, step: 1 }, { k: 'minPrix', l: 'Cartes à partir de', u: '€', min: 0, max: 500, step: 0.5 }, { k: 'minEcart', l: 'Écart minimal', u: '€', min: 0, max: 500, step: 0.5 }] },
    prix_objectif: { cat: 'marche', l: 'Objectif de prix atteint', d: 'Une carte atteint le prix de vente visé (réglé dans sa fiche)', ch: ['app', 'push'], mode: 'instant', prio: 3, cd: 24 * 7 },
    opportunite: { cat: 'marche', l: 'Opportunité d’achat', d: 'Une carte passe sous ton prix de rachat (réglé dans sa fiche)', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 24 * 7 },
    stock_valeur: { cat: 'marche', l: 'Valeur totale du stock', d: 'Variation importante de la valeur de ton stock', ch: ['app'], mode: 'instant', prio: 2, cd: 0,
      th: { seuil: 10, jours: 7 }, f: [{ k: 'seuil', l: 'Variation', u: '%', min: 2, max: 100, step: 1 }, { k: 'jours', l: 'Sur', u: 'jours', min: 1, max: 60, step: 1 }] },
    marche_tendance: { cat: 'marche', l: 'Mouvement inhabituel du marché', d: 'La plupart de tes cartes d’un jeu bougent dans le même sens', ch: ['app'], mode: 'jour', prio: 1, cd: 0,
      th: { seuil: 10, jours: 7, min: 5 }, f: [{ k: 'seuil', l: 'Variation médiane', u: '%', min: 3, max: 100, step: 1 }, { k: 'min', l: 'Au moins', u: 'cartes', min: 3, max: 50, step: 1 }] },

    commande: { cat: 'ventes', l: 'Nouvelle commande', d: 'Paiement confirmé sur ta boutique', ch: ['app', 'push', 'discord', 'email'], mode: 'instant', prio: 3, cd: 0 },
    paiement_echec: { cat: 'ventes', l: 'Paiement échoué', d: 'Un paiement Stripe n’a pas abouti', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 0 },
    a_expedier: { cat: 'ventes', l: 'Commande à expédier', d: 'Rappel quand une commande payée attend', ch: ['app', 'push'], mode: 'instant', prio: 3, cd: 24,
      th: { jours: 2 }, f: [{ k: 'jours', l: 'Rappel après', u: 'jours', min: 1, max: 14, step: 1 }] },
    remboursement: { cat: 'ventes', l: 'Annulation ou remboursement', d: 'Commande remboursée ou paiement annulé', ch: ['app', 'push', 'email'], mode: 'instant', prio: 2, cd: 0 },
    epuise: { cat: 'ventes', l: 'Article épuisé', d: 'Plus aucun exemplaire en boutique', ch: ['app'], mode: 'instant', prio: 1, cd: 0 },
    reserve: { cat: 'ventes', l: 'Article réservé', d: 'Un client est en train de payer', ch: ['app'], mode: 'instant', prio: 1, cd: 0 },

    stock_ancien: { cat: 'stock', l: 'Article en stock depuis longtemps', d: 'Articles achetés il y a longtemps et pas encore vendus', ch: ['app'], mode: 'semaine', prio: 1, cd: 24 * 7,
      th: { jours: 90 }, f: [{ k: 'jours', l: 'Après', u: 'jours', min: 14, max: 730, step: 1 }] },
    prix_incoherent: { cat: 'stock', l: 'Prix de vente à revoir', d: 'Prix en boutique trop loin de la valeur du marché', ch: ['app'], mode: 'jour', prio: 2, cd: 24 * 7,
      th: { ecart: 25 }, f: [{ k: 'ecart', l: 'Écart', u: '%', min: 5, max: 200, step: 1 }] },
    infos_incompletes: { cat: 'stock', l: 'Informations incomplètes', d: 'Image, lien Cardmarket, prix ou coût manquant', ch: ['app'], mode: 'semaine', prio: 1, cd: 24 * 7 },
    stock_faible: { cat: 'stock', l: 'Stock faible', d: 'Un article dont il ne reste presque plus d’exemplaires', ch: ['app'], mode: 'instant', prio: 1, cd: 24 * 30,
      th: { seuil: 1 }, f: [{ k: 'seuil', l: 'Quand il en reste', u: 'ou moins', min: 0, max: 20, step: 1 }] },
    rentabilite_ok: { cat: 'stock', l: 'Achat remboursé', d: 'Les ventes d’un achat (display, lot…) couvrent son prix', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 24 * 3650 },

    objectif_ca: { cat: 'finances', l: 'Objectif de chiffre d’affaires', d: 'Ventes du mois au-dessus de ton objectif', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 0,
      th: { montant: 0 }, f: [{ k: 'montant', l: 'Objectif mensuel', u: '€', min: 0, max: 1000000, step: 10 }] },
    objectif_benef: { cat: 'finances', l: 'Objectif de bénéfice', d: 'Bénéfice net du mois au-dessus de ton objectif', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 0,
      th: { montant: 0 }, f: [{ k: 'montant', l: 'Objectif mensuel', u: '€', min: 0, max: 1000000, step: 10 }] },
    objectif_epargne: { cat: 'finances', l: 'Objectif atteint', d: 'Un de tes objectifs (barre en haut du site) est atteint', ch: ['app', 'push', 'discord'], mode: 'instant', prio: 2, cd: 24 * 3650 },
    rentabilite_var: { cat: 'finances', l: 'Variation de la rentabilité', d: 'Ta marge sur 30 jours change nettement', ch: ['app'], mode: 'jour', prio: 1, cd: 24 * 14,
      th: { points: 10 }, f: [{ k: 'points', l: 'Écart de marge', u: 'points', min: 2, max: 100, step: 1 }] },
    recap: { cat: 'finances', l: 'Récapitulatif des performances', d: 'Ventes, bénéfice, stock et cartes qui bougent', ch: ['app', 'discord'], mode: 'instant', prio: 1, cd: 0,
      th: { freq: 'semaine' }, f: [{ k: 'freq', l: 'Fréquence', opts: [['jour', 'Chaque jour'], ['semaine', 'Chaque lundi'], ['mois', 'Le 1er du mois']] }] },
    abonnement_echeance: { cat: 'finances', l: 'Prélèvement d’abonnement à venir', d: 'Quelques jours avant chaque échéance d’un abonnement actif', ch: ['app'], mode: 'instant', prio: 1, cd: 24 * 20,
      th: { jours: 2 }, f: [{ k: 'jours', l: 'Prévenir', u: 'jour(s) avant', min: 0, max: 10, step: 1 }] },
    abonnement_hausse: { cat: 'finances', l: 'Hausse de prix d’un abonnement', d: 'Un prélèvement de ton relevé bancaire est plus cher que le prix enregistré', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 24 * 300 },

    connexion: { cat: 'systeme', l: 'Nouvelle connexion à ton compte', d: 'Un appareil vient de se connecter à ton compte en ligne (appareil, adresse IP, heure)', ch: ['app', 'push'], mode: 'instant', prio: 3, cd: 1 },
    sync_erreur: { cat: 'systeme', l: 'Erreur de synchronisation', d: 'Tes changements n’arrivent pas au serveur', ch: ['app'], mode: 'instant', prio: 2, cd: 24 },
    api_erreur: { cat: 'systeme', l: 'Problème de connexion à une API', d: 'Stripe, Whatnot, Cardmarket… ne répond pas', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 24 },
    integration: { cat: 'systeme', l: 'Intégration en panne', d: 'Discord, e-mail ou push n’arrivent plus à envoyer', ch: ['app', 'push'], mode: 'instant', prio: 2, cd: 24 },
    automatisation: { cat: 'systeme', l: 'Automatisation échouée', d: 'Une tâche programmée (récap, alertes…) a échoué', ch: ['app', 'push'], mode: 'instant', prio: 3, cd: 24 },
    donnees_marche: { cat: 'systeme', l: 'Données de marché à actualiser', d: 'Les prix Cardmarket n’ont pas été mis à jour', ch: ['app'], mode: 'instant', prio: 1, cd: 48 },
  };
  const CHANNELS = [
    { id: 'app', l: 'Dans l’appli' }, { id: 'push', l: 'Téléphone (push)' }, { id: 'discord', l: 'Discord' }, { id: 'email', l: 'E-mail' },
  ];

  function defaults() {
    const types = {};
    for (const [id, t] of Object.entries(TYPES)) types[id] = { on: true, ch: t.ch.slice(), mode: t.mode, prio: t.prio, th: { ...(t.th || {}) } };
    return {
      v: 1,
      channels: { app: true, push: true, discord: true, email: false },
      email: '',
      quiet: { on: true, from: '22:30', to: '08:00', urgent: false },
      dnd: { until: null },
      digest: { at: '19:00', day: 1 },
      cooldown: 24,
      types,
    };
  }
  // Réglages enregistrés + valeurs par défaut (pour les types ajoutés plus tard)
  function prefsOf(p) {
    const d = defaults(); p = p && typeof p === 'object' ? p : {};
    const out = { ...d, ...p, channels: { ...d.channels, ...(p.channels || {}) }, quiet: { ...d.quiet, ...(p.quiet || {}) },
      dnd: { ...d.dnd, ...(p.dnd || {}) }, digest: { ...d.digest, ...(p.digest || {}) }, types: {} };
    for (const id of Object.keys(TYPES)) {
      const a = d.types[id], b = (p.types && p.types[id]) || {};
      out.types[id] = { ...a, ...b, ch: Array.isArray(b.ch) ? b.ch.filter(c => CHANNELS.some(x => x.id === c)) : a.ch, th: { ...a.th, ...(b.th || {}) } };
    }
    return out;
  }

  // ---- Petits outils (mêmes règles que le site)
  const cents = n => Math.round(n * 100) / 100;
  const eur = n => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(n || 0);
  const pctTxt = p => `${p > 0 ? '+' : '−'}${Math.abs(p) >= 10 ? Math.round(Math.abs(p)) : (Math.round(Math.abs(p) * 10) / 10).toString().replace('.', ',')} %`;
  const mkey = s => { const m = /^(\d{4})-(\d{2})/.exec(s || ''); return m ? (+m[1]) * 12 + (+m[2] - 1) : null; };
  const qteOf = e => Math.max(1, Math.round(e.qte || 1));
  const puOf = e => typeof e.pu === 'number' ? e.pu : (e.montant || 0) / qteOf(e);
  const lastCote = t => { const c = Array.isArray(t.cotes) ? t.cotes : []; return c.length ? c[c.length - 1] : null; };
  const dnum = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : null; };
  const dstr = n => new Date(n * 864e5).toISOString().slice(0, 10);
  const GNAME = { pokemon: 'Pokémon', onepiece: 'One Piece', lorcana: 'Lorcana', riftbound: 'Riftbound', babaticket: 'Babaticket', divers: 'Divers', autre: 'Autres jeux' };
  const gameName = id => GNAME[id] || 'Autres jeux';
  const median = a => { const s = a.slice().sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
  function norm(e) {
    if (e.kind === 'achat' && e.cat === 'cartes') return { ...e, kind: 'tcg', jeu: 'autre', sens: 'achat' };
    if (e.kind === 'vente') return { ...e, kind: 'tcg', jeu: 'autre', sens: 'vente', libelle: e.article, montant: e.prix };
    return e;
  }
  // Jeu Cardmarket d'après le lien (…/fr/Pokemon/…)
  const CM_GAME = { pokemon: 'Pokemon', onepiece: 'OnePiece', lorcana: 'Lorcana', riftbound: 'Riftbound' };
  function refOf(t) {
    if (t.cm && t.cm.id && t.cm.g) return `cm:${t.cm.g}:${t.cm.id}`;
    try {
      const u = new URL(t.lien || ''); const id = u.searchParams.get('idProduct');
      if (id && /^\d+$/.test(id)) { const g = (u.pathname.split('/').filter(Boolean)[1]) || CM_GAME[t.jeu] || ''; if (g) return `cm:${g}:${id}`; }
    } catch (_) { /* pas de lien */ }
    return null;
  }
  const imgOf = t => Array.isArray(t.img) && t.img.length ? String(t.img[0]).replace('/low.webp', '/high.webp') : '';

  // ---- Calculs (copie du moteur du site)
  function calc(raw, today) {
    const NOWK = mkey(today);
    const all = raw.map(norm);
    const of = k => all.filter(e => e.kind === k);
    function subCost(a, k) {
      const s = mkey(a.date); if (s === null || k < s) return 0;
      const end = a.actif === false ? (mkey(a.fin) ?? s) : Infinity;
      if (k > end) return 0;
      const m = aboPrice(a, k);
      if (a.freq === 'annuel') return ((k - s) % 12 === 0) ? m : 0;
      return m;
    }
    const implicitCost = t => (t.kind === 'tcg' && t.sens === 'vente' && !t.achatId && typeof t.cout === 'number' && t.cout > 0) ? t.cout : 0;
    const costDate = t => t.cdate || t.date;
    function flowOf(e) {
      if (e.kind === 'tcg') return e.sens === 'vente' ? e.montant : -e.montant;
      if (e.kind === 'achat' && e.cat === 'abonnement') { const s = mkey(e.date); if (s === null) return 0; let t = 0; for (let k = s; k <= NOWK; k++) t += subCost(e, k); return -t; }
      if (e.kind === 'achat') return -e.montant;
      if (e.kind === 'releve') return releveFlow(e);
      return 0;
    }
    const soldeOf = c => cents((c.solde || 0) + all.filter(e => e.compteId === c._id && e.kind !== 'compte').reduce((s, e) => s + flowOf(e), 0));
    function soldMap() { const m = new Map(); of('tcg').forEach(t => { if (t.sens === 'vente' && t.achatId) m.set(t.achatId, (m.get(t.achatId) || 0) + qteOf(t)); }); return m; }
    function stockItems() {
      const sold = soldMap();
      return of('tcg').filter(t => t.sens === 'achat').map(t => {
        const rem = Math.max(0, qteOf(t) - (sold.get(t._id) || 0)); if (!rem) return null;
        const lc = lastCote(t);
        return { t, rem, val: cents((lc ? lc.prix : puOf(t)) * rem), cost: cents(puOf(t) * rem), coted: !!lc };
      }).filter(Boolean);
    }
    const cashTotal = () => cents(of('compte').reduce((s, c) => s + soldeOf(c), 0));
    function stockTotals() { const it = stockItems(); return { val: cents(it.reduce((s, x) => s + x.val, 0)), cost: cents(it.reduce((s, x) => s + x.cost, 0)), items: it }; }
    function monthTotals(k) {
      const ach = of('achat'), tcg = of('tcg');
      const abos = ach.filter(a => a.cat === 'abonnement').reduce((s, a) => s + subCost(a, k), 0);
      const autres = ach.filter(a => a.cat === 'autre' && mkey(a.date) === k).reduce((s, a) => s + a.montant, 0);
      const inMonth = tcg.filter(t => mkey(t.date) === k);
      const hidden = tcg.filter(t => implicitCost(t) && mkey(costDate(t)) === k);
      const tcgOut = inMonth.filter(t => t.sens === 'achat' && !t.obtenu).reduce((s, t) => s + t.montant, 0) + hidden.reduce((s, t) => s + implicitCost(t), 0);
      const ventes = inMonth.filter(t => t.sens === 'vente');
      const tcgIn = ventes.reduce((s, t) => s + t.montant, 0);
      const marge = ventes.filter(t => typeof t.cout === 'number').reduce((s, t) => s + t.montant - t.cout, 0);
      const out = abos + autres + tcgOut;
      return { abos, autres, tcgOut, tcgIn, marge, out, net: tcgIn - out, nV: ventes.length };
    }
    function goalValue(g) {
      const src = g && g.source || 'total';
      if (src === 'total') return cashTotal() + stockTotals().val;
      if (src === 'cash') return cashTotal();
      const c = of('compte').find(x => x._id === src); return c ? soldeOf(c) : 0;
    }
    return { NOWK, all, of, soldMap, stockItems, stockTotals, cashTotal, monthTotals, goalValue };
  }

  // Série de valeurs d'un article : prix du marché relevés chaque jour (hist), sinon tes cotes saisies à la main
  function seriesOf(t, hist) {
    const ref = refOf(t);
    const auto = ref && hist && hist[ref];
    if (auto && auto.length >= 2) return { src: 'auto', ref, pts: auto.filter(p => p && p.v > 0 && p.d).map(p => ({ d: p.d, v: +p.v })).sort((a, b) => a.d < b.d ? -1 : 1) };
    const c = (Array.isArray(t.cotes) ? t.cotes : []).filter(x => x && x.date && x.prix > 0).map(x => ({ d: x.date, v: +x.prix }));
    if (auto && auto.length === 1) { const a = auto[0]; if (!c.some(x => x.d === a.d)) c.push({ d: a.d, v: +a.v }); }
    return { src: 'manuel', ref, pts: c.sort((a, b) => a.d < b.d ? -1 : 1) };
  }
  // Valeur « lissée » autour d'un jour : médiane des relevés à ± r jours (écarte une vente atypique isolée)
  function around(pts, day, r) { const vs = pts.filter(p => Math.abs(dnum(p.d) - day) <= r).map(p => p.v); return vs.length ? median(vs) : null; }
  // Variation d'une série sur « jours » : null si les données ne suffisent pas
  function variation(s, jours, todayN) {
    const pts = s.pts; if (pts.length < 2) return null;
    const last = pts[pts.length - 1], lastN = dnum(last.d);
    if (todayN - lastN > (s.src === 'auto' ? 3 : 10)) return null;                  // relevé trop ancien
    const target = lastN - jours;
    const before = pts.filter(p => dnum(p.d) <= target);
    if (!before.length) return null;
    const ref = before[before.length - 1], refN = dnum(ref.d);
    if (target - refN > Math.max(3, jours * 0.5)) return null;                         // trou trop grand dans l'historique
    let cur = last.v, old = ref.v;
    if (s.src === 'auto') { cur = around(pts, lastN, 1) ?? cur; old = around(pts, refN, 1) ?? old; }
    if (!(old > 0)) return null;
    return { old: cents(old), cur: cents(cur), pct: (cur - old) / old * 100, days: Math.round(lastN - refN), last: last.d };
  }

  const linkOf = (base, q) => base + (base.includes('?') ? '&' : '?') + q;

  // ---- Abonnements : prix en vigueur un mois donné, prochaine échéance
  function aboPrice(a, k) {
    let m = a.montant || 0;
    if (Array.isArray(a.avant) && k != null) { const p = a.avant.filter(x => x && k < x.k).sort((x, y) => x.k - y.k)[0]; if (p && typeof p.m === 'number') m = p.m; }
    return m;
  }
  const pad2 = n => String(n).padStart(2, '0');
  function addMonths(iso, n) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); if (!m) return null;
    const y = +m[1], mo = +m[2] - 1 + n, d = +m[3], Y = y + Math.floor(mo / 12), M = ((mo % 12) + 12) % 12;
    const last = new Date(Date.UTC(Y, M + 1, 0)).getUTCDate();
    return `${Y}-${pad2(M + 1)}-${pad2(Math.min(d, last))}`;
  }
  function nextDue(a, today) {
    if (!a || a.actif === false || !/^\d{4}-\d{2}-\d{2}/.test(a.date || '')) return null;
    const step = a.freq === 'annuel' ? 12 : 1, tn = dnum(today);
    let k = 0, d = a.date;
    while (dnum(d) < tn && k < 2400) { k += step; d = addMonths(a.date, k); }
    return d;
  }
  // ---- Relevés bancaires : solde, marchands, paiements récurrents
  const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  function releveFlow(e) { return cents((Array.isArray(e.ops) ? e.ops : []).reduce((s, o) => s + (o && !o.x && typeof o.m === 'number' ? o.m : 0), 0)); }
  const MERCHANTS = [[/netflix/, 'Netflix'], [/spotify/, 'Spotify'], [/deezer/, 'Deezer'], [/disney/, 'Disney+'], [/canal\s?\+|canalplus|canal plus/, 'Canal+'], [/prime\s?video|amazon\s?prime|amzn\s?prime|prime\s?member/, 'Amazon Prime'],
    [/apple\.com|itunes|icloud|apple services/, 'Apple'], [/google\s?(one|storage|play)|youtube/, 'Google'], [/playstation|\bpsn\b|sony interactive/, 'PlayStation'], [/xbox|microsoft/, 'Microsoft'], [/nintendo/, 'Nintendo'],
    [/adobe/, 'Adobe'], [/openai|chatgpt/, 'ChatGPT'], [/anthropic|claude\.ai/, 'Claude'], [/basic.?fit/, 'Basic-Fit'], [/fitness\s?park/, 'Fitness Park'], [/crunchyroll/, 'Crunchyroll'], [/twitch/, 'Twitch'], [/patreon/, 'Patreon'],
    [/dropbox/, 'Dropbox'], [/notion/, 'Notion'], [/canva/, 'Canva'], [/free\s?mobile/, 'Free Mobile'], [/free\s?(telecom|haut debit|box)|freebox/, 'Free'], [/red\s?by\s?sfr/, 'RED by SFR'], [/\bsfr\b/, 'SFR'], [/bouygues|b&you/, 'Bouygues Telecom'],
    [/\bsosh\b/, 'Sosh'], [/\borange\b/, 'Orange'], [/navigo|comutitres/, 'Navigo'], [/\bedf\b/, 'EDF'], [/engie/, 'Engie'], [/cardmarket|sammelkartenmarkt/, 'Cardmarket'], [/vinted/, 'Vinted'], [/whatnot/, 'Whatnot'],
    [/stripe/, 'Stripe'], [/paypal/, 'PayPal'], [/uber\s?eats/, 'Uber Eats'], [/deliveroo/, 'Deliveroo'], [/just\s?eat/, 'Just Eat'], [/\buber\b/, 'Uber'], [/\bbolt\b/, 'Bolt'], [/amazon|amzn/, 'Amazon'], [/\bsncf|ouigo/, 'SNCF'], [/\bratp\b/, 'RATP'],
    [/mcdonald|\bmcdo\b/, 'McDonald’s'], [/burger\s?king/, 'Burger King'], [/\bkfc\b/, 'KFC'], [/starbucks/, 'Starbucks'], [/carrefour/, 'Carrefour'], [/leclerc/, 'E.Leclerc'], [/auchan/, 'Auchan'], [/\blidl\b/, 'Lidl'], [/\baldi\b/, 'Aldi'],
    [/monoprix/, 'Monoprix'], [/franprix/, 'Franprix'], [/intermarche/, 'Intermarché'], [/super\s?u\b|hyper\s?u\b|u express/, 'Magasins U'], [/picard/, 'Picard'], [/fnac/, 'Fnac'], [/darty/, 'Darty'], [/decathlon/, 'Decathlon'],
    [/zalando/, 'Zalando'], [/\bshein\b/, 'Shein'], [/\btemu\b/, 'Temu'], [/aliexpress/, 'AliExpress'], [/ebay/, 'eBay'], [/leboncoin/, 'Leboncoin'], [/steam(games|powered)?\b/, 'Steam'], [/ugc\b/, 'UGC'], [/pathe/, 'Pathé'],
    [/pokemon\s?center/, 'Pokémon Center'], [/ultra\s?jeux/, 'Ultra Jeux'], [/philibert/, 'Philibert'], [/lydia/, 'Lydia'], [/sumeria/, 'Sumeria'], [/revolut/, 'Revolut'], [/doctolib/, 'Doctolib'], [/ameli|cpam/, 'Assurance maladie']];
  function merchant(label) {
    const s = fold(label);
    for (const [re, n] of MERCHANTS) if (re.test(s)) return { n, k: fold(n) };
    const t = s.replace(/^(paiement|achat|facture|pmt|carte)\s+(par\s+)?(carte|cb)?\b\s*/, '').replace(/^(cb|carte)\s*(x?\*?\d{4})?\s*/, '')
      .replace(/^(prlv|prelevement|prelev|prel)\s+(sepa\s+)?/, '').replace(/^(vir|virement)\s+(sepa\s+)?(recu|emis|inst(antane)?|permanent|europeen)?\s*(de|vers|a|en faveur de|pour|du|au)?\s*/, '')
      .replace(/\b\d{1,2}[\/.]\d{1,2}([\/.]\d{2,4})?\b/g, ' ').replace(/\b(ech|ref|id|mdt|rum|emetteur|libelle|motif|nnn|cb|fact|date|tx|trx)\b[\s\/:.\-]*[a-z0-9]*/g, ' ')
      .replace(/[^a-z&' ]+/g, ' ').replace(/\b(sepa|sas|sarl|eurl|sa|fr|paris|france|com|www)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const w = t.split(' ').filter(x => x.length > 1).slice(0, 3).join(' ');
    return { n: w ? w.replace(/(^|\s)\S/g, c => c.toUpperCase()) : 'Opération', k: w || '?' };
  }
  function opsOf(raw) { const out = []; (raw || []).forEach(e => { if (e && e.kind === 'releve' && Array.isArray(e.ops)) e.ops.forEach((o, i) => { if (o && o.d) out.push({ ...o, rid: e._id, i, compteId: e.compteId }); }); }); return out; }
  // Paiements qui reviennent chaque mois ou chaque année (au moins deux, à intervalle régulier, montant stable)
  function recurrents(raw, today) {
    const tn = dnum(today), g = new Map();
    opsOf(raw).filter(o => o.m < 0 && !o.it && o.c !== 'retraits' && o.c !== 'interne' && o.c !== 'virements' && o.c !== 'tcg').forEach(o => {
      const mk = merchant(o.l || o.n); if (mk.k === '?') return;
      if (!g.has(mk.k)) g.set(mk.k, { k: mk.k, n: mk.n, ops: [] }); g.get(mk.k).ops.push(o);
    });
    const res = [];
    for (const x of g.values()) {
      const L = x.ops.slice().sort((a, b) => a.d.localeCompare(b.d) || (a.m - b.m)); if (L.length < 2) continue;
      const iv = []; for (let i = 1; i < L.length; i++) iv.push(dnum(L[i].d) - dnum(L[i - 1].d));
      const mi = median(iv); let freq = null;
      if (mi >= 26 && mi <= 35) freq = 'mensuel'; else if (mi >= 350 && mi <= 380) freq = 'annuel'; else continue;
      const reg = iv.filter(v => freq === 'mensuel' ? v >= 24 && v <= 38 : v >= 340 && v <= 390).length / iv.length;
      if (reg < 0.75) continue;
      const amts = L.map(o => -o.m), med = median(amts), stable = amts.filter(a => Math.abs(a - med) <= Math.max(1, med * 0.25)).length / amts.length;
      if (stable < 0.7) continue;
      const lastD = L[L.length - 1].d; if (tn - dnum(lastD) > (freq === 'mensuel' ? 50 : 420)) continue;
      const last = amts[amts.length - 1], prev = amts.length > 1 ? amts[amts.length - 2] : null;
      res.push({ key: x.k, nom: x.n, freq, last: cents(last), prev: prev != null ? cents(prev) : null, var: prev != null ? cents(last - prev) : 0, lastDate: lastD, first: L[0].d,
        next: addMonths(lastD, freq === 'mensuel' ? 1 : 12), n: L.length, mensuel: cents(freq === 'mensuel' ? last : last / 12), annuel: cents(freq === 'mensuel' ? last * 12 : last),
        conf: L.length >= 3 ? 'sure' : 'probable', compteId: L[L.length - 1].compteId, ops: L.map(o => ({ d: o.d, m: o.m, rid: o.rid, i: o.i })) });
    }
    return res.sort((a, b) => b.annuel - a.annuel);
  }
  // Abonnement déjà enregistré pour ce paiement récurrent (même marchand)
  function aboMatch(abos, r) {
    const nk = fold(r.nom), key = r.key;
    return (abos || []).find(a => { const al = fold(a.libelle); if (!al) return false; return al === nk || al.includes(nk) || nk.includes(al) || merchant(a.libelle).k === key; }) || null;
  }

  // ---- Évaluation : renvoie les notifications à créer
  // o = { raw, prefs, today, hist, base, ctx:{ market:{updated}, orders:[…], shop:{…} } }
  function evaluate(o) {
    const P = prefsOf(o.prefs), T = P.types, today = o.today, todayN = dnum(today), base = o.base || 'https://stock.philoudng.fr/';
    const C = calc(o.raw || [], today), out = [];
    const on = id => T[id] && T[id].on;
    const th = id => (T[id] && T[id].th) || {};
    const fiche = id => linkOf(base, 'vue=stock&e=' + encodeURIComponent(id));
    const add = n => out.push({ prio: T[n.type] ? T[n.type].prio : 2, cd: TYPES[n.type] ? TYPES[n.type].cd : 24, ...n, cat: TYPES[n.type] ? TYPES[n.type].cat : 'systeme' });
    const items = C.stockItems();
    const sold = C.soldMap();

    // 1) Marché : chaque carte, objectifs de prix, valeur du stock, tendance par jeu
    const pv = th('prix_variation'), jours = Math.max(1, Math.round(pv.jours || 7));
    const moves = [];
    for (const x of items) {
      const t = x.t; if (t.alerte === false) continue;
      const s = seriesOf(t, o.hist);
      const v = variation(s, jours, todayN);
      const name = t.libelle || 'Article';
      if (v) moves.push({ x, v, s });
      if (v && on('prix_variation') && v.old >= (pv.minPrix || 0)) {
        const diff = cents(v.cur - v.old);
        if (Math.abs(v.pct) >= (pv.seuil || 20) && Math.abs(diff) >= (pv.minEcart || 0)) {
          const dir = v.pct > 0 ? 'up' : 'down', step = Math.floor(Math.abs(v.pct) / (pv.seuil || 20));
          add({ type: 'prix_variation', prio: Math.abs(v.pct) >= 2 * (pv.seuil || 20) ? 3 : T.prix_variation.prio,
            title: `${name} ${pctTxt(v.pct)}`,
            body: `${eur(v.old)} → ${eur(v.cur)} en ${v.days} jours (${diff > 0 ? '+' : '−'}${eur(Math.abs(diff))}${x.rem > 1 ? ` l’unité, ${diff > 0 ? '+' : '−'}${eur(Math.abs(diff * x.rem))} sur tes ${x.rem}` : ''}).${s.src === 'manuel' ? ' D’après tes cotes saisies.' : ''}`,
            link: fiche(t._id), image: imgOf(t),
            data: { e: t._id, ref: s.ref, old: v.old, cur: v.cur, pct: Math.round(v.pct * 10) / 10, diff, qty: x.rem, days: v.days, src: s.src, jeu: t.jeu, dir,
              actions: [{ l: 'Voir la fiche', u: fiche(t._id) }].concat(t.lien ? [{ l: 'Cardmarket', u: t.lien }] : []) },
            dedupe: `prix:${t._id}:${dir}:${step}`, cd: jours * 24 });
        }
      }
      const last = s.pts.length ? s.pts[s.pts.length - 1] : null;
      if (last && todayN - dnum(last.d) <= 5) {
        if (on('prix_objectif') && t.cible > 0 && last.v >= t.cible)
          add({ type: 'prix_objectif', title: `${name} a atteint ton prix visé`, body: `${eur(last.v)} aujourd’hui pour un objectif de ${eur(t.cible)}${x.rem > 1 ? ` · ${x.rem} en stock` : ''}. C’est peut-être le moment de vendre.`,
            link: fiche(t._id), image: imgOf(t), data: { e: t._id, cur: last.v, cible: t.cible, actions: [{ l: 'Voir la fiche', u: fiche(t._id) }] }, dedupe: `cible:${t._id}:${t.cible}` });
        if (on('opportunite') && t.rachat > 0 && last.v <= t.rachat)
          add({ type: 'opportunite', title: `${name} sous ton prix de rachat`, body: `${eur(last.v)} aujourd’hui, sous les ${eur(t.rachat)} que tu t’es fixés. Bonne occasion pour en reprendre.`,
            link: fiche(t._id), image: imgOf(t), data: { e: t._id, cur: last.v, rachat: t.rachat, actions: [{ l: 'Voir la fiche', u: fiche(t._id) }].concat(t.lien ? [{ l: 'Cardmarket', u: t.lien }] : []) }, dedupe: `rachat:${t._id}:${t.rachat}` });
      }
    }
    if (on('stock_valeur')) {
      const sv = th('stock_valeur'), j2 = Math.max(1, Math.round(sv.jours || 7));
      let now = 0, then = 0, n = 0;
      for (const x of items) { const v = variation(seriesOf(x.t, o.hist), j2, todayN); if (v) { now += v.cur * x.rem; then += v.old * x.rem; n++; } }
      if (n >= 3 && then > 20) {
        const pct = (now - then) / then * 100;
        if (Math.abs(pct) >= (sv.seuil || 10)) {
          const dir = pct > 0 ? 'up' : 'down', step = Math.floor(Math.abs(pct) / (sv.seuil || 10));
          add({ type: 'stock_valeur', title: `Valeur de ton stock ${pctTxt(pct)}`, body: `Tes ${n} articles suivis passent de ${eur(then)} à ${eur(now)} en ${j2} jours (${now > then ? '+' : '−'}${eur(Math.abs(now - then))}).`,
            link: linkOf(base, 'vue=stock'), data: { old: cents(then), cur: cents(now), pct: Math.round(pct * 10) / 10, n, dir }, dedupe: `valeur:${dir}:${step}`, cd: j2 * 24 });
        }
      }
    }
    if (on('marche_tendance')) {
      const mt = th('marche_tendance'); const byGame = {};
      moves.filter(m => m.s.src === 'auto').forEach(m => { (byGame[m.x.t.jeu] = byGame[m.x.t.jeu] || []).push(m.v.pct); });
      for (const [g, arr] of Object.entries(byGame)) {
        if (arr.length < (mt.min || 5)) continue;
        const med = median(arr), same = arr.filter(p => Math.sign(p) === Math.sign(med)).length / arr.length;
        if (Math.abs(med) >= (mt.seuil || 10) && same >= 0.7) {
          const dir = med > 0 ? 'up' : 'down';
          add({ type: 'marche_tendance', title: `${gameName(g)} : le marché ${dir === 'up' ? 'monte' : 'baisse'}`, body: `${arr.length} de tes cartes ${gameName(g)} bougent ensemble : ${pctTxt(med)} en médiane sur ${jours} jours (${Math.round(same * 100)} % dans le même sens).`,
            link: linkOf(base, 'vue=stock'), data: { jeu: g, pct: Math.round(med * 10) / 10, n: arr.length, dir }, dedupe: `marche:${g}:${dir}`, cd: jours * 24 });
        }
      }
    }

    // 2) Stock : articles qui dorment, infos manquantes, stock faible, achats remboursés
    if (on('stock_ancien')) {
      const lim = Math.max(1, th('stock_ancien').jours || 90);
      const old = items.filter(x => x.t.date && todayN - dnum(x.t.date) >= lim).sort((a, b) => b.val - a.val);
      if (old.length) {
        const val = cents(old.reduce((s, x) => s + x.val, 0));
        add({ type: 'stock_ancien', title: `${old.length} article${old.length > 1 ? 's' : ''} en stock depuis plus de ${lim} jours`, body: `${eur(val)} immobilisés. Le plus gros : ${old.slice(0, 3).map(x => x.t.libelle).join(', ')}.`,
          link: linkOf(base, 'vue=stock'), data: { ids: old.slice(0, 50).map(x => x.t._id), n: old.length, val }, dedupe: `ancien:${Math.floor(todayN / 7)}` });
      }
    }
    if (on('infos_incompletes')) {
      const cards = ['pokemon', 'onepiece', 'lorcana', 'riftbound'];
      const lite = !!(o.ctx && o.ctx.lite);   // version Claude : ni images ni liens Cardmarket
      const noImg = lite ? [] : items.filter(x => cards.includes(x.t.jeu) && !(Array.isArray(x.t.img) && x.t.img.length));
      const noLink = lite ? [] : items.filter(x => cards.includes(x.t.jeu) && !x.t.lien && !(x.t.cm && x.t.cm.id));
      const noCost = C.of('tcg').filter(t => t.sens === 'vente' && typeof t.cout !== 'number' && !t.achatId && todayN - dnum(t.date) <= 120);
      const vtNoPrice = C.of('vinted').filter(v => v.statut !== 'vendu' && typeof v.prix !== 'number');
      const parts = [];
      if (noImg.length) parts.push(`${noImg.length} sans image`);
      if (noLink.length) parts.push(`${noLink.length} sans lien Cardmarket`);
      if (noCost.length) parts.push(`${noCost.length} vente${noCost.length > 1 ? 's' : ''} sans prix d’achat`);
      if (vtNoPrice.length) parts.push(`${vtNoPrice.length} annonce${vtNoPrice.length > 1 ? 's' : ''} Vinted sans prix`);
      if (parts.length) add({ type: 'infos_incompletes', title: 'Quelques infos à compléter', body: parts.join(' · ') + '. Elles rendent les stats et les alertes plus justes.',
        link: linkOf(base, 'vue=stock'), data: { noImg: noImg.length, noLink: noLink.length, noCost: noCost.length, vinted: vtNoPrice.length }, dedupe: `incomplet:${Math.floor(todayN / 7)}` });
    }
    if (on('stock_faible')) {
      const lim = th('stock_faible').seuil ?? 1;
      items.filter(x => qteOf(x.t) >= 3 && x.rem <= lim).forEach(x => add({ type: 'stock_faible', title: `Plus que ${x.rem} « ${x.t.libelle} »`, body: `Sur ${qteOf(x.t)} achetés le ${x.t.date || '—'}.`,
        link: fiche(x.t._id), image: imgOf(x.t), data: { e: x.t._id, rem: x.rem, qte: qteOf(x.t) }, dedupe: `faible:${x.t._id}:${x.rem}` }));
    }
    if (on('rentabilite_ok')) {
      const salesBy = new Map();
      C.of('tcg').forEach(t => { if (t.sens === 'vente' && t.achatId) salesBy.set(t.achatId, (salesBy.get(t.achatId) || 0) + (t.montant || 0)); });
      C.of('tcg').filter(t => t.sens === 'achat' && !t.obtenu && t.montant > 0 && qteOf(t) >= 2).forEach(t => {
        const inn = salesBy.get(t._id) || 0; if (inn < t.montant) return;
        const rem = Math.max(0, qteOf(t) - (sold.get(t._id) || 0));
        add({ type: 'rentabilite_ok', title: `« ${t.libelle} » est remboursé`, body: `${eur(inn)} de ventes pour ${eur(t.montant)} payés${rem ? ` · il t’en reste ${rem}, c’est du bénéfice` : ''}.`,
          link: fiche(t._id), image: imgOf(t), data: { e: t._id, ventes: cents(inn), cout: t.montant, rem }, dedupe: `rentab:${t._id}` });
      });
    }

    // 3) Finances : objectifs, rentabilité, récapitulatifs
    const k = C.NOWK, mt = C.monthTotals(k);
    const mk = today.slice(0, 7);
    if (on('objectif_ca') && th('objectif_ca').montant > 0 && mt.tcgIn >= th('objectif_ca').montant)
      add({ type: 'objectif_ca', title: 'Objectif de ventes du mois atteint', body: `${eur(mt.tcgIn)} de ventes ce mois-ci pour un objectif de ${eur(th('objectif_ca').montant)}.`, link: linkOf(base, 'vue=stock'), data: { ca: cents(mt.tcgIn) }, dedupe: `ca:${mk}`, cd: 24 * 40 });
    if (on('objectif_benef') && th('objectif_benef').montant > 0 && mt.net >= th('objectif_benef').montant)
      add({ type: 'objectif_benef', title: 'Objectif de bénéfice du mois atteint', body: `${eur(mt.net)} de bénéfice net ce mois-ci pour un objectif de ${eur(th('objectif_benef').montant)}.`, link: linkOf(base, 'vue=stock'), data: { net: cents(mt.net) }, dedupe: `benef:${mk}`, cd: 24 * 40 });
    if (on('objectif_epargne')) C.of('objectif').forEach(g => {
      if (!(g.montant > 0)) return; const have = C.goalValue(g);
      if (have >= g.montant) add({ type: 'objectif_epargne', title: `Objectif « ${g.nom || 'objectif'} » atteint`, body: `${eur(have)} pour ${eur(g.montant)} visés.`, link: linkOf(base, 'vue=stock'), data: { goal: g._id }, dedupe: `objectif:${g._id}:${g.montant}` });
    });
    if (on('rentabilite_var')) {
      const vs = C.of('tcg').filter(t => t.sens === 'vente' && typeof t.cout === 'number' && t.montant > 0 && t.date);
      const win = (a, b) => { const l = vs.filter(t => { const n = todayN - dnum(t.date); return n >= a && n < b; }); const ca = l.reduce((s, t) => s + t.montant, 0); return l.length >= 3 && ca > 0 ? { rate: l.reduce((s, t) => s + t.montant - t.cout, 0) / ca * 100, n: l.length } : null; };
      const a = win(0, 30), b = win(30, 60);
      if (a && b && Math.abs(a.rate - b.rate) >= (th('rentabilite_var').points || 10)) {
        const dir = a.rate > b.rate ? 'up' : 'down';
        add({ type: 'rentabilite_var', title: `Ta marge ${dir === 'up' ? 'progresse' : 'recule'}`, body: `${Math.round(a.rate)} % de marge sur les 30 derniers jours, contre ${Math.round(b.rate)} % les 30 jours d’avant (${a.n} et ${b.n} ventes).`,
          link: linkOf(base, 'vue=stock'), data: { now: Math.round(a.rate), before: Math.round(b.rate), dir }, dedupe: `rentavar:${dir}:${Math.floor(todayN / 14)}` });
      }
    }
    if (on('recap')) {
      const f = th('recap').freq || 'semaine', d = new Date(todayN * 864e5);
      const due = f === 'jour' || (f === 'semaine' && d.getUTCDay() === 1) || (f === 'mois' && d.getUTCDate() === 1);
      if (due) {
        const span = f === 'jour' ? 1 : f === 'semaine' ? 7 : (new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).getUTCDate());
        const ventes = C.of('tcg').filter(t => t.sens === 'vente' && t.date && todayN - dnum(t.date) >= 1 && todayN - dnum(t.date) <= span);
        const ca = cents(ventes.reduce((s, t) => s + (t.montant || 0), 0)), marge = cents(ventes.filter(t => typeof t.cout === 'number').reduce((s, t) => s + t.montant - t.cout, 0));
        const st = C.stockTotals();
        const top = moves.slice().sort((a, b) => Math.abs(b.v.pct) - Math.abs(a.v.pct)).slice(0, 3).map(m => `${m.x.t.libelle} ${pctTxt(m.v.pct)}`);
        const lbl = f === 'jour' ? 'd’hier' : f === 'semaine' ? 'de la semaine' : 'du mois';
        add({ type: 'recap', title: `Récap ${lbl}`, body: `${ventes.length} vente${ventes.length > 1 ? 's' : ''} pour ${eur(ca)}${marge ? ` (marge ${eur(marge)})` : ''} · stock ${eur(st.val)} · trésorerie ${eur(C.cashTotal())}.${top.length ? ` Ça bouge : ${top.join(', ')}.` : ''}`,
          link: linkOf(base, 'vue=stock'), data: { n: ventes.length, ca, marge, stock: st.val, cash: C.cashTotal(), freq: f }, dedupe: `recap:${f}:${today}`, cd: 20 });
      }
    }

    // 3 bis) Abonnements : échéances proches, hausses de prix vues dans les relevés
    const frD = iso => { const d = new Date(dnum(iso) * 864e5); return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', timeZone: 'UTC' }); };
    const abos = C.of('achat').filter(a => a.cat === 'abonnement' && a.actif !== false && a.montant > 0);
    if (on('abonnement_echeance')) {
      const jours = Math.max(0, Math.round(th('abonnement_echeance').jours ?? 2));
      abos.forEach(a => {
        const due = nextDue(a, today); if (!due) return; const dd = dnum(due) - todayN;
        if (dd < 0 || dd > jours) return;
        const cpt = a.compteId && C.of('compte').find(c => c._id === a.compteId);
        add({ type: 'abonnement_echeance', title: `Prélèvement ${a.libelle || 'd’abonnement'} ${dd === 0 ? 'aujourd’hui' : dd === 1 ? 'demain' : 'dans ' + dd + ' jours'}`,
          body: `${eur(aboPrice(a, mkey(due)))} le ${frD(due)}${cpt ? ' sur ' + cpt.nom : ''}.`, link: linkOf(base, 'vue=stock&onglet=abonnements'), data: { abo: a._id, due }, dedupe: `echeance:${a._id}:${due}` });
      });
    }
    if (on('abonnement_hausse')) {
      recurrents(o.raw, today).forEach(r => {
        const a = aboMatch(abos, r); if (!a) return;
        const cur = aboPrice(a, mkey(r.lastDate)); if (!(r.last - cur >= Math.max(0.5, cur * 0.02))) return;
        add({ type: 'abonnement_hausse', title: `${a.libelle} passe à ${eur(r.last)}`, body: `Prélèvement du ${frD(r.lastDate)} : ${eur(r.last)} au lieu de ${eur(cur)}. Mets à jour le prix dans Abonnements pour garder des totaux justes.`,
          link: linkOf(base, 'vue=stock&onglet=abonnements'), data: { abo: a._id, prix: r.last, avant: cur, date: r.lastDate }, dedupe: `hausse:${a._id}:${r.lastDate}` });
      });
    }

    // 4) Ventes : rappels d'expédition (commandes de la boutique)
    if (on('a_expedier') && o.ctx && Array.isArray(o.ctx.orders)) {
      const lim = Math.max(1, th('a_expedier').jours || 2);
      o.ctx.orders.filter(c => c.statut === 'payee' && c.date && todayN - dnum(String(c.date).slice(0, 10)) >= lim).forEach(c => add({ type: 'a_expedier',
        title: `Commande ${c.num || ''} à expédier`.replace('  ', ' '), body: `Payée le ${String(c.date).slice(0, 10)} par ${c.client || 'un client'} · ${c.resume || ''}`.trim(),
        link: linkOf(base, 'vue=stock&commande=' + encodeURIComponent(c.id)), data: { commande: c.id, actions: [{ l: 'Voir la commande', u: linkOf(base, 'vue=stock&commande=' + encodeURIComponent(c.id)) }] }, dedupe: `expedier:${c.id}`, cd: 24 }));
    }
    // 5) Boutique : prix en boutique loin du marché
    if (on('prix_incoherent')) {
      const lim = th('prix_incoherent').ecart || 25;
      const off = items.filter(x => x.t.shop && x.t.shop.on && x.t.shop.prix > 0).map(x => { const s = seriesOf(x.t, o.hist); const l = s.pts[s.pts.length - 1]; return l && todayN - dnum(l.d) <= 10 ? { x, m: l.v, g: (x.t.shop.prix - l.v) / l.v * 100 } : null; })
        .filter(y => y && Math.abs(y.g) >= lim).sort((a, b) => Math.abs(b.g) - Math.abs(a.g));
      if (off.length) add({ type: 'prix_incoherent', title: `${off.length} prix en boutique à revoir`, body: off.slice(0, 3).map(y => `${y.x.t.libelle} : ${eur(y.x.t.shop.prix)} pour un marché à ${eur(y.m)} (${pctTxt(y.g)})`).join(' · '),
        link: off.length === 1 ? fiche(off[0].x.t._id) : linkOf(base, 'vue=stock'), data: { ids: off.map(y => y.x.t._id) }, dedupe: `incoherent:${off.map(y => y.x.t._id).join(',').slice(0, 120)}`, cd: 24 * 7 });
    }
    // 6) Système : données de marché
    if (on('donnees_marche') && o.ctx && o.ctx.market && o.ctx.market.updated) {
      const age = todayN - dnum(o.ctx.market.updated);
      if (age >= 2) add({ type: 'donnees_marche', title: 'Prix Cardmarket pas à jour', body: `Dernière mise à jour le ${o.ctx.market.updated} (il y a ${age} jours). La tâche GitHub « Prix Cardmarket » a peut-être échoué.`,
        link: 'https://github.com/philoudng/mon-stock/actions', data: { updated: o.ctx.market.updated }, dedupe: `marche-data:${o.ctx.market.updated}` });
    }
    return out;
  }

  return { CATS, TYPES, CHANNELS, defaults, prefsOf, calc, evaluate, seriesOf, variation, refOf, imgOf, eur, pctTxt, dnum, dstr, cents, qteOf, puOf, gameName, aboPrice, nextDue, addMonths, merchant, opsOf, recurrents, aboMatch, releveFlow, fold };
})();

// ---- Canaux : Discord (bot) et e-mail (Resend)
const eur = n => NotifEngine.eur(n);
async function discordChannel() {
  const c = await config();
  if (c.notif_salon) return c.notif_salon;
  const g = String(c.guilds || '').split(',').filter(Boolean)[0];
  return (g && c['salon:' + g]) || '';
}
function botToken() { return String(Deno.env.get('DISCORD_BOT_TOKEN') || '').trim().replace(/^Bot\s+/i, '').replace(/^["'`]+|["'`]+$/g, '').trim(); }
async function discordSend(embeds, content) {
  const salon = await discordChannel(), token = botToken();
  if (!salon) throw new Error('aucun salon Discord (fais /reglage avec un salon)');
  if (!token) throw new Error('secret DISCORD_BOT_TOKEN manquant');
  const r = await fetch(`https://discord.com/api/v10/channels/${salon}/messages`, { method: 'POST', headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: content || undefined, embeds: embeds.slice(0, 10), allowed_mentions: { parse: [] } }) });
  if (!r.ok) throw new Error(`Discord ${r.status} ${(await r.text().catch(() => '')).slice(0, 120)}`);
}
function colorOf(n) {
  const d = n.data || {};
  if (d.dir === 'up' || n.type === 'commande' || n.type === 'objectif_ca' || n.type === 'objectif_benef' || n.type === 'objectif_epargne' || n.type === 'rentabilite_ok' || n.type === 'prix_objectif') return GOOD;
  if (d.dir === 'down' || n.cat === 'systeme' && n.prio >= 2 || n.type === 'paiement_echec' || n.type === 'remboursement') return n.cat === 'systeme' ? WARN : BAD;
  return COLOR;
}
function embedOf(n) {
  const d = n.data || {};
  const e = { title: clip(n.title, 256), url: abs(n.link), description: clip(n.body || '', 1500), color: colorOf(n), footer: FOOT, timestamp: n.created_at || new Date().toISOString() };
  if (n.type === 'prix_variation' && d.old != null) {
    e.description = `${d.days} jours · ${d.src === 'auto' ? 'tendance Cardmarket' : 'tes cotes'}${d.qty > 1 ? ` · ${d.qty} en stock (${d.diff > 0 ? '+' : '−'}${eur(Math.abs(d.diff * d.qty))} au total)` : ''}\n[Voir la fiche](${abs(n.link)})`;
    e.fields = [{ name: 'Avant', value: eur(d.old), inline: true }, { name: 'Maintenant', value: eur(d.cur), inline: true }, { name: 'Variation', value: `${NotifEngine.pctTxt(d.pct)} · ${d.diff > 0 ? '+' : '−'}${eur(Math.abs(d.diff))}`, inline: true }];
  }
  if (/^https:\/\//.test(n.image || '')) e.thumbnail = { url: n.image };
  return e;
}
async function emailSend(to, subject, html, text) {
  const key = String(Deno.env.get('RESEND_API_KEY') || '').trim();
  if (!key) throw new Error('secret RESEND_API_KEY manquant');
  if (!to) throw new Error('aucune adresse e-mail');
  const c = await config();
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: c.email_from || 'Vault Philou <onboarding@resend.dev>', to: [to], subject: clip(subject, 140), html, text }) });
  if (!r.ok) throw new Error(`Resend ${r.status} ${(await r.text().catch(() => '')).slice(0, 160)}`);
}
function emailHtml(title, items) {
  const row = n => `<tr><td style="padding:14px 0;border-top:1px solid #e6e7e9">
    ${n.image && /^https:/.test(n.image) ? `<img src="${esc(n.image)}" alt="" width="56" style="float:right;margin-left:12px;border-radius:6px">` : ''}
    <div style="font:600 15px/1.4 -apple-system,Segoe UI,Inter,Arial,sans-serif;color:#1b1d20">${esc(n.title)}</div>
    <div style="font:14px/1.5 -apple-system,Segoe UI,Inter,Arial,sans-serif;color:#5d6168;margin-top:4px">${esc(n.body || '')}</div>
    <a href="${esc(abs(n.link))}" style="display:inline-block;margin-top:8px;font:600 13px -apple-system,Segoe UI,Inter,Arial,sans-serif;color:#3c69aa;text-decoration:none">Ouvrir →</a></td></tr>`;
  return `<!doctype html><html><body style="margin:0;background:#f6f7f8;padding:24px 12px">
  <table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e6e7e9;border-radius:12px;padding:20px 22px">
  <tr><td style="font:600 12px -apple-system,Segoe UI,Inter,Arial,sans-serif;color:#8a8e95;letter-spacing:.02em">VAULT PHILOU</td></tr>
  <tr><td style="font:600 19px/1.3 -apple-system,Segoe UI,Inter,Arial,sans-serif;color:#1b1d20;padding:6px 0 4px">${esc(title)}</td></tr>
  ${items.map(row).join('')}
  <tr><td style="padding-top:16px;border-top:1px solid #e6e7e9;font:12px -apple-system,Segoe UI,Inter,Arial,sans-serif;color:#8a8e95">
  <a href="${SITE}?vue=stock&panel=notif-reglages" style="color:#8a8e95">Réglages des notifications</a></td></tr></table></body></html>`;
}
async function pushPayload(n, uid, extra) {
  return { title: clip(n.title, 90), body: clip(n.body || '', 220), url: abs(n.link), id: n.id, k: n.id ? await readKey(n.id) : undefined,
    tag: n.data && n.data.e ? `${n.type}:${n.data.e}` : n.type, image: /^https:/.test(n.image || '') ? n.image : undefined, badge: await unreadCount(uid), ts: Date.parse(n.created_at || '') || Date.now(), ...(extra || {}) };
}

// ---- Envoi d'un lot (une ou plusieurs notifications) sur un canal
const TYPE_L = id => (NotifEngine.TYPES[id] || {}).l || 'Notification';
async function deliver(uid, prefs, channel, list, label) {
  const one = list.length === 1 ? list[0] : null;
  const title = one ? one.title : (label || `${list.length} notifications`);
  if (channel === 'discord') {
    if (one) return discordSend([embedOf(one)]);
    const embeds = list.slice(0, 9).map(embedOf);
    if (list.length > 9) embeds.push({ description: `… et ${list.length - 9} autres dans l’appli.`, color: COLOR, url: SITE + '?vue=stock&panel=notifs' });
    return discordSend(embeds, `**${title}**`);
  }
  if (channel === 'email') {
    const to = prefs.email || await userEmail(uid);
    return emailSend(to, title, emailHtml(title, list.slice(0, 30)), list.map(n => `${n.title}\n${n.body || ''}\n${abs(n.link)}`).join('\n\n'));
  }
  if (channel === 'push') {
    const urgent = list.some(n => n.prio >= 3);
    const p = one ? await pushPayload(one, uid) : await pushPayload({ type: 'groupe', title, body: list.slice(0, 4).map(n => n.title).join(' · ') + (list.length > 4 ? ` · +${list.length - 4}` : ''), link: SITE + '?vue=stock&panel=notifs', created_at: new Date().toISOString(), data: {} }, uid, { tag: 'groupe-' + list[0].type });
    const cat = one ? one.cat : list[0].cat;
    const r = await pushToUser(uid, p, cat, urgent);
    if (!r.devices) return 'skipped';
    if (!r.sent) throw new Error('push : ' + (r.errors[0] || 'aucun appareil n’a accepté'));
    return;
  }
}

// ---- Rangement : chaque nouvelle notification reçoit ses envois selon les réglages
async function route() {
  const list = (await db('notifications?select=id,user_id,cat,type,prio,created_at&routed=eq.false&order=created_at.asc&limit=300')) || [];
  if (!list.length) return 0;
  const cache = {}; const rows = [];
  for (const n of list) {
    const S = cache[n.user_id] || (cache[n.user_id] = await settingsOf(n.user_id));
    const P = S.prefs, t = P.types[n.type];
    if (t && t.on && n.type !== 'test') {
      for (const ch of t.ch) if (ch !== 'app' && P.channels[ch]) rows.push({ notif_id: n.id, user_id: n.user_id, channel: ch, mode: t.mode || 'instant' });
    }
  }
  if (rows.length) await db('notif_deliveries?on_conflict=notif_id,channel', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows) });
  await db(`notifications?id=in.(${list.map(n => n.id).join(',')})`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ routed: true }) });
  return list.length;
}

const BACKOFF = [2, 10, 60, 360, 1440];
async function markDeliveries(ids, patch) {
  if (!ids.length) return;
  await db(`notif_deliveries?id=in.(${ids.join(',')})`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch) });
}
async function failDeliveries(ds, err, uid) {
  for (const d of ds) {
    const a = (d.attempts || 0) + 1;
    const dead = a >= BACKOFF.length;
    await db(`notif_deliveries?id=eq.${d.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ attempts: a, status: dead ? 'dead' : 'failed', error: clip(err, 300), next_at: new Date(Date.now() + BACKOFF[Math.min(a, BACKOFF.length - 1)] * 60000).toISOString() }) });
  }
  if (ds.some(d => (d.attempts || 0) + 1 >= 2)) {
    const ch = ds[0].channel, lbl = { discord: 'Discord', email: 'L’e-mail', push: 'Le push' }[ch] || ch;
    await rpc('notif_create', { p_user: uid, p_cat: 'systeme', p_type: 'integration', p_prio: 2, p_title: `${lbl} n’arrive plus à envoyer`, p_body: clip(err, 240) + ' · Nouvel essai automatique plus tard.',
      p_link: SITE + '?vue=stock&panel=notif-reglages', p_image: null, p_data: { channel: ch }, p_dedupe: `integration:${ch}:${paris().date}`, p_cd_hours: 24 }).catch(() => {});
  }
}

// ---- Envoi : immédiat (hors heures calmes / pause), groupé si plusieurs du même type, récaps à l'heure choisie
async function dispatch() {
  const now = new Date(), P0 = paris(now);
  const ds = (await db(`notif_deliveries?select=id,user_id,channel,mode,attempts,status,notif:notifications(id,cat,type,prio,title,body,link,image,data,created_at,read_at)&status=in.(pending,failed)&next_at=lte.${encodeURIComponent(now.toISOString())}&order=id.asc&limit=400`)) || [];
  const byUser = {}; ds.forEach(d => { if (d.notif) (byUser[d.user_id] = byUser[d.user_id] || []).push(d); else markDeliveries([d.id], { status: 'skipped' }); });
  let sent = 0;
  for (const [uid, list] of Object.entries(byUser)) {
    const S = await settingsOf(uid), P = S.prefs, st = S.state || {};
    // Pause (Ne pas déranger) et heures calmes
    const dndUntil = P.dnd && P.dnd.until ? (P.dnd.until === 'always' ? Infinity : Date.parse(P.dnd.until)) : 0;
    const dnd = dndUntil && dndUntil > now.getTime();
    const qf = hm(P.quiet.from), qt = hm(P.quiet.to);
    const inQuiet = P.quiet.on && qf != null && qt != null && qf !== qt && (qf < qt ? (P0.min >= qf && P0.min < qt) : (P0.min >= qf || P0.min < qt));
    const quietEnd = inQuiet ? new Date(now.getTime() + (((qt - P0.min) + 1440) % 1440) * 60000) : null;
    // Récap groupé : à l'heure choisie, une fois par jour (et le jour choisi pour l'hebdo)
    const at = hm(P.digest.at) ?? 19 * 60;
    const digestNow = P0.min >= at && st.digest !== P0.date && !dnd;
    const weekly = P0.wd === (+P.digest.day || 1);
    const instant = [], digest = [];
    for (const d of list) {
      const mode = d.mode || 'instant';
      if (mode === 'instant') instant.push(d);
      else if (digestNow && (mode === 'jour' || (mode === 'semaine' && weekly))) digest.push(d);
    }
    const deferIds = []; const ready = [];
    for (const d of instant) {
      const urgent = d.notif.prio >= 3 && P.quiet.urgent;
      if (dnd) deferIds.push(d.id);
      else if (inQuiet && !urgent) deferIds.push(d.id);
      else if (d.notif.read_at && d.channel !== 'email') markDeliveries([d.id], { status: 'skipped', error: 'déjà lue dans l’appli' });
      else ready.push(d);
    }
    if (deferIds.length) await markDeliveries(deferIds, { next_at: (dnd ? new Date(Math.min(dndUntil, now.getTime() + 864e5)) : quietEnd).toISOString() });
    // Regroupement : par canal, par type (3 ou plus) ; au-delà de 6 envois d'un coup, un seul message
    const byCh = {}; ready.forEach(d => { (byCh[d.channel] = byCh[d.channel] || []).push(d); });
    for (const [ch, arr] of Object.entries(byCh)) {
      const batches = [];
      if (arr.length > 6) batches.push({ ds: arr, label: `${arr.length} notifications` });
      else {
        const byType = {}; arr.forEach(d => { (byType[d.notif.type] = byType[d.notif.type] || []).push(d); });
        for (const [ty, g] of Object.entries(byType)) {
          if (g.length >= 3) batches.push({ ds: g, label: `${g.length} × ${TYPE_L(ty).toLowerCase()}` });
          else g.forEach(d => batches.push({ ds: [d] }));
        }
      }
      for (const b of batches) {
        try { const r = await deliver(uid, P, ch, b.ds.map(d => ({ ...d.notif })), b.label);
          await markDeliveries(b.ds.map(d => d.id), r === 'skipped' ? { status: 'skipped', error: 'aucun appareil abonné' } : { status: 'sent', sent_at: new Date().toISOString(), error: null });
          if (r !== 'skipped') sent += b.ds.length; }
        catch (e) { await failDeliveries(b.ds, String(e && e.message || e), uid); }
      }
    }
    if (digestNow) {
      const byCh2 = {}; digest.forEach(d => { (byCh2[d.channel] = byCh2[d.channel] || []).push(d); });
      for (const [ch, arr] of Object.entries(byCh2)) {
        try { await deliver(uid, P, ch, arr.map(d => ({ ...d.notif })), `Récap du ${P0.date.split('-').reverse().join('/')} · ${arr.length} notification${arr.length > 1 ? 's' : ''}`);
          await markDeliveries(arr.map(d => d.id), { status: 'sent', sent_at: new Date().toISOString(), error: null }); sent += arr.length; }
        catch (e) { await failDeliveries(arr, String(e && e.message || e), uid); }
      }
      await saveState(uid, { ...st, digest: P0.date });
    }
  }
  return sent;
}

// ---- Données du stock et prix du marché (fichier du site mis à jour chaque matin par GitHub)
async function loadData(uid) {
  const rows = await db(`stock_entries?select=id,data&user_id=eq.${uid}&deleted=eq.false&limit=10000`);
  return (rows || []).filter(r => r.data && typeof r.data === 'object' && r.id !== '_reglages').map(r => ({ ...r.data, _id: r.id }));
}
async function marketData() {
  for (const u of ['https://raw.githubusercontent.com/philoudng/mon-stock/main/data/cardmarket.json', SITE + 'data/cardmarket.json']) {
    try { const r = await fetch(u, { headers: { 'Cache-Control': 'no-cache' } }); if (r.ok) { const j = await r.json(); if (j && (j.pk || j.op)) return j; } } catch (_) { /* suivant */ }
  }
  return null;
}
function marketValue(m, ref) {
  const p = /^cm:([^:]+):(\d+)$/.exec(ref || ''); if (!p || !m) return null;
  if (/pokemon/i.test(p[1])) { const v = m.pk && m.pk[p[2]]; return v ? { v: v[0] || v[1] || null, low: v[2] || null } : null; }
  if (/onepiece/i.test(p[1])) {
    if (!m._op) { m._op = new Map(); Object.values(m.op || {}).forEach(rows => rows.forEach(r => m._op.set(String(r[0]), r))); }
    const r = m._op.get(p[2]); return r ? { v: r[2] || r[3] || null, low: r[6] || null } : null;
  }
  return null;
}
async function cronFailures(sinceIso) {
  try { return (await rpc('notif_cron_failures', { p_since: sinceIso })) || []; } catch (_) { return []; }
}
async function create(uid, n) {
  return rpc('notif_create', { p_user: uid, p_cat: n.cat, p_type: n.type, p_prio: n.prio || 2, p_title: clip(n.title, 200), p_body: clip(n.body || '', 1000), p_link: n.link || null, p_image: n.image || null,
    p_data: n.data || {}, p_dedupe: n.dedupe || null, p_cd_hours: n.cd != null ? n.cd : 24 });
}

async function daily(force) {
  const c = await config(true), uid = c.owner_user_id;
  if (!/^[0-9a-f-]{36}$/i.test(uid || '')) return { ok: false, msg: 'owner_user_id manquant' };
  const P0 = paris(), S = await settingsOf(uid);
  if (!force && S.state.daily === P0.date) return { ok: true, msg: 'déjà fait aujourd’hui' };
  const raw = await loadData(uid);
  const mkt = await marketData();
  const created = [];
  // 1) Relevé du jour pour chaque article en stock relié à Cardmarket
  const C = NotifEngine.calc(raw, P0.date);
  const items = C.stockItems();
  const refs = [...new Set(items.map(x => NotifEngine.refOf(x.t)).filter(Boolean))];
  if (mkt) {
    const pts = refs.map(ref => { const mv = marketValue(mkt, ref); return mv && mv.v ? { user_id: uid, ref, day: mkt.updated || P0.date, v: mv.v, low: mv.low } : null; }).filter(Boolean);
    for (let i = 0; i < pts.length; i += 500) await db('price_points?on_conflict=user_id,ref,day', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(pts.slice(i, i + 500)) });
    // Valeur totale suivie (pour le graphique de la valeur du stock)
    let tot = 0; items.forEach(x => { const r = NotifEngine.refOf(x.t); const mv = r && marketValue(mkt, r); tot += (mv && mv.v ? mv.v : (x.val / x.rem)) * x.rem; });
    await db('price_points?on_conflict=user_id,ref,day', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ user_id: uid, ref: 'total', day: P0.date, v: NotifEngine.cents(tot) }]) });
  }
  // 2) Historique (70 jours) → alertes
  const since = NotifEngine.dstr(NotifEngine.dnum(P0.date) - 70);
  const hist = {};
  for (let i = 0; i < refs.length; i += 150) {
    const part = refs.slice(i, i + 150);
    const rows = (await db(`price_points?select=ref,day,v&user_id=eq.${uid}&day=gte.${since}&ref=in.(${part.map(r => `"${r}"`).join(',')})&order=day.asc&limit=20000`)) || [];
    rows.forEach(r => { (hist[r.ref] = hist[r.ref] || []).push({ d: r.day, v: +r.v }); });
  }
  const orders = raw.filter(e => e.kind === 'commande').map(e => ({ id: e._id, ...e }));
  const props = NotifEngine.evaluate({ raw, prefs: S.prefs, today: P0.date, hist, base: SITE, ctx: { market: mkt ? { updated: mkt.updated } : null, orders } });
  if (!mkt && S.prefs.types.api_erreur.on) props.push({ cat: 'systeme', type: 'api_erreur', prio: 2, title: 'Prix Cardmarket introuvables', body: 'Le fichier des prix du jour n’a pas pu être lu. Les alertes de prix reprendront dès qu’il sera de retour.', link: 'https://github.com/philoudng/mon-stock/actions', dedupe: 'api:cardmarket:' + P0.date, cd: 24 });
  // 3) Tâches programmées en échec depuis hier
  if (S.prefs.types.automatisation.on) {
    const fails = await cronFailures(new Date(Date.now() - 26 * 3600e3).toISOString());
    fails.slice(0, 3).forEach(f => props.push({ cat: 'systeme', type: 'automatisation', prio: 3, title: `Tâche programmée en échec : ${f.jobname}`, body: clip(f.message || 'Erreur sans détail', 240), link: SITE + '?vue=stock&panel=notif-reglages', data: { job: f.jobname }, dedupe: `cron:${f.jobname}:${P0.date}`, cd: 24 }));
  }
  // Premier passage : les étapes déjà franchies depuis longtemps (objectifs, achats remboursés, stock faible)
  // sont rangées comme lues, sans sonner, pour ne pas recevoir d'un coup des nouvelles anciennes.
  const first = !S.state.daily, QUIET_FIRST = ['objectif_epargne', 'rentabilite_ok', 'stock_faible'];
  for (const n of props) {
    try {
      const id = await create(uid, n); if (!id) continue; created.push(n.type);
      if (first && QUIET_FIRST.includes(n.type)) await db(`notifications?id=eq.${id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ routed: true, read_at: new Date().toISOString() }) });
    } catch (e) { console.error('create', n.type, e); }
  }
  await saveState(uid, { ...S.state, daily: P0.date });
  return { ok: true, refs: refs.length, market: mkt ? mkt.updated : null, proposed: props.length, created };
}

// Alertes de nouvelle connexion (v84) : chaque nouvelle session du compte est signalée une fois
function uaLabel(ua) {
  ua = String(ua || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /CrOS/.test(ua) ? 'Chromebook' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Deno|node|curl|python|okhttp/i.test(ua) ? 'outil automatique' : '';
  return br && os ? br + ' sur ' + os : (os ? 'Appli sur ' + os : br) || 'Appareil inconnu';
}
async function loginAlerts() {
  let rows = [];
  try { rows = (await rpc('secu_nouvelles_sessions', {})) || []; } catch (e) { console.error('secu_nouvelles_sessions', e); return 0; }
  let n = 0;
  for (const s of rows) {
    if (s.premiere) continue;   // premier passage : les sessions déjà ouvertes ne sont pas signalées
    try {
      const S = await settingsOf(s.user_id); const t = S.prefs.types.connexion;
      if (t && !t.on) continue;
      const when = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date(s.cree));
      await create(s.user_id, { cat: 'systeme', type: 'connexion', prio: 3, title: 'Nouvelle connexion à ton compte',
        body: `${uaLabel(s.appareil)}${s.ip ? ' · adresse IP ' + s.ip : ''} · le ${when}. Si ce n’est pas toi : Réglages → Sécurité → Appareils connectés pour le déconnecter, puis change ton mot de passe.`,
        link: SITE + '?onglet=reglages&ancre=secu', data: { session: s.id }, dedupe: 'connexion:' + s.id, cd: 1 });
      n++;
    } catch (e) { console.error('connexion', e); }
  }
  return n;
}
async function tick() {
  const logins = await loginAlerts();
  const routed = await route();
  const sent = await dispatch();
  return { ok: true, logins, routed, sent };
}
// Sécurité des tâches programmées : clé partagée gardée dans bot_config (lue par pg_cron)
async function cronOk(req) {
  const c = await config(); const k = req.headers.get('x-cron') || '';
  return !!c.cron_secret && k === c.cron_secret;
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url), task = url.searchParams.get('task') || '';
  try {
    if (task === 'vapid') { const v = await vapid(); return json({ key: v.pub }); }
    if (task === 'read') {
      const id = url.searchParams.get('id') || '', k = url.searchParams.get('k') || '';
      if (!/^[0-9a-f-]{36}$/i.test(id) || k !== await readKey(id)) return json({ ok: false }, 403);
      await db(`notifications?id=eq.${id}&read_at=is.null`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ read_at: new Date().toISOString() }) });
      return json({ ok: true });
    }
    if (task === 'tick' || task === 'daily') {
      if (!(await cronOk(req))) return json({ ok: false, msg: 'clé cron' }, 403);
      if (task === 'daily') { const r = await daily(url.searchParams.get('force') === '1'); const t = await tick(); return json({ ...r, tick: t }); }
      return json(await tick());
    }
    if (task === 'event') {
      // Appel interne (fonctions stripe, boutique…) : clé cron obligatoire
      if (!(await cronOk(req))) return json({ ok: false }, 403);
      const b = await req.json().catch(() => ({}));
      const c = await config(); const uid = b.user || c.owner_user_id;
      const S = await settingsOf(uid); const t = S.prefs.types[b.type];
      let id = null; if (!t || t.on) id = await create(uid, { ...b, cat: (NotifEngine.TYPES[b.type] || {}).cat || b.cat || 'systeme', prio: b.prio || (t && t.prio) || 2 });
      const r = await tick(); return json({ ok: true, id, tick: r });
    }
    if (task === 'resub') {
      // Le navigateur a renouvelé l'abonnement push (pushsubscriptionchange) : on remplace l'ancien
      const b = await req.json().catch(() => ({}));
      const old = String(b.old || ''), sub = b.sub || {};
      if (!/^https:\/\//.test(old) || !/^https:\/\//.test(sub.endpoint || '') || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ ok: false }, 400);
      const rows = (await db(`push_subscriptions?select=id&endpoint=eq.${encodeURIComponent(old)}`)) || [];
      if (!rows.length) return json({ ok: false }, 404);
      await db(`push_subscriptions?id=eq.${rows[0].id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, fails: 0, last_err: null }) });
      return json({ ok: true });
    }
    // Appels de l'appli : compte connecté obligatoire
    const user = await userFrom(req);
    if (!user) return json({ ok: false, msg: 'Connecte-toi d’abord.' }, 401);
    if (task === 'status') {
      const c = await config(); const subs = (await db(`push_subscriptions?select=id&user_id=eq.${user.id}`)) || [];
      return json({ ok: true, discord: !!(await discordChannel()) && !!botToken(), email: !!String(Deno.env.get('RESEND_API_KEY') || '').trim(), push: true, devices: subs.length, vapid: (await vapid()).pub, owner: c.owner_user_id === user.id, account: user.email });
    }
    if (task === 'test') {
      const b = await req.json().catch(() => ({}));
      const ch = b.channel || 'push'; const S = await settingsOf(user.id);
      const n = { cat: 'systeme', type: 'test', prio: 2, title: 'Test des notifications ✓', body: ch === 'push' ? 'Si tu lis ceci sur ton téléphone, le push fonctionne.' : `Envoyé sur ${ch === 'discord' ? 'Discord' : 'e-mail'} depuis Vault Philou.`,
        link: SITE + '?vue=stock&panel=notifs', data: { channel: ch } };
      const id = await create(user.id, { ...n, dedupe: null, cd: 0 });
      await db(`notifications?id=eq.${id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ routed: true }) });
      const full = { ...n, id, created_at: new Date().toISOString() };
      if (ch === 'push') {
        const r = await pushToUser(user.id, await pushPayload(full, user.id), 'systeme', true, b.device || null);
        if (!r.devices) return json({ ok: false, msg: 'Aucun appareil abonné : active les notifications sur cet appareil.' });
        return json({ ok: r.sent > 0, sent: r.sent, msg: r.sent ? `Envoyé à ${r.sent} appareil${r.sent > 1 ? 's' : ''}.` : 'Le service push a refusé : ' + (r.errors[0] || '') });
      }
      try { await deliver(user.id, S.prefs, ch, [full]); return json({ ok: true, msg: ch === 'discord' ? 'Message envoyé dans ton salon Discord.' : 'E-mail envoyé.' }); }
      catch (e) { return json({ ok: false, msg: String(e && e.message || e) }); }
    }
    return json({ ok: false, msg: 'tâche inconnue' }, 400);
  } catch (e) {
    console.error(task, e);
    return json({ ok: false, msg: String(e && e.message || e).slice(0, 300) }, 500);
  }
});
