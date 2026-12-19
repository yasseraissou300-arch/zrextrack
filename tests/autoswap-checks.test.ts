// AutoSwap — vérification automatique des matchs et fiche de swap.
//
// Enjeu : un swap vers un client qui a déjà une autre commande en cours lui
// envoie deux colis (vu en déc. 2026 : doublons « Commande reçue », ancien
// swap « Vers wilaya », commande « Confirmé au bureau »). Ces matchs doivent
// sortir en « À vérifier » avec la raison, jamais en « Confirmé ».

import { describe, it, expect } from 'vitest';
import { matchSwappables } from '@/lib/autoswap/matcher';
import { deliveryLabel, isReadyProposal, phoneKey, withZrSuffix } from '@/lib/autoswap/checks';
import type { ZRParcel } from '@/lib/autoswap/types';

const DESC = 'Veste EMY( EMY )( noir 44 ) :  - 1';

function colis(over: Partial<ZRParcel> & Record<string, unknown> = {}): ZRParcel {
  return {
    id: crypto.randomUUID(),
    trackingNumber: '16-' + Math.random().toString(36).slice(2, 12).toUpperCase(),
    productsDescription: DESC,
    deliveryAddress: { city: 'Alger', cityTerritoryId: 'alg-1', cityTerritoryCode: 16 },
    customer: { name: 'Client', phone: { number1: '+213555000001' } },
    swap: { count: 0, sameCityPrice: 50, differentCityPrice: 100 },
    ...over,
  } as ZRParcel;
}

// Colis en échec chez le livreur (source du swap), client A.
const source = (over: Record<string, unknown> = {}) =>
  colis({
    id: 'SRC',
    trackingNumber: '31-SRC0000001',
    situation: 'Ne répond pas 3',
    amount: 5200,
    customer: { name: 'Ancien client', phone: { number1: '0661000000' } },
    ...over,
  });

// Nouvelle commande du client cible B.
const cible = (over: Record<string, unknown> = {}) =>
  colis({
    id: 'TGT',
    trackingNumber: '16-TGT0000001',
    state: { name: 'commande_recue' },
    amount: 4900,
    deliveryType: 'home',
    deliveryAddress: {
      city: 'Alger',
      cityTerritoryId: 'alg-1',
      cityTerritoryCode: 16,
      district: 'Kouba',
    },
    customer: { name: 'Nouveau client', phone: { number1: '+213 555 12 34 56' } },
    ...over,
  });

// Autre commande du même client cible (même numéro, écrit autrement).
const autre = (state: string, over: Record<string, unknown> = {}) =>
  colis({
    trackingNumber: '16-OTHER00001',
    state: { name: state },
    amount: 4900,
    productsDescription: 'Pantalon( pl )( gris 40 ) :  - 1',
    customer: { name: 'Nouveau client', phone: { number1: '0555123456' } },
    ...over,
  });

describe('phoneKey — numéro tel que « Client existant » de ZR l’accepte', () => {
  it('enlève l’indicatif, les espaces et le 0 initial', () => {
    expect(phoneKey('0555123456')).toBe('555123456');
    expect(phoneKey('+213 555 12 34 56')).toBe('555123456');
    expect(phoneKey('00213555123456')).toBe('555123456');
    expect(phoneKey('213555123456')).toBe('555123456');
  });

  it('garde un fixe à 8 chiffres qui commence par 213 (pas d’indicatif)', () => {
    expect(phoneKey('021345678')).toBe('21345678');
  });

  it('refuse un numéro trop court ou vide', () => {
    expect(phoneKey('')).toBeNull();
    expect(phoneKey(undefined)).toBeNull();
    expect(phoneKey('12345')).toBeNull();
  });
});

describe('vérification automatique — autres commandes du client cible', () => {
  it('match propre : Confirmé et prêt', () => {
    const [p] = matchSwappables([source(), cible()]);
    expect(p.confidence).toBe('STRONG');
    expect(p.check).toEqual({ ready: true, blockers: [], otherOrders: [] });
    expect(isReadyProposal(p)).toBe(true);
  });

  for (const state of ['vers_wilaya', 'Confirmé au bureau', 'Commande reçue', 'Prêt à expédier']) {
    it(`bloque quand le client a une autre commande « ${state} »`, () => {
      const [p] = matchSwappables([source(), cible(), autre(state)]);
      expect(p.check.ready).toBe(false);
      expect(p.check.otherOrders).toHaveLength(1);
      expect(p.check.otherOrders[0].tracking).toBe('16-OTHER00001');
      expect(p.check.blockers[0]).toContain('16-OTHER00001');
      expect(isReadyProposal(p)).toBe(false);
    });
  }

  for (const state of ['recouvert', 'Encaissé', 'Livré', 'recupere_par_fournisseur', 'Retourné']) {
    it(`ignore une ancienne commande « ${state} »`, () => {
      const [p] = matchSwappables([source(), cible(), autre(state)]);
      expect(p.check.ready).toBe(true);
    });
  }

  it('repère le client aussi par son identifiant ZR', () => {
    const [p] = matchSwappables([
      source(),
      cible({ customer: { customerId: 'C-42', name: 'B', phone: { number1: '0555123456' } } }),
      autre('vers_wilaya', {
        customer: { customerId: 'C-42', name: 'B', phone: { number1: '0770999999' } },
      }),
    ]);
    expect(p.check.ready).toBe(false);
  });

  it('un autre colis du client encore en échec chez le livreur ne bloque pas', () => {
    const [p] = matchSwappables([
      source(),
      cible(),
      autre('', {
        situation: 'Ne répond pas 3',
        productsDescription: 'Robe( rb )( rose 38 ) : - 1',
      }),
    ]);
    expect(p.check.ready).toBe(true);
  });

  it('deux commandes « Commande reçue » identiques (doublon) : à vérifier', () => {
    const [p] = matchSwappables([
      source(),
      cible(),
      cible({ id: 'TGT2', trackingNumber: '16-TGT0000002' }),
    ]);
    expect(p.check.ready).toBe(false);
    expect(p.check.blockers.join(' ')).toMatch(/16-TGT000000[12]/);
  });
});

