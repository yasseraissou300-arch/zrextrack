// Matcher AutoSwap : logique pure (sans I/O).
// Reçoit deux listes de colis ZRExpress et produit des propositions de swap triées
// par confiance puis par proximité géographique.
//
// Parser : approche par VOCABULAIRE (pas regex stricte). Les descriptions ZRExpress
// sont très inconsistentes (virgules, slashes, ordre inversé, mots parasites, free
// text). On scanne tous les tokens et on classifie chacun comme couleur ou taille
// via des listes connues. Ça permet d'extraire la variante même quand le format
// n'a aucune structure.

import type { ZRParcel, NormalizedParcel, MatchProposal, Confidence, SwapCheck } from './types';
import { norm } from '@/lib/zrexpress/status';
import { buildClientIndex, buildSwapSheet, checkTarget } from './checks';

// ── Lecture défensive des champs ZRExpress ──────────────────────────────────
// L'API n'est pas cohérente sur la forme de `state` / `situation` selon les
// endpoints (objet {name}, camelCase à plat, ou chaîne brute). La sync utilise
// déjà ces fallbacks ; le matcher ne lisait QUE `p.state.name` et ratait donc
// une grande partie des colis.
function readState(p: ZRParcel): string {
  const any = p as any;
  return (
    any.state?.name ||
    any.stateName ||
    any.status?.name ||
    any.statusName ||
    (typeof any.state === 'string' ? any.state : '') ||
    (typeof any.status === 'string' ? any.status : '') ||
    ''
  );
}

function readSituation(p: ZRParcel): string {
  const any = p as any;
  return (
    any.situation?.name ||
    any.situationName ||
    any.lastSituation?.name ||
    any.lastSituationName ||
    (typeof any.situation === 'string' ? any.situation : '') ||
    ''
  );
}

// ── Vocabulaire ─────────────────────────────────────────────────────────────
// Couleurs FR + EN. La valeur est le synonyme canonique (noir/noire → noir,
// bleu/blue/bleue → bleu). Permet de matcher "blue" côté source avec "bleu" côté
// target sans manipulation manuelle.
const COLOR_ALIASES: Record<string, string> = {
  noir: 'noir',
  noire: 'noir',
  black: 'noir',
  blanc: 'blanc',
  blanche: 'blanc',
  white: 'blanc',
  beige: 'beige',
  creme: 'beige',
  cream: 'beige',
  bleu: 'bleu',
  bleue: 'bleu',
  blue: 'bleu',
  azur: 'bleu',
  vert: 'vert',
  verte: 'vert',
  green: 'vert',
  gris: 'gris',
  grise: 'gris',
  grey: 'gris',
  gray: 'gris',
  marron: 'marron',
  brown: 'marron',
  chocolat: 'marron',
  rouge: 'rouge',
  red: 'rouge',
  jaune: 'jaune',
  yellow: 'jaune',
  rose: 'rose',
  pink: 'rose',
  violet: 'violet',
  mauve: 'violet',
  purple: 'violet',
  orange: 'orange',
  kaki: 'kaki',
  khaki: 'kaki',
  olive: 'kaki',
  turquoise: 'turquoise',
  // Grenat et bordeaux restent distincts : deux teintes proches mais pas
  // forcément le même article en stock, un swap ne doit pas les confondre.
  grenat: 'grenat',
  grena: 'grenat',
  garnet: 'grenat',
  // Fautes de frappe relevées dans les commandes (« gèrent », « grenta »…).
  gerent: 'grenat',
  gerant: 'grenat',
  grenta: 'grenat',
  grent: 'grenat',
  grenet: 'grenat',
  granat: 'grenat',
  gernat: 'grenat',
  bordeaux: 'bordeaux',
  burgundy: 'bordeaux',
  bordeau: 'bordeaux',
  bordo: 'bordeaux',
  // Fautes de frappe relevées dans les colis swappables / cibles (2026-11-30).
  // Liste EXPLICITE (pas de rapprochement approximatif : « voile » est une
  // anagramme d'« olive », « argent » de « grenat »).
  bagie: 'beige',
  baige: 'beige',
  bage: 'beige',
  beig: 'beige',
  beije: 'beige',
  beij: 'beige',
  beje: 'beige',
  bej: 'beige',
  biege: 'beige',
  bege: 'beige',
  maroon: 'marron',
  maron: 'marron',
  marone: 'marron',
  maronne: 'marron',
  marrone: 'marron',
  nior: 'noir',
  noirr: 'noir',
  blan: 'blanc',
  blance: 'blanc',
  roze: 'rose',
  rouje: 'rouge',
};

