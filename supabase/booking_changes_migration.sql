-- ============================================================================
-- Editing and cancelling an appointment.
-- ----------------------------------------------------------------------------
--   • A mentor can move or cancel any live booking at any time, to any open
--     window. Never limited, never counted against the client.
--   • A client can move or cancel their own sessions at most 3 times in total
--     (edit and cancel counted together), ONLY while the session is still more
--     than 24 hours away, and only onto a window the coach opened for what
--     they booked.
--
-- Everything happens inside functions so the limit, the notice period, the old
-- slot, the new slot and the audit row can't drift apart, even with two tabs
-- racing. The API routes only authenticate and send mail.
--
-- Run AFTER provisional_hold_migration.sql and
-- exclusive_slots_and_continuation_migration.sql. Safe to re-run.
-- ============================================================================

-- A change re-arms the reminders for the new time and a cancel stamps the
-- booking, so these columns must exist whatever order the older migrations ran in.
alter table public.bookings
  add column if not exists reminder_1d_sent_at timestamptz,
  add column if not exists reminder_1h_sent_at timestamptz,
  add column if not exists payment_cancelled_at timestamptz;

create table if not exists public.booking_changes (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  user_id       uuid not null,
  actor_id      uuid,
  actor_role    text not null check (actor_role in ('client', 'mentor')),
  kind          text not null check (kind in ('reschedule', 'cancel')),
  from_slot_id  uuid,
  to_slot_id    uuid,
  created_at    timestamptz not null default now()
);

create index if not exists idx_booking_changes_user
  on public.booking_changes (user_id, actor_role);

-- Only the service role (our API routes) touches it; nobody reads it from the browser.
alter table public.booking_changes enable row level security;

