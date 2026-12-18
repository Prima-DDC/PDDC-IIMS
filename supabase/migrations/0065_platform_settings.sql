-- PDDC IIMS 0065 : platform settings, and the switch for stage approvals.
--
-- WHY THIS EXISTS
-- config.workflow_stages has carried a `requires_approval` flag since 0022,
-- and nothing read it. It drew a badge on the case header and fed a dashboard
-- count labelled "awaiting approval", and a case could walk straight out of
-- Pending Approval with nobody having approved anything. That is worse than
-- having no gate: the screen said a control existed.
--
-- So two things happen here. The flag becomes enforceable, and the enforcement
-- becomes switchable, because an administrator has to be able to turn it off:
-- a firm of four people with one supervisor on leave cannot have its cases
-- stuck behind a gate nobody present can open.
--
-- WHAT THE GATE IS
-- PRD 4.2's lifecycle runs "New -> Pending Approval -> Approved -> ...", so an
-- approval stage is a stage a case WAITS IN for a decision. The gate is
-- therefore on LEAVING such a stage, not on entering it: anybody may send a
-- case for approval, and moving it onward takes cases:approve.
--
-- Separation of duties is deliberately NOT applied here, and is applied where
-- the PRD asks for it: scope changes (5.4), investigation plans (9.3), report
-- approval (11) and closure (5.9) each refuse self-approval already. Adding it
-- to every lifecycle hop would stop a one-supervisor office from working at
-- all, which is the failure this switch exists to prevent.
--
-- WHY A TABLE AND NOT AN ENVIRONMENT VARIABLE
-- An administrator changes it, from a screen, and the change is audited and
-- takes effect at once. An environment variable is a redeploy and leaves no
-- record of who decided.

create table if not exists config.platform_settings (
  key         text primary key,
  value       jsonb not null,
  description text,
  updated_at  timestamptz not null default now(),
  updated_by  uuid references iam.users (id)
);

alter table config.platform_settings enable row level security;
alter table config.platform_settings force  row level security;

comment on table config.platform_settings is
  'Switches an administrator can throw, one row per setting. Read by anybody '
  'who can see a case; written only with settings:configure.';

-- Readable by anybody who can see a case, because the gate it describes
-- changes what the case screens offer. Written only by an administrator.
drop policy if exists platform_settings_select on config.platform_settings;
create policy platform_settings_select on config.platform_settings
  for select to iims_app
  using (iam.has_permission('cases', 'view'));

drop policy if exists platform_settings_write on config.platform_settings;
create policy platform_settings_write on config.platform_settings
  for all to iims_app
  using (iam.has_permission('settings', 'configure'))
  with check (iam.has_permission('settings', 'configure'));

grant select, insert, update on config.platform_settings to iims_app;

-- Approvals start ON. The seeded lifecycle already flags four stages as
-- needing one (Pending Approval, Quality Review, Report Approved, Closed), so
-- defaulting to off would quietly discard a control PDDC configured.
insert into config.platform_settings (key, value, description) values
  (
    'stage_approvals_enabled',
    'true'::jsonb,
    'When on, moving a case out of a lifecycle stage marked "requires '
    'approval" needs the cases:approve permission. When off, the ordinary '
    'cases:edit is enough and the stages are marked for information only.'
  )
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- A boolean setting, read with its default.
--
-- A function rather than a query at every call site, so a setting that has not
-- been seeded yet reads as its default instead of as null, and so the default
-- lives in one place.
-- ---------------------------------------------------------------------------
create or replace function config.setting_enabled(
  p_key     text,
  p_default boolean default false
)
  returns boolean
  language sql
  stable
  security invoker
  set search_path = ''
as $$
  select coalesce(
    (select (value #>> '{}')::boolean
     from config.platform_settings
     where key = p_key
       and jsonb_typeof(value) = 'boolean'),
    p_default
  )
$$;

grant execute on function config.setting_enabled(text, boolean) to iims_app;
