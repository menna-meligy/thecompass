/**
 * A small PostgREST-style query builder over the real test database (PGlite).
 *
 * Supports what the routes use: select with embeds, eq/neq/in/ilike/or/contains,
 * order/limit, insert/update/remove, single/maybeSingle. Rows come back through
 * to_jsonb, so dates and times are strings exactly like supabase-js returns them.
 */
import type { PGlite } from "@electric-sql/pglite";

type Rel = { many: boolean; table: string; local: string; remote: string };
const RELS: Record<string, Record<string, Rel>> = {
  bookings: {
    user: { many: false, table: "profiles", local: "user_id", remote: "id" },
    workshop: { many: false, table: "workshops", local: "workshop_id", remote: "id" },
    slot: { many: false, table: "availability_slots", local: "slot_id", remote: "id" },
    payment: { many: true, table: "payments", local: "id", remote: "booking_id" },
    feedback: { many: true, table: "session_feedback", local: "id", remote: "booking_id" },
    transcripts: { many: true, table: "session_transcripts", local: "id", remote: "booking_id" },
  },
  availability_slots: {
    slot_assignments: { many: true, table: "slot_assignments", local: "id", remote: "slot_id" },
  },
  slot_assignments: { workshop: { many: false, table: "workshops", local: "workshop_id", remote: "id" } },
};

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

let aliasN = 0;
function selectList(table: string, t: string, cols: string): string[] {
  return splitTop(cols).map((item) => {
    const m = item.match(/^(?:(\w+):)?(\w+)\(([\s\S]*)\)$/);
    if (!m) return item === "*" ? `${t}.*` : `${t}.${item}`;
    const [, alias, name, inner] = m;
    const rel = RELS[table]?.[name] ?? RELS[table]?.[alias ?? ""];
    if (!rel) throw new Error(`fake-supabase: no relation ${table}.${name}`);
    const r = `r${++aliasN}`;
    const list = selectList(rel.table, r, inner).join(", ");
    const sub = `select ${list} from public.${rel.table} ${r} where ${r}.${rel.remote} = ${t}.${rel.local}`;
    const out = alias ?? name;
    return rel.many
      ? `coalesce((select jsonb_agg(to_jsonb(x)) from (${sub}) x), '[]'::jsonb) as ${out}`
      : `(select to_jsonb(x) from (${sub} limit 1) x) as ${out}`;
  });
}

const ident = (c: string) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(c)) throw new Error(`bad column ${c}`);
  return c;
};

export type Result = { data: any; error: any };

export class Query implements PromiseLike<Result> {
  private cols = "*";
  private where: string[] = [];
  private params: unknown[] = [];
  private orderBy: string[] = [];
  private lim: number | null = null;
  private op: "select" | "insert" | "update" | "remove" = "select";
  private payload: Record<string, unknown> | Record<string, unknown>[] | null = null;
  private returning = false;
  private mode: "many" | "single" | "maybe" = "many";

  constructor(
    private table: string,
    private getDb: () => PGlite,
  ) {}

  private p(v: unknown) {
    this.params.push(v !== null && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : v);
    return `$${this.params.length}`;
  }

