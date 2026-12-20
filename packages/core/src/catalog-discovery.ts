import type { ContractType, Instrument } from "@talaria/types";

export interface CatalogDiscoveryPort {
  readonly instruments: {
    get(instrumentId: string): Instrument | null | undefined;
  };
  discoverVenueInstruments?(
    venue: string,
    options?: {
      readonly contractType?: ContractType;
      readonly refreshFromExchange?: boolean;
    },
  ): Promise<readonly Instrument[]>;
}

export interface InstrumentLookupRequest {
  readonly instrumentId: string;
  readonly venue: string;
  readonly contractType?: ContractType;
}

export interface ResolvedVenueInstrumentsResult {
  readonly resolved: ReadonlyMap<string, Instrument>;
  readonly unresolved: readonly string[];
}

/**
 * Resolves verified exchange instrument metadata without fabricating guessed tick/step sizes.
 * Queries cached discovery first and retries once with `refresh: true` for still-missing IDs.
 */
export async function resolveVerifiedInstrumentsFromVenues(
  catalog: CatalogDiscoveryPort,
  requests: readonly InstrumentLookupRequest[],
): Promise<ResolvedVenueInstrumentsResult> {
  const resolved = new Map<string, Instrument>();
  const missingByVenue = new Map<string, InstrumentLookupRequest[]>();
  const seenIds = new Set<string>();

  for (const req of requests) {
    if (seenIds.has(req.instrumentId)) continue;
    seenIds.add(req.instrumentId);
    const existing = catalog.instruments.get(req.instrumentId);
    if (existing) {
      resolved.set(req.instrumentId, existing);
      continue;
    }
    const venueKey = req.venue.trim().toLowerCase();
    const list = missingByVenue.get(venueKey);
    if (list) {
      list.push(req);
    } else {
      missingByVenue.set(venueKey, [req]);
    }
  }

  if (missingByVenue.size > 0 && catalog.discoverVenueInstruments) {
    for (const [venue, reqs] of missingByVenue.entries()) {
      const contractTypes = new Set<ContractType | undefined>(reqs.map((r) => r.contractType));
      const contractType = contractTypes.size === 1 ? Array.from(contractTypes)[0] : undefined;
      const runPass = async (refreshFromExchange: boolean): Promise<void> => {
        const discovered = await catalog
          .discoverVenueInstruments!(venue, {
            ...(contractType !== undefined ? { contractType } : {}),
            ...(refreshFromExchange ? { refreshFromExchange: true } : {}),
          })
          .catch(() => [] as readonly Instrument[]);
        for (const inst of discovered) {
          if (seenIds.has(inst.instrumentId) && !resolved.has(inst.instrumentId)) {
            resolved.set(inst.instrumentId, inst);
          }
        }
      };

      await runPass(false);
      if (reqs.some((r) => !resolved.has(r.instrumentId))) {
        await runPass(true);
      }
    }
  }

  const unresolved: string[] = [];
  for (const id of seenIds) {
    if (!resolved.has(id)) {
      unresolved.push(id);
    }
  }

  return { resolved, unresolved };
}
