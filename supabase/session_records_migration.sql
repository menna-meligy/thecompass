-- ============================================================================
-- The session record: notes, summaries, assignments and files, per session.
-- ----------------------------------------------------------------------------
-- Every confirmed session has ONE record that the client and the mentor share.
-- It replaces the unfinished "session_attachments" idea with a structure:
--
--   summary     the mentor's write-up of the session            (one per session)
--   assignment  something for the client to do, optional due    (many)
--   note        a free note from either side                    (many)
--   reply       an answer inside any of the above               (one level deep)
--
-- Any entry can carry files. A client "submits" an assignment by replying to it
-- (text, files, or both); the mentor answers the same way. Nothing here is a
-- second copy of anything: it is one table of entries and one of files.
--
-- Visibility: the mentor sees everything. The client sees only what has been
-- published. A mentor's summary/assignment can be saved as a draft first.
--
-- All writes go through the functions below (service role only), which is where
-- the rules live. RLS stays on as a backstop for direct reads.
--
-- Run AFTER booking_changes_migration.sql. Safe to re-run.
-- ============================================================================

create table if not exists public.session_entries (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  author_id     uuid not null references public.profiles(id) on delete cascade,
  author_role   text not null check (author_role in ('mentor', 'mentee')),
  kind          text not null check (kind in ('summary', 'assignment', 'note', 'reply')),
  body          text not null default '',
  due_date      date,
  parent_id     uuid references public.session_entries(id) on delete cascade,
  published_at  timestamptz,
  edited_at     timestamptz,
  created_at    timestamptz not null default now(),
  constraint session_entries_reply_has_parent check ((kind = 'reply') = (parent_id is not null)),
  constraint session_entries_due_only_assignment check (due_date is null or kind = 'assignment'),
  constraint session_entries_mentor_kinds check (author_role = 'mentor' or kind in ('note', 'reply')),
  constraint session_entries_body_len check (char_length(body) <= 5000)
);

-- One summary per session, enforced even if two requests race.
create unique index if not exists session_entries_one_summary
  on public.session_entries (booking_id) where kind = 'summary';
create index if not exists idx_session_entries_booking
  on public.session_entries (booking_id, created_at);
create index if not exists idx_session_entries_parent
  on public.session_entries (parent_id) where parent_id is not null;

create table if not exists public.session_entry_files (
  id            uuid primary key default gen_random_uuid(),
  entry_id      uuid not null references public.session_entries(id) on delete cascade,
  path          text not null,
  name          text not null,
  content_type  text,
  size_bytes    bigint,
  created_at    timestamptz not null default now()
);
create index if not exists idx_session_entry_files_entry
  on public.session_entry_files (entry_id);

alter table public.session_entries enable row level security;
alter table public.session_entry_files enable row level security;

-- Direct reads only: a client sees published entries of their own sessions, an
-- admin sees all. There are deliberately NO insert/update/delete policies.
drop policy if exists session_entries_owner_read on public.session_entries;
create policy session_entries_owner_read on public.session_entries
  for select using (
    published_at is not null
    and exists (select 1 from public.bookings b where b.id = booking_id and b.user_id = auth.uid())
  );
drop policy if exists session_entries_admin_read on public.session_entries;
create policy session_entries_admin_read on public.session_entries
  for select using (
    exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin')
  );

drop policy if exists session_entry_files_owner_read on public.session_entry_files;
create policy session_entry_files_owner_read on public.session_entry_files
  for select using (
    exists (
      select 1 from public.session_entries e
        join public.bookings b on b.id = e.booking_id
       where e.id = entry_id and e.published_at is not null and b.user_id = auth.uid()
    )
  );
drop policy if exists session_entry_files_admin_read on public.session_entry_files;
create policy session_entry_files_admin_read on public.session_entry_files
  for select using (
    exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin')
  );

-- Private bucket: files are only ever handed out as short-lived signed links.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public)
    values ('session-files', 'session-files', false)
    on conflict (id) do nothing;
  end if;
end $$;