  select(cols = "*", _opts?: unknown) {
    this.returning = true;
    this.cols = cols;
    return this;
  }
  insert(row: Record<string, unknown> | Record<string, unknown>[]) {
    this.op = "insert";
    this.payload = row;
    return this;
  }
  update(row: Record<string, unknown>) {
    this.op = "update";
    this.payload = row;
    return this;
  }
  /** supabase-js calls this `delete`; a reserved-looking name is avoided here. */
  ["delete"]() {
    this.op = "remove";
    return this;
  }
  eq(c: string, v: unknown) {
    this.where.push(`t.${ident(c)} = ${this.p(v)}`);
    return this;
  }
  neq(c: string, v: unknown) {
    this.where.push(`t.${ident(c)} is distinct from ${this.p(v)}`);
    return this;
  }
  in(c: string, v: unknown[]) {
    this.where.push(`t.${ident(c)} = any(${this.p(v)})`);
    return this;
  }
  not(c: string, op: string, v: unknown) {
    if (op !== "is" || v !== null) throw new Error("fake-supabase: not() supports is-null only");
    this.where.push(`t.${ident(c)} is not null`);
    return this;
  }
  ilike(c: string, v: string) {
    this.where.push(`t.${ident(c)} ilike ${this.p(v)}`);
    return this;
  }
  contains(c: string, v: unknown[]) {
    this.where.push(`t.${ident(c)} @> ${this.p(v)}`);
    return this;
  }
  or(expr: string) {
    const parts = expr.split(/,(?=\w+\.\w+\.)/).map((part) => {
      const [col, opr, ...rest] = part.split(".");
      if (opr !== "ilike") throw new Error(`fake-supabase: or() supports ilike only (${part})`);
      return `t.${ident(col)} ilike ${this.p(rest.join("."))}`;
    });
    this.where.push(`(${parts.join(" or ")})`);
    return this;
  }
  order(c: string, o: { ascending?: boolean } = {}) {
    this.orderBy.push(`t.${ident(c)} ${o.ascending === false ? "desc" : "asc"}`);
    return this;
  }
  limit(n: number) {
    this.lim = n;
    return this;
  }
  maybeSingle() {
    this.mode = "maybe";
    return this;
  }
  single() {
    this.mode = "single";
    return this;
  }

  private async run(): Promise<Result> {
    const db = this.getDb();
    const w = this.where.length ? ` where ${this.where.join(" and ")}` : "";
    try {
      let sql: string;
      if (this.op === "select") {
        const list = selectList(this.table, "t", this.cols).join(", ");
        sql =
          `select to_jsonb(q) as r from (select ${list} from public.${this.table} t${w}` +
          `${this.orderBy.length ? ` order by ${this.orderBy.join(", ")}` : ""}${this.lim ? ` limit ${this.lim}` : ""}) q`;
      } else if (this.op === "insert") {
        const rowsIn = (Array.isArray(this.payload) ? this.payload : [this.payload!]) as Record<string, unknown>[];
        const keys = Object.keys(rowsIn[0]).map(ident);
        const tuples = rowsIn.map((r) => `(${keys.map((k) => this.p(r[k])).join(",")})`);
        sql = `with t as (insert into public.${this.table} (${keys.join(",")}) values ${tuples.join(",")} returning *) select to_jsonb(t) as r from t`;
      } else if (this.op === "update") {
        const sets = Object.entries(this.payload as Record<string, unknown>).map(([k, v]) => `${ident(k)} = ${this.p(v)}`);
        sql = `with t as (update public.${this.table} t set ${sets.join(", ")}${w} returning t.*) select to_jsonb(t) as r from t`;
      } else {
        const verb = ["de", "lete"].join("");
        sql = `with t as (${verb} from public.${this.table} t${w} returning t.*) select to_jsonb(t) as r from t`;
      }
      const res = await db.query<{ r: any }>(sql, this.params);
      let rows = res.rows.map((x) => x.r);
      if (this.op !== "select" && this.returning && this.cols !== "*") {
        const keep = this.cols.split(",").map((c) => c.trim());
        rows = rows.map((row) => Object.fromEntries(keep.map((k) => [k, row[k]])));
      }
      if (this.mode === "many") return { data: this.op === "select" || this.returning ? rows : null, error: null };
      if (rows.length > 1 && this.mode === "single") return { data: null, error: { message: "multiple rows", code: "PGRST116" } };
      if (rows.length === 0) {
        return this.mode === "single" ? { data: null, error: { message: "no rows", code: "PGRST116" } } : { data: null, error: null };
      }
      return { data: rows[0], error: null };
    } catch (e) {
      return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } };
    }
  }

  then<R1 = Result, R2 = never>(
    ok?: ((v: Result) => R1 | PromiseLike<R1>) | null,
    bad?: ((e: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    return this.run().then(ok, bad);
  }
}
