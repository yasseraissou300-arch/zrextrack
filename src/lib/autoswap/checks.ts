// Vérification automatique d'un match AutoSwap avant de le faire dans
// ZRExpress, et fiche prête à recopier dans la fenêtre « Créer un swap ».
//
// Règles tirées des swaps faits à la main (déc. 2026) : un swap n'est fait
// tel quel que si la commande cible est la SEULE commande active du client.
// Une autre commande « Commande reçue », « Prêt à expédier », « Confirmé au
// bureau », « Vers wilaya »… → le client risque de recevoir deux colis : à
// vérifier. Les anciennes commandes livrées / recouvrées / revenues chez le
// fournisseur ne comptent pas. Une cible « Prêt à expédier » (colis peut-être
// déjà emballé) ou à 0 DA (prix oublié) est aussi à vérifier.
// Un colis déjà au nom du client cible (même téléphone ou même id client ZR,
// ex. un ancien swap vers lui non livré, puis il recommande) : ZRExpress
// refuse ce swap (« Cette modification ne correspond pas à un swap ») → à
// vérifier, jamais « Confirmé ».
//
// Module pur (aucune I/O) : utilisable côté serveur et dans la page.

import type { MatchProposal, NormalizedParcel, SwapCheck, SwapSheet } from './types';
import { classifySwappedDelivery, norm } from '@/lib/zrexpress/status';

// Téléphone sans indicatif 213 ni 0 initial : « +213 555 12 34 56 » et
// « 0555123456 » → « 555123456 ». C'est aussi ce que le champ « Client
// existant » de ZRExpress accepte (avec le 0, il ne trouve rien).
export function phoneKey(raw: string | null | undefined): string | null {
  let d = (raw || '').replace(/\D/g, '');
  if (d.startsWith('00213')) d = d.slice(5);
  else if (d.startsWith('213') && d.length > 10) d = d.slice(3);
  d = d.replace(/^0+/, '');
  return d.length >= 8 ? d : null;
}

function phoneKeys(p: NormalizedParcel): string[] {
  const ph = p.customerPhones || {};
  const keys = [ph.number1, ph.number2, ph.number3, p.customerPhone]
    .map(phoneKey)
    .filter((k): k is string => !!k);
  return [...new Set(keys)];
}

// Commande encore en cours pour le client : pas encore expédiée ou en route.
// Livrée / encaissée / recouverte, revenue chez le fournisseur, retournée,
// annulée → terminée. Classement sur l'ÉTAT seul (même règle que les stats
// des colis swappés).
export function isActiveOrder(p: NormalizedParcel): boolean {
  return classifySwappedDelivery(p.stateName) === 'in_progress';
}

export interface ClientIndex {
  byPhone: Map<string, NormalizedParcel[]>;
  byCustomerId: Map<string, NormalizedParcel[]>;
}

export function buildClientIndex(parcels: NormalizedParcel[]): ClientIndex {
  const byPhone = new Map<string, NormalizedParcel[]>();
  const byCustomerId = new Map<string, NormalizedParcel[]>();
  const push = (m: Map<string, NormalizedParcel[]>, k: string, p: NormalizedParcel) => {
    const list = m.get(k);
    if (list) list.push(p);
    else m.set(k, [p]);
  };
  for (const p of parcels) {
    for (const k of phoneKeys(p)) push(byPhone, k, p);
    if (p.customerId) push(byCustomerId, p.customerId, p);
  }
  return { byPhone, byCustomerId };
}

function sameClientParcels(t: NormalizedParcel, index: ClientIndex): NormalizedParcel[] {
  const found = new Set<NormalizedParcel>();
  for (const k of phoneKeys(t)) for (const p of index.byPhone.get(k) ?? []) found.add(p);
  if (t.customerId) for (const p of index.byCustomerId.get(t.customerId) ?? []) found.add(p);
  return [...found];
}

// Le colis source appartient déjà au client de la commande cible.
export function isSameClient(s: NormalizedParcel, t: NormalizedParcel): boolean {
  if (s.customerId && t.customerId && s.customerId === t.customerId) return true;
  const sourceKeys = new Set(phoneKeys(s));
  return phoneKeys(t).some((k) => sourceKeys.has(k));
}

// « commande_recue » → « Commande recue » (lisible dans un motif).
function prettyState(raw: string): string {
  const s = (raw || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'état inconnu';
}

// Vérifie la cible `t` pour le colis source `s`.
// `swappables` : les colis du client encore swappables (échec chez le
// livreur) ne lui seront plus livrés → ils ne bloquent pas.
export function checkTarget(
  t: NormalizedParcel,
  s: NormalizedParcel,
  index: ClientIndex,
  swappables: Set<NormalizedParcel>
): SwapCheck {
  const otherOrders = sameClientParcels(t, index)
    .filter((p) => p !== t && p !== s && !swappables.has(p) && isActiveOrder(p))
    .map((p) => ({ tracking: p.trackingNumber, state: prettyState(p.stateName) }));

  const blockers: string[] = [];
  if (isSameClient(s, t)) {
    blockers.push(
      'Le colis est déjà au nom de ce client (même téléphone) : ZR refuse un swap vers le même client'
    );
  }
  blockers.push(
    ...otherOrders.map((o) => `Le client a une autre commande active : ${o.tracking} (${o.state})`)
  );
  if (norm(t.stateName).includes('pret a expedier')) {
    blockers.push('Commande « Prêt à expédier » : le colis est peut-être déjà emballé');
  }
  if (!(t.amount > 0)) blockers.push('Montant 0 DA : prix à confirmer');

  return { ready: blockers.length === 0, blockers, otherOrders };
}

// Le filtre « Rechercher » de ZRExpress exige le tracking complet « …-ZR ».
export function withZrSuffix(tracking: string): string {
  const t = (tracking || '').trim();
  if (!t || /-ZR$/i.test(t)) return t;
  return /^\d{2}-[A-Z0-9]+$/i.test(t) ? `${t}-ZR` : t;
}

export function deliveryLabel(deliveryType: string | null): string {
  const d = norm(deliveryType || '');
  if (!d) return '—';
  if (['pickup', 'stop', 'desk', 'bureau'].some((w) => d.includes(w))) return 'Stopdesk';
  if (['home', 'domicile'].some((w) => d.includes(w))) return 'À domicile';
  return deliveryType as string;
}

export function buildSwapSheet(
  s: NormalizedParcel,
  t: NormalizedParcel,
  hubNames: Record<string, string> = {}
): SwapSheet {
  const delivery = deliveryLabel(t.deliveryType);
  return {
    sourceTracking: withZrSuffix(s.trackingNumber),
    clientPhone: phoneKeys(t)[0] ?? '',
    delivery,
    hubName:
      delivery === 'Stopdesk' ? t.hubName || (t.hubId ? hubNames[t.hubId] : null) || null : null,
    commune: t.district || null,
    wilaya: t.cityName || (t.wilayaCode ? String(t.wilayaCode) : ''),
    price: t.amount,
    deleteTracking: withZrSuffix(t.trackingNumber),
  };
}

// Match faisable tel quel : Exact/Confirmé et aucun blocage.
// `check` absent = réponse d'une ancienne version de l'API → pas « prêt ».
export function isReadyProposal(p: Pick<MatchProposal, 'confidence' | 'check'>): boolean {
  return p.confidence !== 'WEAK' && p.check?.ready === true;
}