// Tailles standards alpha. Les tailles numériques (38, 40, 42…) sont détectées
// par regex `^\d{2,3}$`.
const ALPHA_SIZES = new Set([
  'xs',
  's',
  'm',
  'l',
  'xl',
  'xxl',
  'xxxl',
  'xxxxl',
  '2xl',
  '3xl',
  '4xl',
  '5xl',
]);
const NUMERIC_SIZE_RE = /^\d{2,3}$/;

// Mots parasites à ignorer (n'apportent ni couleur ni taille).
const JUNK_TOKENS = new Set([
  'taille',
  'size',
  'couleur',
  'color',
  'pour',
  'avec',
  'et',
  'and',
  'or',
  'ou',
  'de',
  'du',
  'des',
  'le',
  'la',
  'les',
]);

// ── Parsing ─────────────────────────────────────────────────────────────────

interface ParsedDescription {
  productName: string;
  productSkuCode: string | null;
  variantColors: string[]; // toutes les couleurs détectées (multi-variants ok)
  variantSizes: string[]; // toutes les tailles détectées
  productVariantId: string | null;
  quantity: number; // nombre total d'articles dans le colis (extrait de " - N" en fin)
}

// Extrait la quantité totale du colis depuis productsDescription.
// Format observé : "Produit( SKU )( variantes )XN : uuid - QTY"
// Le " - QTY" en toute fin est la quantité totale.
// Ex : "pantalon lain( plin )( M noir , Blanc , Beige , Blue ) :  - 4" → 4
// Ex : "Pontalon lain sport beige M  :  - 1" → 1
function extractQuantity(raw: string): number {
  const m = raw.match(/-\s*(\d+)\s*$/);
  return m ? Math.max(1, parseInt(m[1], 10)) : 1;
}

const UUID_REGEX = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;

// Extrait nom + SKU depuis "Nom Produit( SKU )" en tête de description.
// Tolérant : si pas de parenthèses, le nom est tout le préfixe avant " :" ou ":".
function extractNameAndSku(raw: string): { name: string; sku: string | null } {
  // [1] = nom produit, [2] = SKU. Positional groups pour compat ES2017.
  const m = raw.match(/^([^(:]+?)\(\s*([^)]+?)\s*\)/);
  if (m) {
    return { name: m[1].trim(), sku: cleanToken(m[2]) };
  }
  // Pas de parenthèses → free text. Prend tout avant " :" ou la chaîne entière.
  const beforeColon = raw.split(/\s+:|:/)[0]?.trim() || raw.trim();
  return { name: beforeColon, sku: null };
}

