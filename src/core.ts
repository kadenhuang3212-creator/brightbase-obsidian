/**
 * Everything the plugin does that does not need Obsidian itself, so it can be tested on its own: reading a connection code,
 * fingerprinting notes the way Brightbase keeps them, remembering what changed, and the two kinds of sync.
 *
 * The plugin only ever reads the vault. Nothing here writes, moves or deletes a file.
 */

/** Brightbase keeps this much of each note. Fingerprints are taken of the same, so an unchanged long note is not sent again. */
export const MAX_NOTE_CHARS = 100_000;
/** One request carries at most this many notes, and about this many characters, well under what Brightbase accepts. */
export const BATCH = { notes: 50, chars: 1_500_000, remove: 400 };

export const keptContent = (content: string) => content.replace(/\u0000/g, '').slice(0, MAX_NOTE_CHARS);

/** sha256 of the note as Brightbase keeps it, in hex: the same fingerprint Brightbase takes of what it holds. */
export async function fingerprint(content: string): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(keptContent(content)));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const SECRET = /^[A-Za-z0-9_-]{43}$/;

function fromBase64Url(s: string): string {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** The Brightbase address and secret in a connection code, or null if it isn't one. Only https (or this computer) is accepted. */
export function parseCode(code: string): { url: string; secret: string } | null {
  const [prefix, url64, secret, ...rest] = code.trim().split('.');
  if (prefix !== 'bbv1' || !url64 || !secret || rest.length || !SECRET.test(secret)) return null;
  try {
    const url = new URL(fromBase64Url(url64));
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
    return { url: url.origin, secret };
  } catch {
    return null;
  }
}

/** Folders the person chose to keep out, one per line. */
export const parseExcluded = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim().replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);

/** A markdown note outside hidden folders and outside the folders kept out. */
export function isSentPath(path: string, excluded: string[] = []): boolean {
  if (!/\.md$/i.test(path) || path.split('/').some((p) => p.startsWith('.'))) return false;
  return !excluded.some((f) => path === f || path.startsWith(`${f}/`));
}

/** What changed since the last send. The last thing that happened to a path wins. */
export class ChangeQueue {
  private items = new Map<string, 'put' | 'remove'>();
  put(path: string) { this.items.set(path, 'put'); }
  remove(path: string) { this.items.set(path, 'remove'); }
  rename(from: string, to: string) { this.remove(from); this.put(to); }
  get size() { return this.items.size; }
  clear() { this.items.clear(); }
  /** Takes everything queued. Give it back with restore if sending fails. */
  take(): { put: string[]; remove: string[] } {
    const out = { put: [] as string[], remove: [] as string[] };
    for (const [p, what] of this.items) out[what].push(p);
    this.items.clear();
    return out;
  }
  /** Puts back what failed to send, unless something newer happened to the same path meanwhile. */
  restore(taken: { put: string[]; remove: string[] }) {
    for (const p of taken.put) if (!this.items.has(p)) this.items.set(p, 'put');
    for (const p of taken.remove) if (!this.items.has(p)) this.items.set(p, 'remove');
  }
}

export type Note = { path: string; content: string };

/** Splits notes into requests of a safe size. */
export function batches(notes: Note[], max = BATCH): Note[][] {
  const out: Note[][] = [];
  let cur: Note[] = [];
  let chars = 0;
  for (const n of notes) {
    if (cur.length && (cur.length >= max.notes || chars + n.content.length > max.chars)) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(n);
    chars += n.content.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

export type Http = (req: { url: string; method: 'GET' | 'POST'; secret: string; body?: unknown }) => Promise<{ status: number; json: unknown }>;

export class SyncError extends Error {
  constructor(message: string, readonly kind: 'code' | 'later' | 'full') {
    super(message);
  }
}

/** Brightbase's three addresses for the plugin. */
export function brightbase(code: { url: string; secret: string }, http: Http) {
  const call = async <T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> => {
    let res;
    try {
      res = await http({ url: `${code.url}/api/obsidian/${path}`, method, secret: code.secret, body });
    } catch {
      throw new SyncError("Can't reach Brightbase. Your notes will be sent when the connection is back.", 'later');
    }
    const json = (res.json ?? {}) as { ok?: boolean; error?: string };
    if (res.status === 401) throw new SyncError(json.error ?? 'This connection code no longer works. Make a new one in Brightbase.', 'code');
    if (res.status >= 400 || json.ok === false) throw new SyncError(json.error ?? `Brightbase answered ${res.status}. Trying again soon.`, /full/i.test(json.error ?? '') ? 'full' : 'later');
    return json as T;
  };
  return {
    status: () => call<{ os: string; notes: number }>('status', 'GET'),
    manifest: (files: { path: string; hash: string }[]) => call<{ need: string[]; removed: number; kept: number }>('manifest', 'POST', { files }),
    push: (notes: Note[], remove: string[]) => call<{ saved: number; removed: number; leftOut: number }>('notes', 'POST', { notes, remove }),
  };
}
export type Brightbase = ReturnType<typeof brightbase>;

/** The vault, read-only. */
export type VaultReader = { list(): string[]; read(path: string): Promise<string | null> };

export type SyncReport = { sent: number; removed: number; kept: number; leftOut: number; total: number };

/**
 * Makes the G-Brain match the vault: lists every note with its fingerprint, then sends only the notes Brightbase does not
 * have as they are. Notes that came from this vault but are gone from it (or now kept out) are removed by Brightbase.
 */
export async function fullSync(vault: VaultReader, api: Brightbase, excluded: string[] = [], progress?: (done: number, of: number) => void): Promise<SyncReport> {
  const files: { path: string; hash: string }[] = [];
  for (const path of vault.list()) {
    if (!isSentPath(path, excluded)) continue;
    const content = await vault.read(path);
    if (content == null || !keptContent(content).trim()) continue;
    files.push({ path, hash: await fingerprint(content) });
  }
  const plan = await api.manifest(files);
  const notes: Note[] = [];
  for (const path of plan.need) {
    const content = await vault.read(path);
    if (content != null && keptContent(content).trim()) notes.push({ path, content: keptContent(content) });
  }
  let sent = 0;
  let leftOut = 0;
  for (const b of batches(notes)) {
    const r = await api.push(b, []);
    sent += r.saved;
    leftOut += r.leftOut;
    progress?.(sent + leftOut, notes.length);
  }
  return { sent, removed: plan.removed, kept: plan.kept, leftOut, total: files.length };
}

/** Sends what the queue holds. A note that is now empty is removed, like a deleted one. On failure the queue keeps it all. */
export async function sendChanges(queue: ChangeQueue, vault: VaultReader, api: Brightbase, excluded: string[] = []): Promise<{ sent: number; removed: number }> {
  if (!queue.size) return { sent: 0, removed: 0 };
  const taken = queue.take();
  const notes: Note[] = [];
  const remove = [...taken.remove];
  for (const path of taken.put) {
    if (!isSentPath(path, excluded)) { remove.push(path); continue; }
    const content = await vault.read(path);
    if (content == null || !keptContent(content).trim()) remove.push(path);
    else notes.push({ path, content: keptContent(content) });
  }
  const groups = batches(notes);
  let sent = 0;
  let removed = 0;
  try {
    for (let i = 0; i < Math.max(groups.length, Math.ceil(remove.length / BATCH.remove)); i++) {
      const r = await api.push(groups[i] ?? [], remove.slice(i * BATCH.remove, (i + 1) * BATCH.remove));
      sent += r.saved;
      removed += r.removed;
    }
  } catch (err) {
    queue.restore(taken);
    throw err;
  }
  return { sent, removed };
}
