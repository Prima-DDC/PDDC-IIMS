-- PDDC IIMS 0063 : the bridge to the primaddc.com case register.
--
-- WHY THIS EXISTS
-- The website runs a case register that the CEO dashboard reports on, and the
-- IIMS runs the investigations themselves. They share one database but not one
-- schema, and until now they shared no cases either: a case opened on the
-- website was invisible here, and an investigation here was invisible there.
-- Two registers of the same work is how two screens come to disagree in a
-- meeting.
--
-- HOW IT WORKS, AND WHY THIS WAY
-- Three SECURITY DEFINER functions, and nothing else. `iims_app` gains no
-- privilege on `public` at all: it is granted EXECUTE on these three and they
-- are the entire door. That is the pattern migration 0010 established for
-- reading the shared staff directory, and the reason is the same, so the
-- coexistence check still proves the IIMS cannot reach website data except
-- through a door somebody reviewed.
--
--   casework.publish_case_to_website  pushes one case outward (trigger-driven)
--   casework.website_register         reads cases created on the website
--   casework.link_website_case        adopts one of them as an investigation
--
-- WHAT CROSSES, AND WHAT DOES NOT
-- The register fields: reference, title, client, type, status, priority,
-- assignee and dates. A case classified above CONFIDENTIAL crosses WITHOUT its
-- title and client name (PRD 7.4): the register learns that the case exists,
-- what stage it is at and who is on it, which is what a dashboard needs, and
-- learns nothing about its subject. Evidence, intelligence, findings, sources
-- and report text never cross in any form.
--
-- DIRECTION OF OWNERSHIP
-- Once a case exists here it is owned here. The register row is a mirror and
-- is read-only on the website, enforced by a trigger the website installed in
-- its own migration 0023. A website case that is adopted keeps its original
-- PRIMA-CS number, because people have quoted it, and gains the PDDC reference
-- alongside.

-- ---------------------------------------------------------------------------
-- The website's half has to be in place first. This is a cross-repository
-- dependency, so it fails with the instruction rather than with
-- "column does not exist" forty lines later.
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'cases'
      and column_name = 'iims_case_id'
  ) then
    raise exception
      'public.cases has no bridge columns yet. Apply prima-website-2.0 '
      'migration 0023_iims_bridge.sql (npm run db:migrate in that repo) '
      'before this one.';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- The link back. A case adopted from the website remembers which register row
-- it came from, so the interface can say so and so the adoption cannot happen
-- twice.
-- ---------------------------------------------------------------------------
alter table casework.cases
  add column if not exists website_case_id uuid;

create unique index if not exists cases_website_case_idx
  on casework.cases (website_case_id) where website_case_id is not null;

comment on column casework.cases.website_case_id is
  'The public.cases row this investigation was adopted from, when it began as '
  'a case on the primaddc.com register. Null for cases opened here.';

-- ---------------------------------------------------------------------------
-- Pushing a case outward.
--
-- Idempotent by construction: it updates the register row for this case if
-- there is one and inserts it if there is not, so running it twice leaves the
-- same single row, and a trigger that fires more often than strictly necessary
-- costs a write rather than correctness.
--
-- `iims.bridge` tells the website's read-only trigger that this write is the
-- bridge and not somebody editing a mirrored case by hand. It is set local to
-- this transaction and cleared on the way out.
-- ---------------------------------------------------------------------------
create or replace function casework.publish_case_to_website(p_case uuid)
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_case        record;
  v_withheld    boolean;
  v_status      text;
  v_priority    text;
  v_assignee    uuid;
  v_title       text;
  v_client      text;
