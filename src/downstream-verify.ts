/*
 * Downstream propagation verifier (S16: "Verify search, images, downloads and downstream services").
 *
 * An identity change (merge, unmerge, unlink, dispute, freeze, guardian change, revoked delegation) is only finished when every
 * place that holds a derived copy of the old binding has been told AND has been probed afterwards: search indexes, image and
 * attachment links, downloads and exports, caches, sessions and shares, background jobs, and the downstream services (lab,
 * pharmacy, radiology, dental, billing, messaging). A surface with no adapter is NOT covered (fail closed), a surface that
 * still answers with the old binding after the update is a LEAK, and a surface that cannot be reached is UNREACHABLE. Only a
 * report with every required surface applied and clean is `ok`.
 *
 * This is the verification harness and contract. Running it against a real search index, image store or deployed service needs
 * an adapter in the owning product and, for deployed services, a TEST window: nothing here claims that was done.
 *
 * Pure: adapters are supplied by the caller.
 */
import { IdentityError, toDate, type NowInput } from "./util.js";

export const IDENTITY_CHANGE_KINDS = ["MERGE", "UNMERGE", "UNLINK", "DISPUTE", "FREEZE", "GUARDIAN_CHANGE", "DELEGATION_REVOKED"] as const;
export type IdentityChangeKind = (typeof IDENTITY_CHANGE_KINDS)[number];

export const CORE_SURFACES = ["SEARCH_INDEX", "IMAGES", "DOWNLOADS", "EXPORTS", "CACHES", "SESSIONS", "SHARES", "BACKGROUND_JOBS"] as const;
export const DOWNSTREAM_SERVICES = ["LAB", "PHARMACY", "RADIOLOGY", "DENTAL", "BILLING", "MESSAGING"] as const;
export type DownstreamSurface = (typeof CORE_SURFACES)[number] | `SERVICE:${(typeof DOWNSTREAM_SERVICES)[number]}`;
export const REQUIRED_SURFACES: readonly DownstreamSurface[] = [...CORE_SURFACES, ...DOWNSTREAM_SERVICES.map((s) => `SERVICE:${s}` as const)];

export interface IdentityChange {
  changeId: string;
  kind: IdentityChangeKind;
  /** The person ref that must no longer resolve through the old binding. */
  personRef: string;
  /** The previous binding (merged source, unlinked record, revoked delegate). Opaque ref. */
  staleRef: string;
  /** Where it points now, when it points anywhere (merge survivor). */
  currentRef?: string;
}

export interface SurfaceAdapter {
  surface: DownstreamSurface;
  /** Applies the change in the surface (remove, redirect, revoke). Resolves once the surface acknowledges. */
  apply(change: IdentityChange): Promise<void>;
  /** After apply: does the surface still answer with the stale binding? */
  stillReferencesStale(change: IdentityChange): Promise<boolean>;
}

export type SurfaceStatus = "CLEAN" | "LEAK" | "NOT_COVERED" | "UNREACHABLE";
export interface SurfaceResult { surface: DownstreamSurface; status: SurfaceStatus }
export interface PropagationReport { changeId: string; kind: IdentityChangeKind; verifiedAt: string; ok: boolean; results: SurfaceResult[]; failing: DownstreamSurface[] }

export async function verifyPropagation(
  change: IdentityChange,
  adapters: readonly SurfaceAdapter[],
  now: NowInput,
  required: readonly DownstreamSurface[] = REQUIRED_SURFACES,
): Promise<PropagationReport> {
  if (!IDENTITY_CHANGE_KINDS.includes(change.kind)) throw new IdentityError("UNKNOWN_CHANGE_KIND");
  if (!change.changeId || !change.personRef || !change.staleRef) throw new IdentityError("CHANGE_INCOMPLETE");
  const seen = new Set<DownstreamSurface>();
  for (const a of adapters) {
    if (seen.has(a.surface)) throw new IdentityError("DUPLICATE_SURFACE_ADAPTER");
    seen.add(a.surface);
  }
  const results: SurfaceResult[] = [];
  for (const surface of required) {
    const adapter = adapters.find((a) => a.surface === surface);
    if (!adapter) { results.push({ surface, status: "NOT_COVERED" }); continue; }
    try {
      await adapter.apply(change);
      results.push({ surface, status: (await adapter.stillReferencesStale(change)) ? "LEAK" : "CLEAN" });
    } catch {
      results.push({ surface, status: "UNREACHABLE" });
    }
  }
  const failing = results.filter((r) => r.status !== "CLEAN").map((r) => r.surface);
  return { changeId: change.changeId, kind: change.kind, verifiedAt: toDate(now).toISOString(), ok: failing.length === 0, results, failing };
}
