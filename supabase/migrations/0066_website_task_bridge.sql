-- PDDC IIMS 0066 : investigation tasks on the primaddc.com register.
--
-- WHY THIS EXISTS
-- 0063 put the cases across. A case on its own says an investigation exists;
-- it does not say what is being done about it or who is doing it. The website
-- admin and the CEO dashboard report on progress, and an officer assigned work
-- here should not have to open a second system to find out they have it.
--
-- SAME SHAPE AS 0063
-- One SECURITY DEFINER function owned by postgres, trigger-driven, pushing a
-- projection into a table the website created in its own migration 0024.
-- `iims_app` gains EXECUTE on the function and nothing else.
--
-- WHAT CROSSES
-- Reference, title, assignee, status, priority and due date. On a case
-- classified above CONFIDENTIAL the title does not cross (PRD 7.4): the
-- register learns the case has three tasks, two of them in progress and one
-- overdue, and learns nothing about what they are. Descriptions, methodology
-- stages, plan versions and status reasons never cross in any form.
--
-- DIRECTION
-- One way. Tasks belong to an investigation, investigations are run here, and
-- public.case_tasks has no write policy for anybody: the website cannot create
-- or edit one even by mistake.

-- ---------------------------------------------------------------------------
-- The website's half has to be in place first.
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.case_tasks') is null then
    raise exception
      'public.case_tasks does not exist yet. Apply prima-website-2.0 '
      'migration 0024_iims_bridge_tasks_and_inbox.sql (npm run db:migrate in '
      'that repo) before this one.';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Pushing one task outward.
--
-- Idempotent: public.case_tasks is keyed by the IIMS task id, so this is a
-- plain upsert and a trigger that fires more often than strictly necessary
-- costs a write rather than correctness.
--
-- No `iims.bridge` flag here, unlike the case bridge. That flag exists to tell
-- public.cases's read-only trigger that a write is the bridge rather than
-- somebody editing a mirror by hand, and public.case_tasks needs no such
-- trigger: it has no write policy at all, so the only writer able to reach it
-- is the owner of this function.
-- ---------------------------------------------------------------------------
create or replace function casework.publish_task_to_website(p_task uuid)
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_task         record;
  v_website_case uuid;
  v_assignee     uuid;
begin
  select
    t.id,
    t.task_id,
    t.case_id,
    t.title,
    t.assigned_to,
    t.status,
    t.priority,
    t.due_date,
    t.deleted_at,
    coalesce(lv.rank, 3) > 3 as withheld
  into v_task
  from casework.tasks t
  join casework.cases c on c.id = t.case_id
  left join iam.classification_levels lv on lv.code = c.classification
  where t.id = p_task;

  if not found then
    return;
  end if;

  -- A task removed here leaves the register, exactly as a case does.
  if v_task.deleted_at is not null then
    delete from public.case_tasks where iims_task_id = v_task.id;
    return;
  end if;

  -- The register row for the case. Absent when the case is soft-deleted, in
  -- which case there is nothing to hang the task on and nothing to show.
  select id into v_website_case
  from public.cases
  where iims_case_id = v_task.case_id;

  if not found then
    delete from public.case_tasks where iims_task_id = v_task.id;
    return;
  end if;

  -- public.case_tasks.assigned_to is a foreign key into public.profiles, so a
  -- user who exists only in iam crosses as unassigned rather than breaking the
  -- write. Same rule as the case assignee in 0063.
  select p.id into v_assignee
  from public.profiles p
  where p.id = v_task.assigned_to;

  insert into public.case_tasks (
    iims_task_id, task_ref, case_id, title, assigned_to,
    status, priority, due_date, detail_withheld, synced_at
  ) values (
    v_task.id,
    v_task.task_id,
    v_website_case,
    case when v_task.withheld then null else v_task.title end,
    v_assignee,
    v_task.status,
    v_task.priority,
    v_task.due_date,
    v_task.withheld,
    now()
  )
  on conflict (iims_task_id) do update set
    task_ref        = excluded.task_ref,
    case_id         = excluded.case_id,
    title           = excluded.title,
    assigned_to     = excluded.assigned_to,
    status          = excluded.status,
    priority        = excluded.priority,
    due_date        = excluded.due_date,
    detail_withheld = excluded.detail_withheld,
    synced_at       = now();
end
$$;

comment on function casework.publish_task_to_website(uuid) is
  'Pushes the register projection of one task to public.case_tasks. '
  'Idempotent. Withholds the title above CONFIDENTIAL. Called by trigger.';

-- ---------------------------------------------------------------------------
-- The triggers.
--
-- The column list is explicit so an unrelated update (a version bump, a
-- status reason, a methodology stage) does not write to the register for
-- nothing.
-- ---------------------------------------------------------------------------
create or replace function casework.publish_task_row_to_website()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
begin
  perform casework.publish_task_to_website(new.id);
  return null; -- AFTER trigger: the return value is discarded
end
$$;

drop trigger if exists tasks_publish_to_website on casework.tasks;
create trigger tasks_publish_to_website
  after insert or update of
    title, assigned_to, status, priority, due_date, deleted_at
  on casework.tasks
  for each row
  execute function casework.publish_task_row_to_website();

-- Reclassifying a case changes whether its tasks' titles may cross, and
-- removing a case takes its register row away, so both republish the tasks.
-- Nothing on the task itself has changed, which is why the task trigger does
-- not see this.
--
-- It runs after cases_publish_to_website, because Postgres fires triggers of
-- one timing in name order and "publish" sorts before "republish". That is the
-- order wanted: the case's own register row is written or removed first, and
-- the tasks then find it, or do not, and follow.
create or replace function casework.republish_case_tasks_to_website()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_task record;
begin
  for v_task in
    select id from casework.tasks where case_id = new.id and deleted_at is null
  loop
    perform casework.publish_task_to_website(v_task.id);
  end loop;
  return null;
end
$$;

drop trigger if exists cases_republish_tasks_to_website on casework.cases;
create trigger cases_republish_tasks_to_website
  after update of classification, deleted_at on casework.cases
  for each row
  execute function casework.republish_case_tasks_to_website();

-- ---------------------------------------------------------------------------
-- Backfill. Publishing is idempotent, so this is safe to re-run.
-- ---------------------------------------------------------------------------
do $$
declare
  v_task  record;
  v_count int := 0;
begin
  for v_task in
    select id from casework.tasks where deleted_at is null order by created_at
  loop
    perform casework.publish_task_to_website(v_task.id);
    v_count := v_count + 1;
  end loop;
  raise notice 'Published % existing task(s) to the website register.', v_count;
end
$$;

grant execute on function casework.publish_task_to_website(uuid) to iims_app;