describe('vérification automatique — la commande cible elle-même', () => {
  it('« Prêt à expédier » : à vérifier', () => {
    const [p] = matchSwappables([source(), cible({ state: { name: 'Prêt à expédier' } })]);
    expect(p.check.ready).toBe(false);
    expect(p.check.blockers.join(' ')).toContain('Prêt à expédier');
  });

  it('montant 0 DA : à vérifier', () => {
    const [p] = matchSwappables([source(), cible({ amount: 0 })]);
    expect(p.check.ready).toBe(false);
    expect(p.check.blockers.join(' ')).toContain('0 DA');
  });
});

describe('vérification automatique — colis déjà au nom du client cible', () => {
  // Vu le 2026-12-18 (Benmansour) : ancien swap vers elle non livré, elle
  // recommande la même veste → ZR refuse « ne correspond pas à un swap ».
  it('même téléphone (écrit autrement) : à vérifier avec la raison', () => {
    const [p] = matchSwappables([
      source({ customer: { name: 'Benmansour', phone: { number1: '0555123456' } } }),
      cible(),
    ]);
    expect(p.confidence).toBe('STRONG');
    expect(p.check.ready).toBe(false);
    expect(p.check.blockers[0]).toContain('même client');
    expect(p.check.otherOrders).toEqual([]);
    expect(isReadyProposal(p)).toBe(false);
  });

  it('même numéro en 2e téléphone du colis : à vérifier', () => {
    const [p] = matchSwappables([
      source({
        customer: { name: 'A', phone: { number1: '0661000000', number2: '+213555123456' } },
      }),
      cible(),
    ]);
    expect(p.check.ready).toBe(false);
  });

  it('même identifiant client ZR, autre numéro : à vérifier', () => {
    const [p] = matchSwappables([
      source({ customer: { customerId: 'C-7', name: 'A', phone: { number1: '0661000000' } } }),
      cible({ customer: { customerId: 'C-7', name: 'A', phone: { number1: '0555123456' } } }),
    ]);
    expect(p.check.ready).toBe(false);
    expect(p.check.blockers[0]).toContain('même client');
  });

  it('autre client : pas de blocage', () => {
    const [p] = matchSwappables([source(), cible()]);
    expect(p.check.blockers).toEqual([]);
  });

  it('le colis part vers un autre client libre plutôt que vers son propre client', () => {
    const libre = cible({
      id: 'FREE',
      trackingNumber: '16-FREE000002',
      customer: { name: 'Libre', phone: { number1: '0770111222' } },
    });
    const [p] = matchSwappables([
      source({ customer: { name: 'Benmansour', phone: { number1: '0555123456' } } }),
      cible(),
      libre,
    ]);
    expect(p.target.tracking).toBe('16-FREE000002');
    expect(isReadyProposal(p)).toBe(true);
  });
});

describe('affectation — une cible libre passe avant une cible bloquée', () => {
  it('le colis part vers le client sans autre commande', () => {
    // La cible bloquée a un meilleur score (même ville) mais un doublon.
    const oran = { city: 'Oran', cityTerritoryId: 'oran-1', cityTerritoryCode: 31 };
    const bloquee = cible({ id: 'BLK', trackingNumber: '31-BLOCKED001', deliveryAddress: oran });
    const src = source({ deliveryAddress: oran });
    const libre = cible({
      id: 'FREE',
      trackingNumber: '16-FREE000001',
      customer: { name: 'Libre', phone: { number1: '0770111222' } },
    });
    const [p] = matchSwappables([src, bloquee, autre('vers_wilaya'), libre]);
    expect(p.target.tracking).toBe('16-FREE000001');
    expect(isReadyProposal(p)).toBe(true);
  });
});

describe('fiche de swap', () => {
  it('à domicile : numéro sans 0, commune, prix de la commande, trackings -ZR', () => {
    const [p] = matchSwappables([source(), cible()]);
    expect(p.sheet).toEqual({
      sourceTracking: '31-SRC0000001-ZR',
      clientPhone: '555123456',
      delivery: 'À domicile',
      hubName: null,
      commune: 'Kouba',
      wilaya: 'Alger',
      price: 4900,
      deleteTracking: '16-TGT0000001-ZR',
    });
  });

  it('stop desk : nom du bureau retrouvé par son id', () => {
    const [p] = matchSwappables(
      [source(), cible({ deliveryType: 'pickup-point', hubDeliveryId: 'hub-35', amount: 4960 })],
      { hubNames: { 'hub-35': 'Hub Boumerdes 35' } }
    );
    expect(p.sheet.delivery).toBe('Stopdesk');
    expect(p.sheet.hubName).toBe('Hub Boumerdes 35');
    expect(p.sheet.price).toBe(4960);
  });

  it('withZrSuffix et deliveryLabel', () => {
    expect(withZrSuffix('16-CCLXXV7QF1')).toBe('16-CCLXXV7QF1-ZR');
    expect(withZrSuffix('16-CCLXXV7QF1-ZR')).toBe('16-CCLXXV7QF1-ZR');
    expect(withZrSuffix('ZR-abc')).toBe('ZR-abc');
    expect(deliveryLabel('pickup-point')).toBe('Stopdesk');
    expect(deliveryLabel('home')).toBe('À domicile');
    expect(deliveryLabel(null)).toBe('—');
  });
});
