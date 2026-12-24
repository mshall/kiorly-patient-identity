/*
 * Append-only, hash-chained history (S16: provenance, review history, access history).
 *
 * One small primitive reused by provenance, duplicate review, access history and emergency access, so there is a single place
 * that decides what "append-only and tamper-evident" means. Entries are deep-frozen when stored and when read; the chain hash
 * covers the previous hash and the canonical JSON of the entry, so an edit, a removal or a reorder is detected by `verify()`.
 * Entries must carry opaque references only: callers are responsible for never putting names, numbers or other patient values in.
 *
 * Pure: no clock, no I/O. Times are supplied inside the entry by the caller.
 */
import { createHash } from "node:crypto";

export const CHAIN_GENESIS_HASH = "0".repeat(64);

export interface ChainLink { readonly seq: number; readonly prevHash: string; readonly hash: string }
export type Chained<T> = Readonly<T> & ChainLink;

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

const hashOf = (prevHash: string, seq: number, entry: unknown): string =>
  createHash("sha256").update(`${prevHash}|${seq}|${canonical(entry)}`).digest("hex");

export class HashChain<T extends object> {
  private readonly links: Chained<T>[] = [];

  /** Appends a copy of `entry`. The returned value is frozen. */
  append(entry: T): Chained<T> {
    const prevHash = this.links.length ? this.links[this.links.length - 1]!.hash : CHAIN_GENESIS_HASH;
    const seq = this.links.length + 1;
    const body = JSON.parse(canonical(entry)) as T;
    const link = deepFreeze({ ...body, seq, prevHash, hash: hashOf(prevHash, seq, body) }) as Chained<T>;
    this.links.push(link);
    return link;
  }

  entries(): readonly Chained<T>[] {
    return this.links;
  }

  get length(): number {
    return this.links.length;
  }

  /** Recomputes every hash. `brokenAt` is the 1-based sequence of the first entry that does not verify. */
  verify(): { ok: boolean; brokenAt: number | null } {
    return verifyExportedChain(this.links as unknown as readonly (Record<string, unknown> & ChainLink)[]);
  }
}

/** Verifies an exported copy of a chain (for example one read back from a store). */
export function verifyExportedChain(entries: readonly (Record<string, unknown> & ChainLink)[]): { ok: boolean; brokenAt: number | null } {
  let prev = CHAIN_GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const { seq, prevHash, hash, ...rest } = entries[i]!;
    if (seq !== i + 1 || prevHash !== prev || hash !== hashOf(prev, seq, rest)) return { ok: false, brokenAt: i + 1 };
    prev = hash;
  }
  return { ok: true, brokenAt: null };
}