// Normalisation d'un token : minuscules, sans accents, sans accolades/parasites.
function cleanToken(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[{}[\]"]/g, '')
    .trim();
}

// Découpe une chaîne en tokens : sépare sur tout sauf lettres et chiffres.
// Un mot collé à une taille numérique est séparé (« grenat48 » → grenat, 48) ;
// les tailles alpha comme « 2xl » restent intactes.
function tokenize(s: string): string[] {
  return s
    .split(/[\s,/()\\-]+/)
    .map((t) => cleanToken(t))
    .flatMap((t) => {
      const m = t.match(/^([a-z]{3,})(\d{2,3})$|^(\d{2,3})([a-z]{3,})$/);
      return m ? m.slice(1).filter((x): x is string => !!x) : [t];
    })
    .filter((t) => t.length > 0 && !JUNK_TOKENS.has(t));
}

function classifyToken(tok: string): { type: 'color' | 'size'; canonical: string } | null {
  if (COLOR_ALIASES[tok]) return { type: 'color', canonical: COLOR_ALIASES[tok] };
  if (ALPHA_SIZES.has(tok)) return { type: 'size', canonical: tok.toUpperCase() };
  if (NUMERIC_SIZE_RE.test(tok)) return { type: 'size', canonical: tok };
  return null;
}

export function parseProductsDescription(raw: string): ParsedDescription {
  const desc = (raw || '').trim();
  if (!desc) {
    return {
      productName: '',
      productSkuCode: null,
      variantColors: [],
      variantSizes: [],
      productVariantId: null,
      quantity: 1,
    };
  }

  const { name, sku } = extractNameAndSku(desc);

  // Scanne TOUS les tokens de la description (pas seulement ceux dans les parens).
  // Permet de capter "Pontalon lain sport beige M" (free text) aussi bien que
  // "( Beige, XL )" structuré.
  const colors = new Set<string>();
  const sizes = new Set<string>();
  for (const tok of tokenize(desc)) {
    // Saute le SKU lui-même pour éviter de le confondre avec une couleur/taille
    if (sku && tok === sku) continue;
    const cls = classifyToken(tok);
    if (cls?.type === 'color') colors.add(cls.canonical);
    else if (cls?.type === 'size') sizes.add(cls.canonical);
  }

  return {
    productName: name,
    productSkuCode: sku,
    variantColors: [...colors].sort(),
    variantSizes: [...sizes].sort(),
    productVariantId: desc.match(UUID_REGEX)?.[0] || null,
    quantity: extractQuantity(desc),
  };
}

// Fingerprint nom produit : normalise pour matcher 2 produits sans SKU.
// "Pontalon lain sport" et "pantalon lain sport" → "pantalon lain sport".
function nameFingerprint(name: string): string {
  return tokenize(name)
    .filter((t) => !COLOR_ALIASES[t] && !ALPHA_SIZES.has(t) && !NUMERIC_SIZE_RE.test(t))
    .map((t) => t.replace(/^p[oa]ntalon$/, 'pantalon')) // correction faute fréquente "pontalon"
    .sort()
    .join(' ');
}

export function normalizeParcel(p: ZRParcel): NormalizedParcel {
  const parsed = parseProductsDescription(p.productsDescription || '');
  const phones = {
    number1: p.customer?.phone?.number1,
    number2: p.customer?.phone?.number2,
    number3: p.customer?.phone?.number3,
  };
  const customerPhone = phones.number1 || phones.number2 || phones.number3 || '';

  return {
    id: p.id || '',
    trackingNumber: p.trackingNumber || '',
    externalId: p.externalId || '',
    productVariantId: parsed.productVariantId,
    productSkuCode: parsed.productSkuCode,
    productName: parsed.productName,
    productNameFingerprint: nameFingerprint(parsed.productName),
    variantColors: parsed.variantColors,
    variantSizes: parsed.variantSizes,
    quantity: parsed.quantity,
    rawDescription: p.productsDescription || '',
    cityTerritoryId: p.deliveryAddress?.cityTerritoryId || '',
    wilayaCode: Number(p.deliveryAddress?.cityTerritoryCode ?? 0),
    cityName: p.deliveryAddress?.city || '',
    district: p.deliveryAddress?.district || '',
    customerName: p.customer?.name || '',
    customerId: p.customer?.customerId || null,
    customerPhone,
    customerPhones: phones,
    amount: Number(p.amount ?? 0),
    returnPrice: Number(p.returnPrice ?? 0),
    deliveryPrice: Number(p.deliveryPrice ?? 0),
    fullAddress: {
      street: p.deliveryAddress?.street ?? null,
      city: p.deliveryAddress?.city ?? null,
      cityTerritoryId: p.deliveryAddress?.cityTerritoryId || '',
      district: p.deliveryAddress?.district ?? null,
      districtTerritoryId: p.deliveryAddress?.districtTerritoryId || '',
      postalCode: p.deliveryAddress?.postalCode ?? null,
      country: p.deliveryAddress?.country ?? null,
      coordinates: p.deliveryAddress?.coordinates,
    },
    // /parcels/search renvoie le bureau en champ de premier niveau.
    hubId: p.deliveryAddress?.hubId || p.hubDeliveryId || null,
    hubName: p.deliveryAddress?.hubName || null,
    deliveryType: p.deliveryType ?? null,
    stateName: readState(p),
    situation: readSituation(p),
    swap: {
      isEligibleForSwap:
        typeof p.swap?.isEligibleForSwap === 'boolean' ? p.swap.isEligibleForSwap : null,
      swappedAt: p.swap?.swappedAt ?? null,
      sameCityPrice: Number(p.swap?.sameCityPrice ?? 0),
      differentCityPrice: Number(p.swap?.differentCityPrice ?? 0),
      count: Number(p.swap?.count ?? 0),
    },
  };
}

// ── Règles métier ZRExpress (source : note officielle) ──────────────────────

// Un colis ne peut être swappé que 2 fois maximum.
const MAX_SWAP_COUNT = 2;

// Wilayas du Sud algérien qui ne peuvent swapper que dans la même wilaya
// (interdiction cross-wilaya pour ces régions). Codes officiels ZRExpress.
const RESTRICTED_WILAYAS = new Set<number>([
  1, // Adrar
  8, // Bechar
  11, // Tamanrasset
  30, // Ouargla
  32, // El Bayadh
  45, // Naama
  49, // Timimoun
  52, // Beni Abbes
  53, // In Salah
  54, // In Guezzam
  58, // El Menia
]);

// Règle officielle ZRExpress (affichée sur leur page « Swaps ») :
//   « Le swap est possible uniquement si la commande est en situation
//     "Ne répond pas 3" ou "Commande annulée". »
//
// Le « 3 » compte : « Ne répond pas 1 » / « 2 » ne sont PAS swappables — d'où
// la regex qui exige explicitement le 3.
export function isSituationSwappable(situation: string): boolean {
  const s = norm(situation);
  if (!s) return false;
  if (/ne repond pas\s*0*3\b/.test(s)) return true;
  if (s.includes('annule')) return true; // « Commande annulée », « Annulé par le client »
  return false;
}

// États dans lesquels un colis n'est plus (ou pas encore) swappable, quelle que
// soit sa situation. Vocabulaire réel relevé le 2026-09-14 sur 6 354 colis :
// 3 834 « recupere_par_fournisseur » (déjà retournés chez le vendeur) portaient
// encore la situation « Commande annulée » / « Ne répond pas 3 » et gonflaient
// le compteur à 2 366 swappables alors que ZRExpress en listait 22. Les 22
// étaient tous en « sortie_en_livraison » ou « confirme_au_bureau » ; aucun
// colis « vers_wilaya » (en transit) n'était éligible.
// Sert UNIQUEMENT au repli quand l'API ne fournit pas `swap.isEligibleForSwap`.
const NON_SWAPPABLE_STATE_PATTERNS = [
  'recupere par fournisseur',
  'recouvert',
  'encaisse',
  'livre', // « livre » — ne matche pas « livraison »
  'rembours',
  'retour',
  'renvoy',
  'vers wilaya',
  'dispatch',
];

// Vérifie qu'un colis est éligible côté source (swap possible).
//
// `swap.count` = nombre de swaps déjà effectués. ZRExpress limite à 2 par colis,
// donc count=0 et count=1 restent éligibles.
//
// Le flag `swap.isEligibleForSwap` est calculé par ZRExpress et fait foi quand
// il est fourni : relevé du 2026-09-14, 22 colis à true sur les 64 pages de
// /parcels/search = exactement les 22 de la page « Swaps ». L'ancien constat
// « flag vrai sur 1 colis contre 13 listés » venait du plafond de 50 pages de
// fetchAllParcels (ordre de l'API non chronologique), pas du flag.
//
// Sans flag, repli sur la règle officielle par SITUATION, restreinte aux états
// où le colis est encore chez le livreur (voir NON_SWAPPABLE_STATE_PATTERNS).
export function isSwappable(p: NormalizedParcel): boolean {
  if (p.swap.count >= MAX_SWAP_COUNT) return false;
  if (p.swap.isEligibleForSwap !== null) return p.swap.isEligibleForSwap;
  if (!isSituationSwappable(p.situation)) return false;
  const s = norm(p.stateName);
  if (NON_SWAPPABLE_STATE_PATTERNS.some((pat) => s.includes(pat))) return false;
  return !isTarget(p); // pas encore expédié = cible, jamais source
}

// États « pas encore expédiée » / « prêt à expédier » = commandes qui peuvent
// recevoir un colis redirigé.
//
// Comparaison NORMALISÉE (sans accents, underscores → espaces, minuscules) :
// l'API renvoie tantôt `commande_recue`, tantôt « Commande reçue ». L'ancien
// Set en match exact ratait toutes les variantes → 12 détectées au lieu de 45.
const TARGET_STATE_PATTERNS = [
  'commande recue', // Commande reçue
  'pret a expedier', // Prêt à expédier
  'pas encore expediee', // onglet agrégé ZRExpress
  'appel confirmation', // libellé UI
  'en preparation',
  'nouvelle commande',
  'en attente de confirmation',
];

export function isTarget(p: NormalizedParcel): boolean {
  const s = norm(p.stateName);
  if (!s) return false;
  return TARGET_STATE_PATTERNS.some((pat) => s.includes(pat));
}

// « Prêt à expédier » : le vendeur peut choisir de ne pas les proposer comme
// cibles (colis déjà emballé). Ils ne deviennent pas des sources pour autant.
export function isReadyToShip(p: NormalizedParcel): boolean {
  return norm(p.stateName).includes('pret a expedier');
}

function targetFilter(options: MatchOptions): (p: NormalizedParcel) => boolean {
  return (p) => isTarget(p) && !(options.excludeReadyToShip && isReadyToShip(p));
}

// Vérifie la contrainte géographique du swap selon la règle ZRExpress :
// si le colis source est dans une wilaya du Sud (RESTRICTED_WILAYAS),
// la cible doit être dans la MÊME wilaya. Sinon swap interdit.
function isGeoSwapAllowed(source: NormalizedParcel, target: NormalizedParcel): boolean {
  if (RESTRICTED_WILAYAS.has(source.wilayaCode)) {
    return source.wilayaCode === target.wilayaCode;
  }
  return true;
}

// ── Tailles équivalentes par produit ────────────────────────────────────────
// Configuration métier : certaines tailles sont interchangeables au sein d'un
// même produit (ex : 40/42/44 dans un même groupe). MULTI-TENANT : chaque
// utilisateur définit ses propres équivalences via la table
// autoswap_size_equivalences. Le matcher reçoit le dictionnaire en paramètre
// via matchSwappables(parcels, { sizeEquivalences }).
//
// Aucun défaut n'est exporté ici pour ne pas exposer les produits d'un
// vendeur dans le code source (ces données sont commerciales sensibles).
//
// Format attendu en runtime, fourni par la couche API :
//   {
//     '<sku-or-name-fingerprint>': [
//       ['40', '42', '44'],  // groupe 1 : tailles interchangeables
//       ['46', '48', '50'],  // groupe 2
//     ],
//     ...
//   }
//
// IMPORTANT : les tailles à l'intérieur d'un groupe doivent être identiques
// au format retourné par classifyToken() — donc upper-case pour les alpha,
// et la chaîne brute pour les numériques.

// Renvoie le représentant canonique d'une taille pour un produit donné selon
// la table d'équivalences fournie (celle du user courant en runtime).
function normalizeSize(
  productKey: string | null,
  size: string,
  table: Record<string, string[][]>
): string {
  if (!productKey) return size;
  const groups = table[productKey];
  if (!groups) return size;
  for (const group of groups) {
    if (group.includes(size)) return group[0];
  }
  return size;
}

// Pour un colis donné, retourne la clé produit la plus précise disponible
// (SKU si présent, sinon nameFingerprint). Sert au lookup des équivalences.
function getProductKey(p: NormalizedParcel, table: Record<string, string[][]>): string | null {
  if (p.productSkuCode && table[p.productSkuCode]) return p.productSkuCode;
  if (p.productNameFingerprint && table[p.productNameFingerprint]) return p.productNameFingerprint;
  return null;
}

// ── Matching ────────────────────────────────────────────────────────────────

// Égalité ensembliste : a et b contiennent exactement les mêmes éléments
// (ordre ignoré, doublons ignorés).
function setsEqual<T>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((x) => set.has(x));
}

