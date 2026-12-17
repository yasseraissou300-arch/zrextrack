import { internalErrorResponse } from '@/lib/security/public-error';
import { NextRequest, NextResponse } from 'next/server';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import { fetchAllParcels } from '@/lib/zrexpress/parcels';
import { getZrCredentials, ZR_NOT_CONFIGURED } from '@/lib/zrexpress/credentials';
import { matchSwappables, splitSourcesAndTargets } from '@/lib/autoswap/matcher';
import { isReadyProposal } from '@/lib/autoswap/checks';
import { loadZrGeo } from '@/lib/zrexpress/territories';
import type { PreviewResponse, ZRParcel } from '@/lib/autoswap/types';
import { resolveTenant } from '@/lib/auth/tenant';

// Route read-only : récupère TOUS les colis ZRExpress, identifie les swappables
// et les commandes confirmées en attente, puis applique l'algorithme de matching
// avec les équivalences de tailles PERSONNALISÉES du user courant.
// Aucune écriture en DB, aucun POST ZRExpress.
export async function POST(request: NextRequest) {
  try {
    // Session obligatoire ; clé ZR lue en base pour ce tenant (P2-9) — une clé
    // envoyée dans le corps est ignorée.
    const supabaseAuth = await createClient();
    const {
      data: { user },
    } = await supabaseAuth.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Non authentifié' }, { status: 401 });
    const workspaceId = (await resolveTenant(user)).tenantId;

    const service = createServiceClient();
    const zr = await getZrCredentials(service, workspaceId);
    if (!zr) return NextResponse.json(ZR_NOT_CONFIGURED, { status: 400 });
    const { token, tenantId } = zr;

    // Charge les équivalences du user — chaque utilisateur a sa propre config
    // (ex : ami A vend du hijab miral, ami B vend autre chose avec autres groupes).
    const sizeEquivalences: Record<string, string[][]> = {};
    {
      const { data: rows } = await service
        .from('autoswap_size_equivalences')
        .select('product_key, groups')
        .eq('user_id', workspaceId);
      if (rows) {
        for (const r of rows) {
          sizeEquivalences[r.product_key as string] = r.groups as string[][];
        }
      }
    }

    // Option : ne pas proposer les commandes « Prêt à expédier » comme cibles.
    const body = await request.json().catch(() => ({}));
    const excludeReadyToShip = body?.excludeReadyToShip === true;

    const parcels = (await fetchAllParcels(token, tenantId)) as ZRParcel[];

    // Noms des bureaux stop desk pour la fiche de swap (cache 6 h). Échec →
    // fiche sans nom de bureau, le scan continue.
    const geo = await loadZrGeo({ token, tenantId }).catch(() => null);
    const hubNames = Object.fromEntries((geo?.hubs ?? []).map((h) => [h.id, h.name]));

    const { swappables, targets } = splitSourcesAndTargets(parcels, { excludeReadyToShip });
    const proposals = matchSwappables(parcels, { sizeEquivalences, excludeReadyToShip, hubNames });

    const byConfidence = { EXACT: 0, STRONG: 0, WEAK: 0 };
    let totalSavings = 0;
    let readyCount = 0;
    for (const p of proposals) {
      byConfidence[p.confidence] += 1;
      totalSavings += p.estimated_savings;
      if (isReadyProposal(p)) readyCount += 1;
    }

    const response: PreviewResponse = {
      proposals,
      stats: {
        total_parcels: parcels.length,
        total_swappable: swappables.length,
        total_targets: targets.length,
        matches_count: proposals.length,
        ready_count: readyCount,
        review_count: proposals.length - readyCount,
        total_savings: totalSavings,
        by_confidence: byConfidence,
      },
    };

    return NextResponse.json(response);
  } catch (err: any) {
    return internalErrorResponse('api.autoswap.preview', err, 500, 'Erreur AutoSwap preview');
  }
}
