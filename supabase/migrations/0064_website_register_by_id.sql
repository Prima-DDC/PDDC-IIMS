-- PDDC IIMS 0064 : look one register entry up by id.
--
-- 0063's casework.website_register filters by free text, which is what the
-- inbox list needs. The screen that ADOPTS an entry needs exactly one row by
-- id, and reading a page of the register to pick one out of it is the kind of
-- query that works until the register is big enough to matter.
--
-- The parameter is added last so the existing positional calls still mean what
-- they meant. The old signature has to be dropped rather than replaced:
-- `create or replace` with a different parameter list creates an overload, and
-- a four-argument call would then match both and fail as ambiguous.

drop function if exists casework.website_register(boolean, text, int, int);

create or replace function casework.website_register(
  p_only_unadopted boolean default true,
  p_search         text    default null,
  p_limit          int     default 50,
  p_offset         int     default 0,
  p_website_case   uuid    default null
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
      and (p_website_case is null or wc.id = p_website_case)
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

grant execute on function
  casework.website_register(boolean, text, int, int, uuid) to iims_app;