// Intersection non vide entre deux ensembles.
function intersect<T>(a: T[], b: T[]): T[] {
  const setB = new Set(b);
  return [...new Set(a.filter((x) => setB.has(x)))];
}

// Motifs de rejet — utilisés par le diagnostic pour histogrammer POURQUOI
// tant de paires ne matchent pas (« 0 propositions » alors qu'on a
// 17 swappables × 44 cibles). Sans ça on tourne à l'aveugle.
export type RejectReason =
  | 'diff_product' // SKU/nom fingerprint différent
  | 'geo_restricted' // wilaya du Sud → ne peut sortir de sa wilaya
  | 'diff_quantity' // colis ne contient pas le même nombre d'articles
  | 'no_color_info' // couleur non extraite d'un des deux côtés
  | 'no_size_info' // taille non extraite d'un des deux côtés
  | 'no_color_common' // aucune couleur en commun
  | 'no_size_common'; // aucune taille en commun (après équivalences)

// Détermine le niveau de confiance d'un match produit.
//
// EXACT   → même UUID de variante (rare, court-circuite tout le reste).
// STRONG  → même produit + même quantité + couleurs et tailles IDENTIQUES
//           (sets égaux après équivalences user).
// WEAK    → même produit + même quantité + AU MOINS une couleur commune ET
//           au moins une taille commune. Utile pour les colis multi-variants
//           où le pack source contient [noir, bleu] mais la cible ne veut
//           que [noir] — historiquement l'écrasante majorité des matchs
//           utiles. Requis pour retrouver le volume de propositions habituel.
//
// Renvoie soit un match, soit le motif de rejet (pour le diagnostic).
type MatchAnalysis =
  | { kind: 'match'; confidence: Confidence; sharedColors: string[]; sharedSizes: string[] }
  | { kind: 'reject'; reason: RejectReason };

