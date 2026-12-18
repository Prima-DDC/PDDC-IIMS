-- PDDC IIMS 0067 : the contact form on primaddc.com as an enquiry inbox.
--
-- WHY THIS EXISTS
-- 0063 and 0066 share the work once it is work. This closes the gap at the
-- front: somebody fills in the contact form on primaddc.com, and until now
-- that sat in a website inbox that nobody in the IIMS could see, to be retyped
-- as an enquiry by hand or lost. The chain is now whole, enquiry to case to
-- task, with one adoption step at each join and no retyping.
--
-- SAME SHAPE AS 0063
-- Two SECURITY DEFINER functions owned by postgres. `iims_app` gains EXECUTE
-- on them and no privilege on `public`.
--
--   crm.website_inbox            reads submissions not yet taken up
--   crm.link_website_submission  records that an enquiry was opened from one
--
-- DIRECTION OF OWNERSHIP
-- The website keeps the submission: it is their contact form and their inbox
-- screen. This records only that the IIMS has taken it up, so neither side
-- offers it twice. The enquiry itself is created through the ordinary
-- enquiry use case and is owned here.

-- ---------------------------------------------------------------------------
-- The website's half has to be in place first.
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'contact_submissions'
      and column_name = 'iims_enquiry_id'
  ) then
    raise exception
      'public.contact_submissions has no bridge columns yet. Apply '
      'prima-website-2.0 migration 0024_iims_bridge_tasks_and_inbox.sql '
      '(npm run db:migrate in that repo) before this one.';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- The link back.
-- ---------------------------------------------------------------------------
alter table crm.enquiries
  add column if not exists website_submission_id uuid;

create unique index if not exists enquiries_website_submission_idx
  on crm.enquiries (website_submission_id) where website_submission_id is not null;

comment on column crm.enquiries.website_submission_id is
  'The public.contact_submissions row this enquiry was opened from, when it '
  'began as a contact form submission on primaddc.com. Null otherwise.';

-- ---------------------------------------------------------------------------
-- Reading the inbox.
--
-- Permission-checked here rather than by RLS, because the rows live in a table
-- whose policies answer to the website's auth.uid(), which is null on this
-- connection. Same reasoning as casework.website_register in 0063.
--
-- Nothing is withheld: a contact form submission is what a member of the
-- public chose to send us, before any case exists and so before there is any
-- classification to apply. It becomes classified material the moment it
-- becomes an enquiry, which happens here, under the ordinary rules.
-- ---------------------------------------------------------------------------
create or replace function crm.website_inbox(
  p_only_unadopted boolean default true,
  p_search         text    default null,
  p_limit          int     default 50,
  p_offset         int     default 0,
  p_submission     uuid    default null
)
  returns table (
    submission_id       uuid,
    name                text,
    email               text,
    phone               text,
    service_interest    text,
    message             text,
    locale              text,
    status              text,
    created_at          timestamptz,
    adopted_enquiry_id  uuid,
    adopted_enquiry_ref text,
    total_count         bigint
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
as $$
begin
  if not iam.has_permission('clients', 'view') then
    raise exception 'not permitted to read the website enquiry inbox'
      using errcode = 'insufficient_privilege';
  end if;

  return query
  with rows_ as (
    select
      cs.id,
      cs.name,
      cs.email,
      cs.phone,
      cs.service_interest,
      cs.message,
      cs.locale,
      cs.status,
      cs.created_at,
      e.id         as adopted_enquiry_id,
      e.enquiry_id as adopted_enquiry_ref
    from public.contact_submissions cs
    left join crm.enquiries e on e.id = cs.iims_enquiry_id
    where (p_only_unadopted = false or cs.iims_enquiry_id is null)
      and (p_submission is null or cs.id = p_submission)
      and (
        p_search is null
        or cs.name ilike '%' || p_search || '%'
        or cs.email ilike '%' || p_search || '%'
        or cs.message ilike '%' || p_search || '%'
        or cs.service_interest ilike '%' || p_search || '%'
      )
  )
  select r.id, r.name, r.email, r.phone, r.service_interest, r.message,
         r.locale, r.status, r.created_at, r.adopted_enquiry_id,
         r.adopted_enquiry_ref,
         count(*) over () as total_count
  from rows_ r
  order by r.created_at desc
  limit least(coalesce(p_limit, 50), 200)
  offset greatest(coalesce(p_offset, 0), 0);
end
$$;

comment on function crm.website_inbox(boolean, text, int, int, uuid) is
  'Reads contact form submissions from primaddc.com for the IIMS enquiry '
  'inbox. Requires clients:view.';

-- ---------------------------------------------------------------------------
-- Adoption.
--
-- The enquiry itself is created through the ordinary enquiry use case, so it
-- gets the same validation, the same audit entry and the same classification
-- rules as one typed in here. This only ties the two rows together, which is
-- the part that has to reach across the boundary.
--
-- The submission's own status is left alone. It belongs to the website's inbox
-- screen, which uses it for its own triage, and overwriting it from here would
-- be the IIMS deciding how the website's screen behaves.
-- ---------------------------------------------------------------------------
create or replace function crm.link_website_submission(
  p_enquiry    uuid,
  p_submission uuid
)
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_taken uuid;
begin
  if not iam.has_permission('clients', 'create') then
    raise exception 'not permitted to open an enquiry from the website inbox'
      using errcode = 'insufficient_privilege';
  end if;

  select iims_enquiry_id into v_taken
  from public.contact_submissions
  where id = p_submission;

  if not found then
    raise exception 'That submission is no longer in the website inbox.'
      using errcode = 'no_data_found';
  end if;
  if v_taken is not null then
    raise exception 'That submission has already been taken up as an enquiry.'
      using errcode = 'unique_violation';
  end if;

  if not exists (select 1 from crm.enquiries where id = p_enquiry) then
    raise exception 'The enquiry to link does not exist.'
      using errcode = 'no_data_found';
  end if;

  update public.contact_submissions
     set iims_enquiry_id  = p_enquiry,
         iims_enquiry_ref = (select enquiry_id from crm.enquiries where id = p_enquiry)
   where id = p_submission;

  update crm.enquiries
     set website_submission_id = p_submission
   where id = p_enquiry;
end
$$;

comment on function crm.link_website_submission(uuid, uuid) is
  'Records that an enquiry was opened from a primaddc.com contact submission. '
  'Requires clients:create. Refuses a submission already taken up.';

grant execute on function crm.website_inbox(boolean, text, int, int, uuid) to iims_app;
grant execute on function crm.link_website_submission(uuid, uuid) to iims_app;