begin
  select
    c.id,
    c.case_id,
    c.title,
    c.opened_at,
    c.target_completion_at,
    c.actual_completion_at,
    c.closed_at,
    c.priority,
    c.classification,
    c.deleted_at,
    s.name            as stage_name,
    s.is_terminal     as stage_is_terminal,
    cl.organisation_name as client_name,
    coalesce(ct.name, c.case_type) as case_type_name,
    coalesce(lv.rank, 3)           as classification_rank
  into v_case
  from casework.cases c
  join config.workflow_stages s on s.id = c.stage_id
  join crm.clients cl           on cl.id = c.client_id
  left join config.case_types ct on ct.key = c.case_type
  left join iam.classification_levels lv on lv.code = c.classification
  where c.id = p_case;

  if not found then
    return;
  end if;

  perform set_config('iims.bridge', '1', true);

  -- A case removed here leaves the register: the register mirrors live cases,
  -- and the IIMS keeps the record of the removal on its own side.
  if v_case.deleted_at is not null then
    delete from public.cases where iims_case_id = v_case.id;
    perform set_config('iims.bridge', '', true);
    return;
  end if;

  -- Above CONFIDENTIAL (rank 3), the subject does not cross. See PRD 7.4.
  v_withheld := v_case.classification_rank > 3;

  -- The lead investigator, if the case has one and that person is in the
  -- shared directory. public.cases.assigned_to is a foreign key into
  -- public.profiles, so a user who exists only in iam would break the insert.
  select a.user_id
    into v_assignee
  from casework.case_assignments a
  join public.profiles p on p.id = a.user_id
  where a.case_id = v_case.id
    and a.role = 'lead_investigator'
    and a.unassigned_at is null
  order by a.assigned_at desc
  limit 1;

  -- The register understands four states; the IIMS lifecycle is configurable
  -- and can have any number of stages. The real stage name crosses too, in
  -- iims_stage, so nothing is lost by the summary being coarse.
  v_status := case
    when v_case.stage_is_terminal then 'completed'
    when v_assignee is null then 'assigned'
    else 'ongoing'
  end;

  v_priority := case v_case.priority
    when 'urgent' then 'high'
    when 'high'   then 'high'
    when 'low'    then 'low'
    else 'normal'
  end;

  v_title  := case when v_withheld
                then 'Restricted case ' || v_case.case_id
                else v_case.title end;
  v_client := case when v_withheld then 'Restricted' else v_case.client_name end;

  -- case_number is deliberately not updated. A row the bridge created carries
  -- the PDDC reference as its number already, and a row adopted from the
  -- website keeps the PRIMA-CS number people have quoted. Either way the PDDC
  -- reference is in iims_case_ref.
  update public.cases set
    title                = v_title,
    client_name          = v_client,
    case_type            = v_case.case_type_name,
    status               = v_status,
    priority             = v_priority,
    assigned_to          = v_assignee,
    opened_on            = v_case.opened_at::date,
    due_on               = v_case.target_completion_at::date,
    completed_on         = coalesce(v_case.actual_completion_at, v_case.closed_at)::date,
    source               = 'iims',
    iims_case_id         = v_case.id,
    iims_case_ref        = v_case.case_id,
    iims_stage           = v_case.stage_name,
    iims_classification  = v_case.classification,
    iims_detail_withheld = v_withheld,
    synced_at            = now(),
    updated_at           = now()
  where iims_case_id = v_case.id;

  if not found then
    insert into public.cases (
      case_number, title, client_name, case_type, status, priority,
      assigned_to, opened_on, due_on, completed_on,
      source, iims_case_id, iims_case_ref, iims_stage, iims_classification,
      iims_detail_withheld, synced_at
    ) values (
      v_case.case_id, v_title, v_client, v_case.case_type_name, v_status,
      v_priority, v_assignee, v_case.opened_at::date,
      v_case.target_completion_at::date,
      coalesce(v_case.actual_completion_at, v_case.closed_at)::date,
      'iims', v_case.id, v_case.case_id, v_case.stage_name,
      v_case.classification, v_withheld, now()
    );
  end if;

  perform set_config('iims.bridge', '', true);
end
$$;

comment on function casework.publish_case_to_website(uuid) is
  'Pushes the register projection of one case to public.cases. Idempotent. '
  'Withholds title and client above CONFIDENTIAL. Called by trigger.';