function analyzePair(
  a: NormalizedParcel,
  b: NormalizedParcel,
  sizeEquivalences: Record<string, string[][]>
): MatchAnalysis {
  // EXACT par UUID — court-circuite tout, mais la règle géo reste.
  if (a.productVariantId && b.productVariantId && a.productVariantId === b.productVariantId) {
    if (!isGeoSwapAllowed(a, b)) return { kind: 'reject', reason: 'geo_restricted' };
    return {
      kind: 'match',
      confidence: 'EXACT',
      sharedColors: a.variantColors,
      sharedSizes: a.variantSizes,
    };
  }

  // Même produit : SKU identique OU (les deux sans SKU mais même fingerprint nom)
  const sameSku = !!a.productSkuCode && a.productSkuCode === b.productSkuCode;
  const sameName =
    !a.productSkuCode &&
    !b.productSkuCode &&
    !!a.productNameFingerprint &&
    a.productNameFingerprint === b.productNameFingerprint;
  if (!sameSku && !sameName) return { kind: 'reject', reason: 'diff_product' };

  if (!isGeoSwapAllowed(a, b)) return { kind: 'reject', reason: 'geo_restricted' };
  if (a.quantity !== b.quantity) return { kind: 'reject', reason: 'diff_quantity' };

  if (a.variantColors.length === 0 || b.variantColors.length === 0) {
    return { kind: 'reject', reason: 'no_color_info' };
  }
  if (a.variantSizes.length === 0 || b.variantSizes.length === 0) {
    return { kind: 'reject', reason: 'no_size_info' };
  }

  // Intersection couleurs — au moins une en commun.
  const colorInter = intersect(a.variantColors, b.variantColors);
  if (colorInter.length === 0) return { kind: 'reject', reason: 'no_color_common' };

  // Tailles : on applique la table d'équivalence DU USER COURANT avant intersection.
  const productKey = getProductKey(a, sizeEquivalences) || getProductKey(b, sizeEquivalences);
  const aSizesNorm = a.variantSizes.map((s) => normalizeSize(productKey, s, sizeEquivalences));
  const bSizesNorm = b.variantSizes.map((s) => normalizeSize(productKey, s, sizeEquivalences));
  const sizeInter = intersect(aSizesNorm, bSizesNorm);
  if (sizeInter.length === 0) return { kind: 'reject', reason: 'no_size_common' };

  // STRONG = tous les sets identiques. WEAK = seulement intersection non vide.
  const fullColorMatch = setsEqual(a.variantColors, b.variantColors);
  const fullSizeMatch = setsEqual(aSizesNorm, bSizesNorm);
  const confidence: Confidence = fullColorMatch && fullSizeMatch ? 'STRONG' : 'WEAK';

  return {
    kind: 'match',
    confidence,
    sharedColors: colorInter,
    sharedSizes: sizeInter,
  };
}