-- btrim only strips spaces; a note of just a newline must count as empty.
create or replace function public.session_trim(p_text text)
returns text
language sql
immutable
as $$
  select regexp_replace(coalesce(p_text, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
$$;

-- ── who may act ────────────────────────────────────────────────────────────
-- 'mentee' must be the client the session belongs to; 'mentor' must be an admin.
create or replace function public.session_actor_ok(p_actor uuid, p_role text, p_owner uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
           when p_role = 'mentee' then p_actor is not null and p_actor = p_owner
           when p_role = 'mentor' then exists (
             select 1 from public.profiles where id = p_actor and role = 'admin')
           else false
         end;
$$;

-- ── add an entry (with its files) ──────────────────────────────────────────
-- Returns {code, id, published}
-- code: ok | bad_request | no_booking | forbidden | booking_not_active
--     | forbidden_kind | empty | too_long | too_many_files | bad_parent
--     | bad_due_date | summary_exists | bad_file
create or replace function public.session_entry_create(
  p_booking uuid,
  p_actor   uuid,
  p_role    text,
  p_kind    text,
  p_body    text    default '',
  p_parent  uuid    default null,
  p_due     date    default null,
  p_publish boolean default true,
  p_files   jsonb   default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  b       public.bookings%rowtype;
  par     public.session_entries%rowtype;
  v_body  text := public.session_trim(p_body);
  v_files integer := case when jsonb_typeof(coalesce(p_files, '[]'::jsonb)) = 'array'
                          then jsonb_array_length(coalesce(p_files, '[]'::jsonb)) else -1 end;
  v_id    uuid;
  v_pub   timestamptz;
  f       jsonb;
begin
  if p_role not in ('mentor', 'mentee')
     or p_kind not in ('summary', 'assignment', 'note', 'reply')
     or v_files < 0 then
    return jsonb_build_object('code', 'bad_request');
  end if;

  select * into b from public.bookings where id = p_booking;
  if not found then return jsonb_build_object('code', 'no_booking'); end if;

  if not public.session_actor_ok(p_actor, p_role, b.user_id) then
    return jsonb_build_object('code', 'forbidden');
  end if;

  -- Only sessions that really exist: confirmed, or already held.
  if b.status not in ('confirmed', 'attended', 'completed') then
    return jsonb_build_object('code', 'booking_not_active');
  end if;

  if p_role = 'mentee' and p_kind not in ('note', 'reply') then
    return jsonb_build_object('code', 'forbidden_kind');
  end if;

  if v_body = '' and v_files = 0 then return jsonb_build_object('code', 'empty'); end if;
  if char_length(v_body) > 5000 then return jsonb_build_object('code', 'too_long'); end if;
  if v_files > 5 then return jsonb_build_object('code', 'too_many_files'); end if;

  if p_kind = 'reply' then
    select * into par from public.session_entries where id = p_parent;
    -- Replies hang off a published, top-level entry of the SAME session.
    if not found or par.booking_id <> p_booking or par.parent_id is not null or par.published_at is null then
      return jsonb_build_object('code', 'bad_parent');
    end if;
  elsif p_parent is not null then
    return jsonb_build_object('code', 'bad_parent');
  end if;

  if p_due is not null
     and (p_kind <> 'assignment' or p_due < (now() at time zone 'Africa/Cairo')::date) then
    return jsonb_build_object('code', 'bad_due_date');
  end if;

  if p_kind = 'summary' and exists (
    select 1 from public.session_entries where booking_id = p_booking and kind = 'summary') then
    return jsonb_build_object('code', 'summary_exists');
  end if;

  for f in select * from jsonb_array_elements(coalesce(p_files, '[]'::jsonb)) loop
    -- Every file must live under THIS session's folder, never someone else's.
    if coalesce(f ->> 'path', '') not like ('sessions/' || p_booking::text || '/%')
       or coalesce(f ->> 'name', '') = '' then
      return jsonb_build_object('code', 'bad_file');
    end if;
  end loop;

  -- Only the mentor's summary/assignment can wait as a draft.
  v_pub := case
             when p_role = 'mentor' and p_kind in ('summary', 'assignment')
                  and not coalesce(p_publish, true) then null
             else now()
           end;

  begin
    insert into public.session_entries
      (booking_id, author_id, author_role, kind, body, due_date, parent_id, published_at)
    values
      (p_booking, p_actor, p_role, p_kind, v_body, p_due, p_parent, v_pub)
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('code', 'summary_exists');
  end;

  for f in select * from jsonb_array_elements(coalesce(p_files, '[]'::jsonb)) loop
    insert into public.session_entry_files (entry_id, path, name, content_type, size_bytes)
    values (v_id, f ->> 'path', f ->> 'name', f ->> 'content_type', nullif(f ->> 'size_bytes', '')::bigint);
  end loop;

  return jsonb_build_object('code', 'ok', 'id', v_id, 'published', v_pub is not null);
end;
$$;

-- ── edit / publish your own entry ──────────────────────────────────────────
-- Returns {code, published_now}
-- code: ok | no_entry | forbidden | booking_not_active | empty | too_long
--     | bad_due_date | cannot_unpublish
create or replace function public.session_entry_update(
  p_entry   uuid,
  p_actor   uuid,
  p_role    text,
  p_body    text    default null,
  p_due     date    default null,
  p_publish boolean default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  e       public.session_entries%rowtype;
  b       public.bookings%rowtype;
  v_body  text;
  v_has   boolean;
  v_pub   boolean := false;
  v_edit  boolean := false;
begin
  select * into e from public.session_entries where id = p_entry for update;
  if not found then return jsonb_build_object('code', 'no_entry'); end if;
  select * into b from public.bookings where id = e.booking_id;

  -- You can only touch what you wrote, in the role you wrote it.
  if e.author_id is distinct from p_actor
     or e.author_role is distinct from p_role
     or not public.session_actor_ok(p_actor, p_role, b.user_id) then
    return jsonb_build_object('code', 'forbidden');
  end if;
  if b.status not in ('confirmed', 'attended', 'completed') then
    return jsonb_build_object('code', 'booking_not_active');
  end if;

  v_has := exists (select 1 from public.session_entry_files where entry_id = p_entry);

  if p_body is not null then
    v_body := public.session_trim(p_body);
    if v_body = '' and not v_has then return jsonb_build_object('code', 'empty'); end if;
    if char_length(v_body) > 5000 then return jsonb_build_object('code', 'too_long'); end if;
    if v_body is distinct from e.body then v_edit := true; end if;
  end if;

  if p_due is not null then
    if e.kind <> 'assignment'
       or (p_due is distinct from e.due_date and p_due < (now() at time zone 'Africa/Cairo')::date) then
      return jsonb_build_object('code', 'bad_due_date');
    end if;
    if p_due is distinct from e.due_date then v_edit := true; end if;
  end if;

  if p_publish is not null then
    if p_publish and e.published_at is null then
      v_pub := true;
    elsif not p_publish and e.published_at is not null then
      -- Once the client may have seen it, it stays published.
      return jsonb_build_object('code', 'cannot_unpublish');
    end if;
  end if;

  update public.session_entries
     set body = coalesce(v_body, body),
         due_date = coalesce(p_due, due_date),
         published_at = case when v_pub then now() else published_at end,
         -- A draft being finished isn't an "edit" the client needs to be told about.
         edited_at = case when v_edit and published_at is not null then now() else edited_at end
   where id = p_entry;

  return jsonb_build_object('code', 'ok', 'published_now', v_pub);
end;
$$;

-- ── delete your own entry ──────────────────────────────────────────────────
-- Returns {code, paths}  paths = storage objects the caller must now remove
-- code: ok | no_entry | forbidden | has_replies
create or replace function public.session_entry_delete(
  p_entry uuid,
  p_actor uuid,
  p_role  text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  e     public.session_entries%rowtype;
  b     public.bookings%rowtype;
  v_paths jsonb;
begin
  select * into e from public.session_entries where id = p_entry for update;
  if not found then return jsonb_build_object('code', 'no_entry'); end if;
  select * into b from public.bookings where id = e.booking_id;

  if e.author_id is distinct from p_actor
     or e.author_role is distinct from p_role
     or not public.session_actor_ok(p_actor, p_role, b.user_id) then
    return jsonb_build_object('code', 'forbidden');
  end if;

  -- Never silently destroy someone else's answer.
  if exists (select 1 from public.session_entries where parent_id = p_entry) then
    return jsonb_build_object('code', 'has_replies');
  end if;

  select coalesce(jsonb_agg(path), '[]'::jsonb) into v_paths
    from public.session_entry_files where entry_id = p_entry;

  delete from public.session_entries where id = p_entry;
  return jsonb_build_object('code', 'ok', 'paths', v_paths);
end;
$$;

-- ── remove one file from your own entry ────────────────────────────────────
-- Returns {code, path}
-- code: ok | no_file | forbidden | empty
create or replace function public.session_file_delete(
  p_file  uuid,
  p_actor uuid,
  p_role  text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  fl public.session_entry_files%rowtype;
  e  public.session_entries%rowtype;
  b  public.bookings%rowtype;
begin
  select * into fl from public.session_entry_files where id = p_file for update;
  if not found then return jsonb_build_object('code', 'no_file'); end if;
  select * into e from public.session_entries where id = fl.entry_id;
  select * into b from public.bookings where id = e.booking_id;

  if e.author_id is distinct from p_actor
     or e.author_role is distinct from p_role
     or not public.session_actor_ok(p_actor, p_role, b.user_id) then
    return jsonb_build_object('code', 'forbidden');
  end if;

  -- An entry with no words and no files would be an empty box.
  if public.session_trim(e.body) = '' and (select count(*) from public.session_entry_files where entry_id = e.id) <= 1 then
    return jsonb_build_object('code', 'empty');
  end if;

  delete from public.session_entry_files where id = p_file;
  return jsonb_build_object('code', 'ok', 'path', fl.path);
end;
$$;

-- ── the whole record for one client ────────────────────────────────────────
-- p_role 'mentee' → p_viewer must be p_user and only published entries show.
-- p_role 'mentor' → p_viewer must be an admin and everything shows (drafts too).
-- Returns {code, sessions:[…]}: upcoming first (soonest), then past (latest first).
create or replace function public.session_record_list(
  p_user   uuid,
  p_viewer uuid,
  p_role   text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_sessions jsonb;
begin
  if p_role not in ('mentor', 'mentee') or not public.session_actor_ok(p_viewer, p_role, p_user) then
    return jsonb_build_object('code', 'forbidden', 'sessions', '[]'::jsonb);
  end if;

  select coalesce(jsonb_agg(x.j order by x.upcoming desc,
                                          case when x.upcoming then x.starts_at end asc,
                                          x.starts_at desc nulls last), '[]'::jsonb)
    into v_sessions
    from (
      select
        n.starts_at,
        coalesce(n.starts_at > now(), false) as upcoming,
        jsonb_build_object(
          'booking_id',      n.id,
          'status',          n.status,
          'offering_type',   n.offering_type,
          'workshop_id',     n.workshop_id,
          'title_ar',        n.title_ar,
          'title_en',        n.title_en,
          'is_continuation', coalesce(n.is_continuation, false),
          'starts_at',       n.starts_at,
          'is_upcoming',     coalesce(n.starts_at > now(), false),
          'date',            to_char(n.date, 'YYYY-MM-DD'),
          'start_time',      to_char(n.start_time, 'HH24:MI'),
          'end_time',        to_char(n.end_time, 'HH24:MI'),
          'number',          n.number,
          'total',           n.total,
          'entries', (
            select coalesce(jsonb_agg(jsonb_build_object(
                     'id',           e.id,
                     'kind',         e.kind,
                     'author_id',    e.author_id,
                     'author_role',  e.author_role,
                     'author_name',  ap.full_name,
                     'mine',         e.author_id = p_viewer and e.author_role = p_role,
                     'body',         e.body,
                     'due_date',     to_char(e.due_date, 'YYYY-MM-DD'),
                     'parent_id',    e.parent_id,
                     'published',    e.published_at is not null,
                     'edited_at',    e.edited_at,
                     'created_at',   e.created_at,
                     'files', (
                       select coalesce(jsonb_agg(jsonb_build_object(
                                'id', f.id, 'name', f.name, 'content_type', f.content_type,
                                'size_bytes', f.size_bytes, 'path', f.path) order by f.created_at), '[]'::jsonb)
                         from public.session_entry_files f where f.entry_id = e.id)
                   ) order by e.created_at), '[]'::jsonb)
              from public.session_entries e
              join public.profiles ap on ap.id = e.author_id
             where e.booking_id = n.id
               and (p_role = 'mentor' or e.published_at is not null)
          )
        ) as j
      from (
        select b.id, b.status, b.offering_type, b.workshop_id, b.is_continuation,
               ((s.date + s.start_time) at time zone 'Africa/Cairo') as starts_at,
               s.date, s.start_time, s.end_time, w.title_ar, w.title_en,
               case when b.offering_type = 'group' then
                 row_number() over (partition by coalesce(b.parent_booking_id, b.id)
                                    order by s.date, s.start_time, b.created_at)
               end as number,
               case when b.offering_type = 'group' then public.workshop_session_total(b.workshop_id) end as total
          from public.bookings b
          left join public.availability_slots s on s.id = b.slot_id
          left join public.workshops w on w.id = b.workshop_id
         where b.user_id = p_user
           and b.status in ('confirmed', 'attended', 'completed')
      ) n
    ) x;

  return jsonb_build_object('code', 'ok', 'sessions', v_sessions);
end;
$$;

-- What a mail about an entry needs: who to tell, and what it is about.
create or replace function public.session_entry_context(p_entry uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
           'entry_id',      e.id,
           'kind',          e.kind,
           'author_role',   e.author_role,
           'body',          e.body,
           'due_date',      to_char(e.due_date, 'YYYY-MM-DD'),
           'booking_id',    b.id,
           'user_id',       b.user_id,
           'client_email',  cp.email,
           'client_name',   cp.full_name,
           'author_name',   ap.full_name,
           'title_ar',      w.title_ar,
           'title_en',      w.title_en,
           'offering_type', b.offering_type,
           'starts_at',     public.slot_starts_at(b.slot_id),
           'parent_kind',   (select pe.kind from public.session_entries pe where pe.id = e.parent_id),
           'file_count',    (select count(*) from public.session_entry_files f where f.entry_id = e.id)
         )
    from public.session_entries e
    join public.bookings b on b.id = e.booking_id
    left join public.profiles cp on cp.id = b.user_id
    left join public.profiles ap on ap.id = e.author_id
    left join public.workshops w on w.id = b.workshop_id
   where e.id = p_entry;
$$;

revoke all on function public.session_trim(text) from public;
revoke all on function public.session_actor_ok(uuid, text, uuid) from public;
revoke all on function public.session_entry_create(uuid, uuid, text, text, text, uuid, date, boolean, jsonb) from public;
revoke all on function public.session_entry_update(uuid, uuid, text, text, date, boolean) from public;
revoke all on function public.session_entry_delete(uuid, uuid, text) from public;
revoke all on function public.session_file_delete(uuid, uuid, text) from public;
revoke all on function public.session_record_list(uuid, uuid, text) from public;
revoke all on function public.session_entry_context(uuid) from public;
grant execute on function public.session_trim(text) to service_role;
grant execute on function public.session_actor_ok(uuid, text, uuid) to service_role;
grant execute on function public.session_entry_create(uuid, uuid, text, text, text, uuid, date, boolean, jsonb) to service_role;
grant execute on function public.session_entry_update(uuid, uuid, text, text, date, boolean) to service_role;
grant execute on function public.session_entry_delete(uuid, uuid, text) to service_role;
grant execute on function public.session_file_delete(uuid, uuid, text) to service_role;
grant execute on function public.session_record_list(uuid, uuid, text) to service_role;
grant execute on function public.session_entry_context(uuid) to service_role;