-- ---------------------------------------------------------------------------
-- The triggers that keep the register in step.
--
-- A trigger rather than a call in the repository, because a mirror that
-- depends on every write path remembering to refresh it is a mirror that
-- drifts. The column list is explicit so an unrelated update (a risk
-- reassessment, a version bump) does not write to the register for nothing.
--
-- website_case_id is deliberately NOT in the list. Setting it is the middle
-- step of an adoption, at which point the register row has already been
-- claimed; firing a publish there would find no row to update and insert a
-- second one. link_website_case publishes once, at the end, instead.
-- ---------------------------------------------------------------------------
create or replace function casework.publish_case_row_to_website()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
begin
  perform casework.publish_case_to_website(new.id);
  return null; -- AFTER trigger: the return value is discarded
end
$$;

drop trigger if exists cases_publish_to_website on casework.cases;
create trigger cases_publish_to_website
  after insert or update of
    title, client_id, case_type, stage_id, priority, classification,
    opened_at, target_completion_at, actual_completion_at, closed_at,
    deleted_at
  on casework.cases
  for each row
  execute function casework.publish_case_row_to_website();

-- Who is on a case changes its register status (assigned vs ongoing) and its
-- assignee, so assignment changes republish it.
create or replace function casework.publish_assignment_to_website()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
begin
  perform casework.publish_case_to_website(
    case tg_op when 'DELETE' then old.case_id else new.case_id end
  );
  return null;
end
$$;

drop trigger if exists assignments_publish_to_website on casework.case_assignments;
create trigger assignments_publish_to_website
  after insert or update or delete on casework.case_assignments
  for each row
  execute function casework.publish_assignment_to_website();

