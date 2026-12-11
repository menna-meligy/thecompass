/**
 * A real Postgres (PGlite) with the Supabase bits the migrations lean on, and
 * the project's actual migration files applied in production order.
 *
 * Nothing here mocks the rules: the functions under test are the ones that ship.
 */
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const SUPABASE_DIR = path.resolve(__dirname, "../../supabase");

/** Just enough of the production schema for the migrations to run. */
const BASE_SCHEMA = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

create table public.profiles (
  id uuid primary key, email text, full_name text, role text not null default 'user');
create table public.workshops (
  id uuid primary key default gen_random_uuid(), title_ar text, title_en text,
  outline_en jsonb default '[]'::jsonb, outline_ar jsonb default '[]'::jsonb);
create table public.availability_slots (
  id uuid primary key default gen_random_uuid(), date date not null, start_time time not null, end_time time not null,
  capacity int not null default 1, base_capacity int not null default 1, booked_count int not null default 0,
  status text not null default 'published', admin_marked_status text default 'available',
  is_day_block boolean not null default false, committed_offering_type text, committed_workshop_id uuid,
  updated_at timestamptz);
create table public.slot_assignments (
  slot_id uuid references public.availability_slots(id) on delete cascade, offering_type text, workshop_id uuid);
create table public.bookings (
  id uuid primary key default gen_random_uuid(), user_id uuid not null, slot_id uuid, workshop_id uuid,
  offering_type text, seats int default 1, offering_capacity int not null default 1, status text not null default 'pending',
  slot_reserved_at timestamptz, scheduled_at timestamptz, payment_deadline timestamptz,
  created_at timestamptz not null default now());
create table public.payments (
  id uuid primary key default gen_random_uuid(), booking_id uuid, status text, method text, proof_url text,
  admin_approved boolean default false, receipt_validation_status text,
  admin_approval_notes_ar text, admin_approval_notes_en text, created_at timestamptz not null default now());
grant usage on schema public, auth to authenticated, anon;
`;

/** Applied in the same order as production. */
const MIGRATIONS = [
  "receipt_confirm_guard.sql",
  "provisional_hold_migration.sql",
  "exclusive_slots_and_continuation_migration.sql",
  "booking_changes_migration.sql",
  "session_records_migration.sql",
  "platform_features_migration.sql",
];

export async function createDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(BASE_SCHEMA);
  for (const file of MIGRATIONS) {
    await db.exec(fs.readFileSync(path.join(SUPABASE_DIR, file), "utf8"));
  }
  await db.exec("grant select on all tables in schema public to authenticated;");
  return db;
}

export const id = () => randomUUID();

// ── time helpers: slots are placed by real instants, in Cairo wall-clock ─────
const cairo = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** Cairo date/time for an instant, snapped to the minute. */
export function cairoParts(at: Date) {
  const p = Object.fromEntries(cairo.formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:00` };
}

/** An instant `minutes` from now, snapped UP to a whole minute so it stays in the future. */
export function inMinutes(minutes: number): Date {
  return new Date(Math.ceil((Date.now() + minutes * 60_000) / 60_000) * 60_000);
}
export const inHours = (h: number) => inMinutes(h * 60);
export const inDays = (d: number) => inMinutes(d * 24 * 60);

export class World {
  constructor(public db: PGlite) {}