-- ── small readers the API uses (so routes need no table queries) ───────────
create or replace function public.client_changes_used(p_user uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::integer
    from public.booking_changes
   where user_id = p_user and actor_role = 'client';
$$;

-- The instant a slot starts, in real time (Cairo wall clock, DST-aware).
create or replace function public.slot_starts_at(p_slot uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select ((date + start_time) at time zone 'Africa/Cairo')
    from public.availability_slots
   where id = p_slot;
$$;

-- Everything a confirmation mail about a booking needs, in one read.
create or replace function public.booking_change_context(p_booking uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
           'booking_id',      b.id,
           'user_id',         b.user_id,
           'status',          b.status,
           'slot_id',         b.slot_id,
           'starts_at',       public.slot_starts_at(b.slot_id),
           'offering_type',   b.offering_type,
           'workshop_id',     b.workshop_id,
           'is_continuation', coalesce(b.is_continuation, false),
           'email',           p.email,
           'full_name',       p.full_name,
           'title_ar',        w.title_ar,
           'title_en',        w.title_en
         )
    from public.bookings b
    left join public.profiles p on p.id = b.user_id
    left join public.workshops w on w.id = b.workshop_id
   where b.id = p_booking;
$$;

-- ── move a booking to another window ───────────────────────────────────────
-- Returns: ok | no_booking | not_editable | forbidden | session_started
--          | too_late | limit_reached | same_slot | unavailable
--          | not_offered | slot_taken
create or replace function public.reschedule_booking(
  p_booking   uuid,
  p_new_slot  uuid,
  p_actor     uuid,
  p_is_mentor boolean default false,
  p_limit     integer default 3
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  b        public.bookings%rowtype;
  new_s    public.availability_slots%rowtype;
  v_res    text;
  v_old    timestamptz;
  v_start  timestamptz;
begin
  select * into b from public.bookings where id = p_booking for update;
  if not found then return 'no_booking'; end if;

  -- One client's changes are counted under one lock, whichever booking they touch.
  perform pg_advisory_xact_lock(hashtext(b.user_id::text));

  if not p_is_mentor and b.user_id is distinct from p_actor then return 'forbidden'; end if;

  -- Live bookings only: confirmed, or waiting on the coach with a permanent hold.
  if not (b.status = 'confirmed'
          or (b.status = 'pending' and b.slot_reserved_at is not null and b.hold_expires_at is null)) then
    return 'not_editable';
  end if;

  -- A client needs more than 24 hours' notice. The coach is never held to it.
  if not p_is_mentor and b.slot_id is not null then
    v_old := public.slot_starts_at(b.slot_id);
    if v_old <= now() then return 'session_started'; end if;
    if v_old < now() + interval '24 hours' then return 'too_late'; end if;
  end if;

  if p_new_slot is not distinct from b.slot_id then return 'same_slot'; end if;

  if not p_is_mentor
     and public.client_changes_used(b.user_id) >= p_limit then
    return 'limit_reached';
  end if;

  select * into new_s from public.availability_slots where id = p_new_slot;
  if not found
     or new_s.status <> 'published'
     or new_s.is_day_block
     or coalesce(new_s.admin_marked_status, 'available') <> 'available'
     or ((new_s.date + new_s.start_time) at time zone 'Africa/Cairo') <= now() then
    return 'unavailable';
  end if;

  -- A client may only land on a window the coach opened for what they booked.
  if not p_is_mentor and not exists (
    select 1 from public.slot_assignments a
     where a.slot_id = p_new_slot
       and a.offering_type = b.offering_type
       and a.workshop_id is not distinct from b.workshop_id
  ) then
    return 'not_offered';
  end if;

  v_start := (new_s.date + new_s.start_time) at time zone 'Africa/Cairo';

  -- Give back the old window and take the new one, or change nothing at all.
  begin
    if b.slot_reserved_at is not null then
      perform public.release_slot_for_booking(p_booking);
    end if;

    update public.bookings
       set slot_id = p_new_slot,
           scheduled_at = v_start,
           reminder_1d_sent_at = null,
           reminder_1h_sent_at = null
     where id = p_booking;

    v_res := public.reserve_slot_for_booking(p_booking, null);
    if v_res not in ('reserved', 'already') then
      raise exception 'reserve:%', v_res;
    end if;
  exception when others then
    -- The block above is rolled back as a unit: the booking keeps its old slot.
    return 'slot_taken';
  end;

  insert into public.booking_changes (booking_id, user_id, actor_id, actor_role, kind, from_slot_id, to_slot_id)
  values (p_booking, b.user_id, p_actor, case when p_is_mentor then 'mentor' else 'client' end,
          'reschedule', b.slot_id, p_new_slot);

  return 'ok';
end;
$$;

-- ── a client cancels their own session ─────────────────────────────────────
-- Returns: ok | no_booking | not_editable | forbidden | bundle_parent
--          | session_started | too_late | limit_reached
create or replace function public.client_cancel_booking(
  p_booking uuid,
  p_actor   uuid,
  p_limit   integer default 3
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  b     public.bookings%rowtype;
  v_old timestamptz;
begin
  select * into b from public.bookings where id = p_booking for update;
  if not found then return 'no_booking'; end if;

  perform pg_advisory_xact_lock(hashtext(b.user_id::text));

  if b.user_id is distinct from p_actor then return 'forbidden'; end if;

  if not (b.status = 'confirmed'
          or (b.status = 'pending' and b.slot_reserved_at is not null and b.hold_expires_at is null)) then
    return 'not_editable';
  end if;

  -- The paid booking of a full workshop carries every session in it. Cancelling
  -- it would forfeit what the client paid for, so only the coach can do that
  -- (and settle the refund). Moving it to another time is fine.
  if b.offering_type = 'group' and not coalesce(b.is_continuation, false) then
    return 'bundle_parent';
  end if;

  if b.slot_id is not null then
    v_old := public.slot_starts_at(b.slot_id);
    if v_old <= now() then return 'session_started'; end if;
    if v_old < now() + interval '24 hours' then return 'too_late'; end if;
  end if;

  if public.client_changes_used(b.user_id) >= p_limit then return 'limit_reached'; end if;

  if b.slot_reserved_at is not null then
    perform public.release_slot_for_booking(p_booking);
  end if;

  update public.bookings
     set status = 'cancelled', payment_cancelled_at = now()
   where id = p_booking;

  insert into public.booking_changes (booking_id, user_id, actor_id, actor_role, kind, from_slot_id)
  values (p_booking, b.user_id, p_actor, 'client', 'cancel', b.slot_id);

  return 'ok';
end;
$$;

-- ── the mentor cancels / rejects a booking ─────────────────────────────────
-- p_action 'cancel'  → the coach cancels a booking
--          'reject'  → the coach refuses the receipt
-- Frees the slot, settles the payment row and leaves an audit row, atomically.
-- Returns: ok | no_booking | already_cancelled | not_editable
create or replace function public.mentor_cancel_booking(
  p_booking uuid,
  p_actor   uuid,
  p_action  text default 'cancel',
  p_notes   text default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  b   public.bookings%rowtype;
  pay uuid;
begin
  select * into b from public.bookings where id = p_booking for update;
  if not found then return 'no_booking'; end if;
  if b.status = 'cancelled' then return 'already_cancelled'; end if;
  if b.status in ('attended', 'completed') then return 'not_editable'; end if;

  select id into pay
    from public.payments
   where booking_id = p_booking
   order by created_at desc
   limit 1;

  if pay is not null then
    update public.payments
       set status = 'failed',
           admin_approved = false,
           receipt_validation_status = case when p_action = 'reject' then 'rejected' else 'cancelled' end,
           admin_approval_notes_ar = coalesce(p_notes, admin_approval_notes_ar),
           admin_approval_notes_en = coalesce(p_notes, admin_approval_notes_en)
     where id = pay;
  end if;

  if b.slot_reserved_at is not null then
    perform public.release_slot_for_booking(p_booking);
  end if;

  update public.bookings
     set status = 'cancelled', payment_cancelled_at = now()
   where id = p_booking;

  insert into public.booking_changes (booking_id, user_id, actor_id, actor_role, kind, from_slot_id)
  values (p_booking, b.user_id, p_actor, 'mentor', 'cancel', b.slot_id);

  return 'ok';
end;
$$;

revoke all on function public.client_changes_used(uuid) from public;
revoke all on function public.slot_starts_at(uuid) from public;
revoke all on function public.booking_change_context(uuid) from public;
revoke all on function public.reschedule_booking(uuid, uuid, uuid, boolean, integer) from public;
revoke all on function public.client_cancel_booking(uuid, uuid, integer) from public;
revoke all on function public.mentor_cancel_booking(uuid, uuid, text, text) from public;
grant execute on function public.client_changes_used(uuid) to service_role;
grant execute on function public.slot_starts_at(uuid) to service_role;
grant execute on function public.booking_change_context(uuid) to service_role;
grant execute on function public.reschedule_booking(uuid, uuid, uuid, boolean, integer) to service_role;
grant execute on function public.client_cancel_booking(uuid, uuid, integer) to service_role;
grant execute on function public.mentor_cancel_booking(uuid, uuid, text, text) to service_role;
