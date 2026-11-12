-- ============================================================================
-- 1. One client per slot, for every offering.
-- 2. Continuation sessions: a client who bought the full workshop books the
--    remaining sessions without paying or uploading a receipt again.
-- ----------------------------------------------------------------------------
-- Safe to re-run (idempotent). Run AFTER slot_commitment_migration.sql and
-- provisional_hold_migration.sql.
-- ============================================================================

-- ── 1. Exclusive slots ─────────────────────────────────────────────────────
-- "group" used to seat 8, so two clients could book the same workshop slot.
-- Windows nobody has taken go back to one seat. Windows that ALREADY hold more
-- than one booking keep their seats (capacity = what's booked) so existing
-- clients are not bumped; the coach has to settle those by hand.
update public.availability_slots
   set base_capacity = 1,
       capacity = greatest(1, booked_count)
 where capacity > 1 or base_capacity > 1;

-- ── 2. Continuations ───────────────────────────────────────────────────────
alter table public.bookings
  add column if not exists parent_booking_id uuid references public.bookings(id) on delete set null;
alter table public.bookings
  add column if not exists is_continuation boolean not null default false;

create index if not exists idx_bookings_parent
  on public.bookings (parent_booking_id)
  where parent_booking_id is not null;

-- A continuation is paid for by its parent, so it may be confirmed without a
-- receipt of its own, but only when that parent is itself confirmed.
create or replace function public.enforce_receipt_before_confirm()
returns trigger
language plpgsql
as $$
begin
  if new.status = 'confirmed' and coalesce(old.status, '') is distinct from 'confirmed' then
    if new.is_continuation then
      if not exists (
        select 1 from public.bookings parent
         where parent.id = new.parent_booking_id
           and parent.status in ('confirmed', 'attended', 'completed')
      ) then
        raise exception
          'Cannot confirm continuation %: its parent booking is not confirmed', new.id
          using errcode = 'check_violation';
      end if;
      return new;
    end if;

    if not exists (
      select 1
      from public.payments p
      where p.booking_id = new.id
        and p.status = 'paid'
        and (p.method = 'paymob' or p.proof_url is not null)
    ) then
      raise exception
        'Cannot confirm booking %: its payment receipt has not been confirmed', new.id
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

-- ── 3. Continuation sessions, as functions ─────────────────────────────────
-- A client who bought the full workshop (the "group" offering) paid once for
-- every session in it. Session 1 carries the receipt; sessions 2..N are
-- "continuations" of it: the client picks a time and nothing else.

-- How many sessions the workshop has (its outline).
create or replace function public.workshop_session_total(p_workshop uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select greatest(
           case when jsonb_typeof(outline_en) = 'array' then jsonb_array_length(outline_en) else 0 end,
           case when jsonb_typeof(outline_ar) = 'array' then jsonb_array_length(outline_ar) else 0 end
         )
    from public.workshops
   where id = p_workshop;
$$;

-- Where a client stands in a workshop they paid for: the counter the UI shows.
-- eligible           → they can book another session without paying
-- bundle_complete    → they have booked every session
-- awaiting_approval  → paid, receipt in, waiting for the coach to confirm
-- sessions           → the sessions booked so far, numbered in time order
create or replace function public.continuation_status(p_user uuid, p_workshop uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_total    integer := coalesce(public.workshop_session_total(p_workshop), 0);
  r          record;
  v_parent   uuid;
  v_shown    uuid;
  v_used     integer := 0;
  v_complete boolean := false;
  v_wait     boolean := false;
  v_sessions jsonb := '[]'::jsonb;
begin
  if v_total >= 2 then
    for r in
      select b.id,
             1 + (select count(*) from public.bookings c
                   where c.parent_booking_id = b.id and c.status <> 'cancelled') as used
        from public.bookings b
       where b.user_id = p_user
         and b.workshop_id = p_workshop
         and b.offering_type = 'group'
         and not coalesce(b.is_continuation, false)
         and b.status in ('confirmed', 'attended', 'completed')
       order by b.created_at
    loop
      v_shown := coalesce(v_shown, r.id);
      if r.used < v_total then
        v_parent := r.id;
        v_used := r.used;
        v_shown := r.id;
        exit;
      else
        v_complete := true;
        v_shown := r.id;
      end if;
    end loop;

    if v_parent is not null then v_complete := false; end if;

    v_wait := v_parent is null and not v_complete and exists (
      select 1 from public.bookings b
       where b.user_id = p_user
         and b.workshop_id = p_workshop
         and b.offering_type = 'group'
         and not coalesce(b.is_continuation, false)
         and b.status = 'pending'
         and b.slot_reserved_at is not null
    );
  end if;

  if v_shown is not null then
    select coalesce(jsonb_agg(jsonb_build_object(
             'booking_id', x.id,
             'number',     x.n,
             'status',     x.status,
             'is_parent',  x.id = v_shown,
             'starts_at',  x.starts_at,
             'date',       to_char(x.date, 'YYYY-MM-DD'),
             'start_time', to_char(x.start_time, 'HH24:MI'),
             'end_time',   to_char(x.end_time, 'HH24:MI')
           ) order by x.n), '[]'::jsonb)
      into v_sessions
      from (
        select b.id, b.status, s.date, s.start_time, s.end_time,
               ((s.date + s.start_time) at time zone 'Africa/Cairo') as starts_at,
               row_number() over (order by s.date nulls last, s.start_time nulls last, b.created_at) as n
          from public.bookings b
          left join public.availability_slots s on s.id = b.slot_id
         where (b.id = v_shown or b.parent_booking_id = v_shown)
           and b.status <> 'cancelled'
      ) x;
  end if;

  return jsonb_build_object(
    'eligible',          v_parent is not null,
    'parent_id',         v_parent,
    'total',             v_total,
    'used',              case when v_parent is not null then v_used
                              else jsonb_array_length(v_sessions) end,
    'next_number',       case when v_parent is not null then v_used + 1 else null end,
    'bundle_complete',   v_complete,
    'awaiting_approval', v_wait,
    'sessions',          v_sessions
  );
end;
$$;

-- Book the next session of a workshop the client already paid for. One atomic
-- step: check what they have left, take the window, confirm. No payment row.
-- Returns {code, booking_id, number, total}
--   code: ok | not_eligible | unavailable | not_offered | slot_taken | error
create or replace function public.book_continuation(
  p_user     uuid,
  p_slot     uuid,
  p_workshop uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  st        jsonb;
  v_parent  uuid;
  v_total   integer;
  new_s     public.availability_slots%rowtype;
  v_booking uuid;
  v_res     text;
  v_start   timestamptz;
  v_number  integer;
begin
  -- Two tabs booking at once must not take more sessions than the workshop has.
  perform pg_advisory_xact_lock(hashtext('continuation:' || p_user::text));

  st := public.continuation_status(p_user, p_workshop);
  if not (st ->> 'eligible')::boolean then
    return jsonb_build_object('code', 'not_eligible');
  end if;
  v_parent := (st ->> 'parent_id')::uuid;
  v_total := (st ->> 'total')::integer;

  select * into new_s from public.availability_slots where id = p_slot;
  if not found
     or new_s.status <> 'published'
     or new_s.is_day_block
     or coalesce(new_s.admin_marked_status, 'available') <> 'available'
     or ((new_s.date + new_s.start_time) at time zone 'Africa/Cairo') <= now() then
    return jsonb_build_object('code', 'unavailable');
  end if;

  if not exists (
    select 1 from public.slot_assignments a
     where a.slot_id = p_slot
       and a.offering_type = 'group'
       and a.workshop_id is not distinct from p_workshop
  ) then
    return jsonb_build_object('code', 'not_offered');
  end if;

  v_start := (new_s.date + new_s.start_time) at time zone 'Africa/Cairo';

  begin
    insert into public.bookings
      (user_id, slot_id, workshop_id, offering_type, seats, offering_capacity,
       status, is_continuation, parent_booking_id, scheduled_at)
    values
      (p_user, p_slot, p_workshop, 'group', 1, 1,
       'pending', true, v_parent, v_start)
    returning id into v_booking;

    v_res := public.reserve_slot_for_booking(v_booking, null);
    if v_res not in ('reserved', 'already') then
      raise exception 'reserve:%', v_res;
    end if;

    update public.bookings set status = 'confirmed' where id = v_booking;
  exception when others then
    return jsonb_build_object(
      'code', case when sqlerrm like 'reserve:%' then 'slot_taken' else 'error' end,
      'detail', sqlerrm
    );
  end;

  -- Which session this is in time order (it can land before an earlier-booked one).
  select (x.elem ->> 'number')::integer into v_number
    from jsonb_array_elements(public.continuation_status(p_user, p_workshop) -> 'sessions') as x(elem)
   where (x.elem ->> 'booking_id')::uuid = v_booking;

  return jsonb_build_object(
    'code', 'ok',
    'booking_id', v_booking,
    'number', coalesce(v_number, (st ->> 'next_number')::integer),
    'total', v_total
  );
end;
$$;

revoke all on function public.workshop_session_total(uuid) from public;
revoke all on function public.continuation_status(uuid, uuid) from public;
revoke all on function public.book_continuation(uuid, uuid, uuid) from public;
grant execute on function public.workshop_session_total(uuid) to service_role;
grant execute on function public.continuation_status(uuid, uuid) to service_role;
grant execute on function public.book_continuation(uuid, uuid, uuid) to service_role;
