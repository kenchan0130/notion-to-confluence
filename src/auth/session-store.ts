import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { CredentialStore } from "./credential-store.js";

/**
 * Persists a Playwright storageState (cookies + localStorage) in a
 * CredentialStore. The JSON is gzipped and base64-encoded, then split into
 * chunks: Windows Credential Manager caps one blob at ~2.5KB.
 *
 *   storage-state:<host>#0 … #n-1   base64 chunks
 *   storage-state:<host>#meta       {"v":1,"chunks":n,"sha256":"…"}  (written last)
 *
 * On load the chunks are reassembled and checked against the sha256, so a
 * partially written or tampered session is rejected instead of half-used.
 */

/** Characters per chunk. Base64 is ASCII, so this stays well under 2.5KB in UTF-16 as well. */
export const CHUNK_SIZE = 1000;

export interface SessionMeta {
  v: 1;
  chunks: number;
  sha256: string;
  savedAt: string;
}

export class SessionIntegrityError extends Error {}

export const sessionAccount = (host: string) => `storage-state:${host}`;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function encodeSession(state: unknown, chunkSize = CHUNK_SIZE): { chunks: string[]; meta: SessionMeta } {
  const b64 = gzipSync(Buffer.from(JSON.stringify(state), "utf8")).toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += chunkSize) chunks.push(b64.slice(i, i + chunkSize));
  return { chunks, meta: { v: 1, chunks: chunks.length, sha256: sha256(b64), savedAt: new Date().toISOString() } };
}

export function decodeSession(chunks: string[], meta: SessionMeta): unknown {
  const b64 = chunks.join("");
  if (sha256(b64) !== meta.sha256) throw new SessionIntegrityError("stored login session is corrupt (sha256 mismatch)");
  return JSON.parse(gunzipSync(Buffer.from(b64, "base64")).toString("utf8"));
}

async function readMeta(store: CredentialStore, account: string): Promise<SessionMeta | undefined> {
  const raw = await store.get(`${account}#meta`);
  if (!raw) return undefined;
  const m = JSON.parse(raw) as SessionMeta;
  if (m.v !== 1 || !Number.isInteger(m.chunks) || m.chunks < 0) throw new SessionIntegrityError("stored login session metadata is invalid");
  return m;
}

export async function saveSession(store: CredentialStore, host: string, state: unknown, chunkSize = CHUNK_SIZE): Promise<SessionMeta> {
  const account = sessionAccount(host);
  const old = await readMeta(store, account).catch(() => undefined);
  const { chunks, meta } = encodeSession(state, chunkSize);
  // Invalidate first so a crash mid-write cannot leave old meta pointing at new chunks.
  await store.delete(`${account}#meta`);
  for (let i = 0; i < chunks.length; i++) await store.set(`${account}#${i}`, chunks[i]!);
  for (let i = chunks.length; i < (old?.chunks ?? 0); i++) await store.delete(`${account}#${i}`);
  await store.set(`${account}#meta`, JSON.stringify(meta));
  return meta;
}

/** Returns undefined when no session is stored. Throws SessionIntegrityError when it is corrupt. */
export async function loadSession(store: CredentialStore, host: string): Promise<unknown | undefined> {
  const account = sessionAccount(host);
  const meta = await readMeta(store, account);
  if (!meta) return undefined;
  const chunks: string[] = [];
  for (let i = 0; i < meta.chunks; i++) {
    const c = await store.get(`${account}#${i}`);
    if (c == null) throw new SessionIntegrityError(`stored login session chunk #${i} is missing`);
    chunks.push(c);
  }
  return decodeSession(chunks, meta);
}

/** Deletes meta and every chunk. Returns the number of entries removed. */
export async function deleteSession(store: CredentialStore, host: string): Promise<number> {
  const account = sessionAccount(host);
  const meta = await readMeta(store, account).catch(() => undefined);
  let n = 0;
  if (await store.delete(`${account}#meta`)) n++;
  // Also sweep chunks past the recorded count, in case of an interrupted save.
  const max = Math.max(meta?.chunks ?? 0, 0) + 64;
  for (let i = 0; i < max; i++) {
    if (await store.delete(`${account}#${i}`)) n++;
    else if (i >= (meta?.chunks ?? 0)) break;
  }
  return n;
}