  async q<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params)).rows;
  }
  async one<T = any>(sql: string, params: unknown[] = []): Promise<T> {
    return (await this.q<T>(sql, params))[0];
  }
  /** Call a function and return its single scalar result. */
  async fn<T = any>(call: string, params: unknown[] = []): Promise<T> {
    const row = await this.one(`select ${call} as r`, params);
    return row.r as T;
  }

  async user(role: "user" | "admin" | "mentor" = "user", name?: string) {
    const uid = id();
    await this.q(`insert into profiles(id,email,full_name,role) values($1,$2,$3,$4)`, [
      uid, `${uid.slice(0, 8)}@test.dev`, name ?? `${role}-${uid.slice(0, 4)}`, role]);
    return uid;
  }

  async workshop(sessions = 4) {
    const wid = id();
    const outline = JSON.stringify(Array.from({ length: sessions }, (_, i) => ({ session: i + 1, title: `S${i + 1}` })));
    await this.q(`insert into workshops(id,title_ar,title_en,outline_en,outline_ar) values($1,'ورشة','Workshop',$2::jsonb,$2::jsonb)`, [wid, outline]);
    return wid;
  }

  /** A published, open slot starting at `at`, offered for the given offerings. */
  async slot(at: Date, offers: Array<[string, string | null]> = [], extra: Record<string, unknown> = {}) {
    const { date, time } = cairoParts(at);
    const sid = id();
    await this.q(
      `insert into availability_slots(id,date,start_time,end_time) values($1,$2,$3::time,($3::time + interval '1 hour'))`,
      [sid, date, time]);
    for (const [type, w] of offers) await this.q(`insert into slot_assignments values($1,$2,$3)`, [sid, type, w]);
    for (const [k, v] of Object.entries(extra)) await this.q(`update availability_slots set ${k}=$1 where id=$2`, [v, sid]);
    return sid;
  }

  /**
   * A booking that holds its slot, the way production leaves one after the
   * receipt is accepted. Pass status 'confirmed' to also pass the receipt guard.
   */
  async booking(user: string, slot: string, opts: {
    type?: "career" | "individual" | "group"; workshop?: string | null; status?: string;
    continuation?: boolean; parent?: string | null; paid?: boolean;
  } = {}) {
    const type = opts.type ?? "individual";
    const bid = id();
    await this.q(
      `insert into bookings(id,user_id,slot_id,workshop_id,offering_type,status,offering_capacity,is_continuation,parent_booking_id)
       values($1,$2,$3,$4,$5,'pending',1,$6,$7)`,
      [bid, user, slot, opts.workshop ?? null, type, opts.continuation ?? false, opts.parent ?? null]);
    const res = await this.fn<string>(`reserve_slot_for_booking($1, null)`, [bid]);
    if (res !== "reserved") throw new Error(`test setup: reserve gave ${res}`);
    const status = opts.status ?? "confirmed";
    if (status === "confirmed" || status === "attended" || status === "completed") {
      if (!opts.continuation && opts.paid !== false) {
        await this.q(`insert into payments(booking_id,status,method,proof_url) values($1,'paid','instapay','r.png')`, [bid]);
      }
      await this.q(`update bookings set status='confirmed' where id=$1`, [bid]);
      if (status !== "confirmed") await this.q(`update bookings set status=$2 where id=$1`, [bid, status]);
    }
    return bid;
  }

  slotRow = (sid: string) =>
    this.one<{ booked_count: number; capacity: number; committed_offering_type: string | null }>(
      `select booked_count, capacity, committed_offering_type from availability_slots where id=$1`, [sid]);

  /** Invariants that must hold after ANY sequence of operations. */
  async assertConsistent() {
    const over = await this.one(`select count(*)::int c from availability_slots where booked_count > capacity`);
    if (over.c) throw new Error("a slot is overbooked");
    const drift = await this.q(
      `select s.id from availability_slots s where s.booked_count <>
         (select coalesce(sum(seats),0) from bookings b
           where b.slot_id=s.id and b.slot_reserved_at is not null and b.status<>'cancelled')`);
    if (drift.length) throw new Error(`booked_count drifted on ${drift.length} slot(s)`);
    const dup = await this.q(
      `select slot_id from bookings where status<>'cancelled' and slot_reserved_at is not null and slot_id is not null
        group by slot_id having count(*) > 1`);
    if (dup.length) throw new Error("two live bookings hold one slot");
  }

  /** Run `fn` as a Supabase `authenticated` user, so RLS applies. */
  async asUser<T>(uid: string, fn: () => Promise<T>): Promise<T> {
    await this.db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${uid}', false);`);
    try {
      return await fn();
    } finally {
      await this.db.exec(`reset role; select set_config('request.jwt.claim.sub','', false);`);
    }
  }
}

export async function createWorld() {
  return new World(await createDb());
}