function productConfidence(
  a: NormalizedParcel,
  b: NormalizedParcel,
  sizeEquivalences: Record<string, string[][]>
): { confidence: Confidence; sharedColors: string[]; sharedSizes: string[] } | null {
  const r = analyzePair(a, b, sizeEquivalences);
  return r.kind === 'match'
    ? { confidence: r.confidence, sharedColors: r.sharedColors, sharedSizes: r.sharedSizes }
    : null;
}

// Exporté pour le diagnostic — permet d'histogrammer les motifs de rejet.
export function analyzePairForDiagnostic(
  a: NormalizedParcel,
  b: NormalizedParcel,
  sizeEquivalences: Record<string, string[][]>
): MatchAnalysis {
  return analyzePair(a, b, sizeEquivalences);
}

interface MatchResult {
  confidence: Confidence;
  sharedColors: string[];
  sharedSizes: string[];
  score: number;
  sameCity: boolean;
  sameWilaya: boolean;
  warnings: string[];
}

function scorePair(
  s: NormalizedParcel,
  t: NormalizedParcel,
  match: ReturnType<typeof productConfidence>
): MatchResult {
  if (!match) throw new Error('scorePair called without match');
  const warnings: string[] = [];
  const base = match.confidence === 'EXACT' ? 100 : match.confidence === 'STRONG' ? 90 : 60;

  const sameCity = !!s.cityTerritoryId && s.cityTerritoryId === t.cityTerritoryId;
  const sameWilaya = s.wilayaCode > 0 && s.wilayaCode === t.wilayaCode;

  let geoBonus = 0;
  if (sameCity) geoBonus = 30;
  else if (sameWilaya) geoBonus = 10;

  let priceBonus = 0;
  if (s.amount > 0 && t.amount > 0) {
    const diff = Math.abs(s.amount - t.amount) / s.amount;
    if (diff < 0.1) priceBonus = 10;
    else if (diff > 0.3)
      warnings.push(`Écart de prix : ${s.amount.toFixed(0)} → ${t.amount.toFixed(0)} DA`);
  }

  // Même taille RÉELLE (pas seulement « équivalente » via la table du
  // marchand) : le client reçoit exactement ce qu'il a commandé → priorité.
  const sameRealSize =
    s.variantSizes.length > 0 &&
    s.variantSizes.length === t.variantSizes.length &&
    s.variantSizes.every((x) => t.variantSizes.includes(x));
  const sizeBonus = sameRealSize ? 15 : 0;
  if (!sameRealSize) {
    warnings.push(`Taille équivalente : ${s.variantSizes.join('/')} → ${t.variantSizes.join('/')}`);
  }

  // En mode strict, plus de warning variante (impossible que ça arrive).
  // On garde uniquement les infos contextuelles non bloquantes.
  if (!sameCity && !sameWilaya) {
    warnings.push(`Wilaya différente : ${s.cityName} → ${t.cityName}`);
  }
  if (s.swap.count > 0) {
    warnings.push(`Colis déjà swappé ${s.swap.count} fois`);
  }

  return {
    confidence: match.confidence,
    sharedColors: match.sharedColors,
    sharedSizes: match.sharedSizes,
    score: base + geoBonus + priceBonus + sizeBonus,
    sameCity,
    sameWilaya,
    warnings,
  };
}