-- ---------------------------------------------------------------------------
-- Reading the website's own cases.
--
-- Cases opened on the register by operations, a manager or the CEO. They carry
-- a client name typed into a text box rather than a CRM client, and no
-- engagement, so they cannot simply become investigations: somebody has to say
-- which client and which engagement they belong under. Until then they are an
-- inbox, which is what this reads.
--
-- Permission-checked here rather than by RLS, because the rows live in a table
-- whose policies answer to the website's auth.uid(), which is null on this
-- connection.
-- ---------------------------------------------------------------------------
create or replace function casework.website_register(
  p_only_unadopted boolean default true,
  p_search         text    default null,
  p_limit          int     default 50,
  p_offset         int     default 0
)
  returns table (
    website_case_id uuid,
    case_number     text,
    title           text,
    client_name     text,
    case_type       text,
    status          text,
    priority        text,
    summary         text,
    opened_on       date,
    due_on          date,
    completed_on    date,
    assigned_to     uuid,
    assignee_name   text,
    assignee_email  text,
    adopted_case_id uuid,
    created_at      timestamptz,
    total_count     bigint
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
as $$
begin
  if not iam.has_permission('cases', 'view') then
    raise exception 'not permitted to read the case register'
      using errcode = 'insufficient_privilege';
  end if;

  return query
  with rows_ as (
    select
      wc.id,
      wc.case_number,
      wc.title,
      wc.client_name,
      wc.case_type,
      wc.status,
      wc.priority,
      wc.summary,
      wc.opened_on,
      wc.due_on,
      wc.completed_on,
      wc.assigned_to,
      p.full_name as assignee_name,
      p.email     as assignee_email,
      ic.id       as adopted_case_id,
      wc.created_at
    from public.cases wc
    left join public.profiles p on p.id = wc.assigned_to
    left join casework.cases ic
           on ic.website_case_id = wc.id and ic.deleted_at is null
    where wc.source = 'website'
      and (p_only_unadopted = false or ic.id is null)
      and (
        p_search is null
        or wc.title ilike '%' || p_search || '%'
        or wc.client_name ilike '%' || p_search || '%'
        or wc.case_number ilike '%' || p_search || '%'
      )
  )
  select r.id, r.case_number, r.title, r.client_name, r.case_type, r.status,
         r.priority, r.summary, r.opened_on, r.due_on, r.completed_on,
         r.assigned_to, r.assignee_name, r.assignee_email, r.adopted_case_id,
         r.created_at,
         count(*) over () as total_count
  from rows_ r
  order by r.opened_on desc, r.created_at desc
  limit least(coalesce(p_limit, 50), 200)
  offset greatest(coalesce(p_offset, 0), 0);
end
$$;

-- ---------------------------------------------------------------------------
-- Adoption.
--
-- The investigation itself is created through the ordinary case-creation use
-- case, so it gets the same validation, the same audit entry and the same
-- objective rules as any other case. This function only ties the two rows
-- together afterwards and hands ownership of the register row over, which is
-- the part that needs to reach across the boundary.
--
-- The register row keeps its PRIMA-CS number: people have quoted it. It gains
-- the PDDC reference beside it, and from here on it is a mirror.
-- ---------------------------------------------------------------------------
create or replace function casework.link_website_case(
  p_case         uuid,
  p_website_case uuid
)
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_existing uuid;
  v_source   text;
begin
  if not iam.has_permission('cases', 'edit') then
    raise exception 'not permitted to adopt a case from the website register'
      using errcode = 'insufficient_privilege';
  end if;

  select source into v_source from public.cases where id = p_website_case;
  if not found then
    raise exception 'That case is no longer on the website register.'
      using errcode = 'no_data_found';
  end if;
  if v_source <> 'website' then
    raise exception 'That register entry is already an IIMS case.'
      using errcode = 'unique_violation';
  end if;

  select id into v_existing
  from casework.cases
  where website_case_id = p_website_case and deleted_at is null;
  if found then
    raise exception 'That case has already been adopted as an investigation.'
      using errcode = 'unique_violation';
  end if;

  if not exists (select 1 from casework.cases where id = p_case) then
    raise exception 'The investigation to link does not exist.'
      using errcode = 'no_data_found';
  end if;

  -- The investigation was created through the ordinary case-creation use
  -- case, which means the insert trigger has already published a register row
  -- for it. Adoption is a merge of that row into the one the website already
  -- had: the website's row is the one to keep, because it carries the
  -- PRIMA-CS number people have quoted and the history that goes with it.
  -- So the freshly published row is removed first.
  perform set_config('iims.bridge', '1', true);
  delete from public.cases
   where iims_case_id = p_case
     and id <> p_website_case;
  perform set_config('iims.bridge', '', true);

  -- Then claim the website's row, so the publish at the end finds it by
  -- iims_case_id and updates it rather than inserting another.
  --
  -- No `iims.bridge` flag is needed for this statement: the website's
  -- read-only trigger fires only when the row's existing source is already
  -- 'iims', and this row is still a website row until the moment it commits.
  update public.cases
     set source        = 'iims',
         iims_case_id  = p_case,
         iims_case_ref = (select case_id from casework.cases where id = p_case),
         synced_at     = now()
   where id = p_website_case;

  update casework.cases
     set website_case_id = p_website_case
   where id = p_case;

  perform casework.publish_case_to_website(p_case);
end
$$;

-- ---------------------------------------------------------------------------
-- Backfill.
--
-- The triggers above only see writes from here on, so without this the
-- register would show the cases opened after today and none of the ones
-- already being worked. Publishing is idempotent, so this is safe to re-run
-- and safe to have run twice.
-- ---------------------------------------------------------------------------
do $$
declare
  v_case record;
  v_count int := 0;
begin
  for v_case in
    select id from casework.cases where deleted_at is null order by opened_at
  loop
    perform casework.publish_case_to_website(v_case.id);
    v_count := v_count + 1;
  end loop;
  raise notice 'Published % existing case(s) to the website register.', v_count;
end
$$;

grant execute on function casework.publish_case_to_website(uuid) to iims_app;
grant execute on function casework.website_register(boolean, text, int, int) to iims_app;
grant execute on function casework.link_website_case(uuid, uuid) to iims_app;
