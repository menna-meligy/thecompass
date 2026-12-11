/**
 * Stands in for src/lib/supabase/server.ts.
 *
 * The routes under test are real. What they talk to is a real Postgres (PGlite)
 * through `rpc`, so every rule that ships in SQL is exercised end to end. Only
 * the three things that live outside the database are faked: who is signed in,
 * object storage, and (in fake-mail.ts) email.
 */
import type { PGlite } from "@electric-sql/pglite";
import { Query } from "./pgrest";

const table = (t: string) => new Query(t, () => fake.db!);

type Meta = Map<string, { names: string[]; types: string[] }>;

export const fake = {
  db: null as PGlite | null,
  /** Cached argument names/types of every public function, for rpc. */
  rpcMeta: null as Meta | null,
  userId: null as string | null,
  email: null as string | null,
  storage: new Map<string, { size: number; contentType: string; bytes?: Buffer }>(),
  /** Make uploads whose path matches this fail, to test cleanup. */
  failUploadsMatching: null as RegExp | null,
};

export function useDb(db: PGlite) {
  fake.db = db;
  fake.rpcMeta = null;
}
export function signInAs(userId: string | null, email: string | null = null) {
  fake.userId = userId;
  fake.email = email;
}
export function resetStorage() {
  fake.storage.clear();
  fake.failUploadsMatching = null;
}

// ── rpc: call the real function, with typed named arguments ────────────────
async function metaFor(db: PGlite): Promise<Meta> {
  if (fake.rpcMeta) return fake.rpcMeta;
  const rows = (
    await db.query<{ proname: string; names: string[] | null; types: string[] }>(
      `select p.proname, p.proargnames as names,
              array(select format_type(t, null) from unnest(p.proargtypes) t) as types
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'`,
    )
  ).rows;
  const m: Meta = new Map();
  for (const r of rows) m.set(r.proname, { names: r.names ?? [], types: r.types });
  fake.rpcMeta = m;
  return m;
}

/** supabase-js hands back ISO strings; PGlite hands back Dates. Make them match. */
function normalise(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(normalise);
  return v;
}

async function rpc(name: string, args: Record<string, unknown> = {}) {
  const db = fake.db;
  if (!db) throw new Error("fake-supabase: call useDb(db) first");
  const meta = (await metaFor(db)).get(name);
  if (!meta) return { data: null, error: { message: `function ${name} does not exist` } };

  const used = Object.keys(args).filter((k) => args[k] !== undefined);
  const params: unknown[] = [];
  const parts = used.map((k, i) => {
    const idx = meta.names.indexOf(k);
    if (idx < 0) throw new Error(`rpc ${name}: no argument named ${k}`);
    const v = args[k];
    params.push(v !== null && typeof v === "object" ? JSON.stringify(v) : v);
    return `${k} => $${i + 1}::${meta.types[idx]}`;
  });
  try {
    const res = await db.query<{ r: unknown }>(`select public.${name}(${parts.join(", ")}) as r`, params);
    return { data: normalise(res.rows[0]?.r ?? null), error: null };
  } catch (e) {
    return { data: null, error: { message: (e as Error).message } };
  }
}

// ── storage ────────────────────────────────────────────────────────────────
function storage() {
  return {
    from: (bucket: string) => ({
      async upload(path: string, body: Buffer, opts: { contentType: string }) {
        if (fake.failUploadsMatching?.test(path)) return { error: { message: "disk full" } };
        fake.storage.set(`${bucket}/${path}`, { size: body.length, contentType: opts.contentType, bytes: body });
        return { error: null };
      },
      async createSignedUploadUrl(path: string) {
        return { data: { path, token: "tok-" + path, signedUrl: `https://files.test/${bucket}/${path}` }, error: null };
      },
      async download(path: string) {
        const f = fake.storage.get(`${bucket}/${path}`);
        if (!f) return { data: null, error: { message: "not found" } };
        return { data: new Blob([new Uint8Array(f.bytes ?? Buffer.alloc(f.size))]), error: null };
      },
      async remove(paths: string[]) {
        for (const p of paths) fake.storage.delete(`${bucket}/${p}`);
        return { data: paths, error: null };
      },
      async createSignedUrls(paths: string[], seconds: number) {
        return {
          data: paths.map((p) => ({
            path: p,
            signedUrl: `https://files.test/${bucket}/${p}?token=t&exp=${seconds}`,
            error: null,
          })),
          error: null,
        };
      },
    }),
  };
}

// ── what the routes import ─────────────────────────────────────────────────
export async function createClient() {
  return {
    auth: {
      async getUser() {
        return {
          data: { user: fake.userId ? { id: fake.userId, email: fake.email } : null },
          error: null,
        };
      },
    },
    from: (t: string) => table(t),
    rpc,
  };
}

export async function createAdminClient() {
  return { from: (t: string) => table(t), rpc, storage: storage() };
}