function estimateSavings(s: NormalizedParcel, t: NormalizedParcel, sameCity: boolean): number {
  const swapFee = sameCity ? s.swap.sameCityPrice : s.swap.differentCityPrice;
  return Math.max(0, s.returnPrice + t.deliveryPrice - swapFee);
}

// Formate les couleurs/tailles partagées pour affichage UI.
// Si une seule couleur/taille partagée → affiche celle-là (cas single-variant).
// Sinon → joint avec /
function formatMatched(values: string[]): string | null {
  if (values.length === 0) return null;
  return values.join(' / ');
}

function toSwappableSide(p: NormalizedParcel, sharedColors: string[], sharedSizes: string[]) {
  return {
    id: p.id,
    tracking: p.trackingNumber,
    customer: p.customerName,
    wilaya: String(p.wilayaCode || ''),
    city: p.cityName,
    product: p.productName,
    variantColor: formatMatched(sharedColors) || formatMatched(p.variantColors),
    // Tailles RÉELLES du colis (pas le représentant du groupe d'équivalence).
    variantSize: formatMatched(p.variantSizes) || formatMatched(sharedSizes),
    quantity: p.quantity,
    amount: p.amount,
  };
}

function toTargetSide(p: NormalizedParcel, sharedColors: string[], sharedSizes: string[]) {
  return {
    id: p.id,
    tracking: p.trackingNumber,
    customer: p.customerName,
    customerPhone: p.customerPhone,
    wilaya: String(p.wilayaCode || ''),
    city: p.cityName,
    product: p.productName,
    variantColor: formatMatched(sharedColors) || formatMatched(p.variantColors),
    variantSize: formatMatched(p.variantSizes) || formatMatched(sharedSizes),
    quantity: p.quantity,
    amount: p.amount,
    // Tout ce dont execute/route.ts a besoin pour construire le payload de swap.
    // Ces champs ne sont pas affichés dans la UI mais sont préservés à travers le round-trip.
    swapPayload: {
      phone: p.customerPhones,
      deliveryType: p.deliveryType,
      deliveryAddress: p.fullAddress,
      hubId: p.hubId,
      customerId: p.customerId,
    },
  };
}

export interface MatchOptions {
  // Table d'équivalences de tailles spécifique à l'utilisateur courant.
  // Format : { 'mrl': [['40','42','44'],['46','48','50']], ... }
  // Si non fourni → comparaison stricte des tailles (aucune équivalence).
  sizeEquivalences?: Record<string, string[][]>;
  // true → les commandes « Prêt à expédier » ne sont pas proposées comme cibles.
  excludeReadyToShip?: boolean;
  // Noms des bureaux stop desk par id (loadZrGeo) pour la fiche de swap.
  hubNames?: Record<string, string>;
}

export function matchSwappables(
  allParcels: ZRParcel[],
  options: MatchOptions = {}
): MatchProposal[] {
  const equiv = options.sizeEquivalences ?? {};
  const normalized = allParcels.map(normalizeParcel);
  const swappables = normalized.filter(isSwappable);
  const targets = normalized.filter(targetFilter(options));
  // Tous les colis (livrés compris) : sert à trouver les autres commandes
  // du client cible.
  const clients = buildClientIndex(normalized);
  const swappableSet = new Set(swappables);

  type Candidate = {
    s: NormalizedParcel;
    t: NormalizedParcel;
    result: MatchResult;
    check: SwapCheck;
  };
  const candidates: Candidate[] = [];

  for (const s of swappables) {
    for (const t of targets) {
      const match = productConfidence(s, t, equiv);
      if (!match) continue;
      candidates.push({
        s,
        t,
        result: scorePair(s, t, match),
        check: checkTarget(t, s, clients, swappableSet),
      });
    }
  }

  // Affectation gloutonne 1-to-1 : d'abord les paires faisables telles
  // quelles (Exact/Confirmé sans blocage), puis par score desc. Un colis qui
  // matche une cible bloquée et une cible libre part vers la cible libre.
  const actionable = (c: Candidate) => c.result.confidence !== 'WEAK' && c.check.ready;
  candidates.sort(
    (a, b) => Number(actionable(b)) - Number(actionable(a)) || b.result.score - a.result.score
  );

  const usedSources = new Set<string>();
  const usedTargets = new Set<string>();
  const proposals: MatchProposal[] = [];

  for (const c of candidates) {
    if (usedSources.has(c.s.id) || usedTargets.has(c.t.id)) continue;
    usedSources.add(c.s.id);
    usedTargets.add(c.t.id);

    proposals.push({
      swappable: toSwappableSide(c.s, c.result.sharedColors, c.result.sharedSizes),
      target: toTargetSide(c.t, c.result.sharedColors, c.result.sharedSizes),
      confidence: c.result.confidence,
      score: c.result.score,
      same_city: c.result.sameCity,
      same_wilaya: c.result.sameWilaya,
      estimated_savings: estimateSavings(c.s, c.t, c.result.sameCity),
      warnings: c.result.warnings,
      check: c.check,
      sheet: buildSwapSheet(c.s, c.t, options.hubNames),
    });
  }

  return proposals;
}

export function splitSourcesAndTargets(
  allParcels: ZRParcel[],
  options: MatchOptions = {}
): {
  swappables: NormalizedParcel[];
  targets: NormalizedParcel[];
} {
  const normalized = allParcels.map(normalizeParcel);
  return {
    swappables: normalized.filter(isSwappable),
    targets: normalized.filter(targetFilter(options)),
  };
}
