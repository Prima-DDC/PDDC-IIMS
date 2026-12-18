-- ---------------------------------------------------------------------------
-- 0069: the Manager role stops being a second Administrator.
--
-- Found by `tests/integration/permission-matrix.test.ts`, which transcribes
-- PRD 16's matrix and compares the grants against it. Three of its assertions
-- were failing, all on one role.
--
-- WHAT WAS THERE
-- On 23 November 2026 the Manager role was granted, through the Permission
-- Builder, 196 of the catalogue's 205 permission rows. Among them:
--
--   *:* with a STRICTLY_RESTRICTED ceiling, which is the wildcard the
--   Administrator holds and is the ONLY grant the Administrator holds. It
--   matches every resource and every action, including ones added later, so
--   from that day a Manager held settings:configure, users:delete and every
--   future permission by construction.
--
--   cases:delete, clients:delete and engagements:delete, which no other role
--   in the catalogue holds.
--
-- Three people hold the Manager role. Their personal clearances (RESTRICTED,
-- INTERNAL, INTERNAL) capped what the wildcard could actually reach, because
-- iam.has_permission caps on clearance as well as on the ceiling, so this was
-- not as wide in practice as it reads. It was still administrator-equivalent
-- within their clearance, and that is not a thing PRD 16 has a column for.
--
-- WHY THESE FOUR AND NOT THE OTHER 192
-- Because these four are the ones that contradict the document rather than
-- merely being generous. PRD 14 says "the Administrator holds delete on all
-- records" and PRD 16 uses X in exactly one cell of the whole matrix. A
-- wildcard is not a wide grant; it is the absence of a boundary, and it makes
-- the matrix unreadable, because no screen can say what a Manager may do.
--
-- The remaining 192 are broad but enumerable, and whether a Manager should
-- hold that many is a decision for PDDC rather than for a migration. It is
-- worth their attention: the same day's work appears to have copied every
-- other role's grants into this one, which is why several permissions appear
-- against it once per classification ceiling.
--
-- WHY A MIGRATION AND NOT A CLICK
-- The same reason 0062 gives. The Permission Builder is the right way to
-- WIDEN a role: one click, recorded, with a person's name on it. Narrowing
-- back to the document is a correction to the default set, belongs in the
-- history of the schema, and must not depend on somebody remembering to do it
-- again on the next environment.
--
-- Nothing is removed from the catalogue. Every one of these four can be given
-- back deliberately, which is how a grant this wide should arrive.
-- ---------------------------------------------------------------------------

delete from iam.role_permissions rp
using iam.roles r, iam.permissions p
where rp.role_id = r.id
  and rp.permission_id = p.id
  and r.key = 'manager'
  and (
    p.resource = '*'
    or p.action = '*'
    or (p.action = 'delete'
        and p.resource in ('cases', 'clients', 'engagements'))
  );

-- Effective permissions are cached per user and invalidated by this, so the
-- narrowing takes effect without anybody signing in again (PRD 3.4).
update iam.users set permissions_version = permissions_version + 1;

-- ---------------------------------------------------------------------------
-- Assertions. Each one is a thing that would be silently wrong otherwise.
-- ---------------------------------------------------------------------------
do $$
declare
  v_bad   text;
  v_count int;
begin
  -- 1. No role but the Administrator holds a wildcard.
  select string_agg(r.key || ' ' || p.resource || ':' || p.action, ', ')
  into v_bad
  from iam.role_permissions rp
  join iam.roles r on r.id = rp.role_id
  join iam.permissions p on p.id = rp.permission_id
  where (p.resource = '*' or p.action = '*')
    and r.key <> 'administrator';

  if v_bad is not null then
    raise exception 'these roles still hold a wildcard: %', v_bad;
  end if;

  -- 2. No role but the Administrator holds a delete, which is PRD 16's one X.
  select string_agg(r.key || ' may delete ' || p.resource, ', ')
  into v_bad
  from iam.role_permissions rp
  join iam.roles r on r.id = rp.role_id
  join iam.permissions p on p.id = rp.permission_id
  where p.action = 'delete' and r.key <> 'administrator';

  if v_bad is not null then
    raise exception 'these roles may still delete records: %', v_bad;
  end if;

  -- 3. Nothing an ordinary role holds reaches STRICTLY_RESTRICTED. This is
  --    0062's assertion, restated: it passed when 0062 ran and the November
  --    grant broke it, so it is worth asserting again rather than assuming.
  select string_agg(r.key || ' ' || p.resource || ':' || p.action, ', ')
  into v_bad
  from iam.role_permissions rp
  join iam.roles r on r.id = rp.role_id
  join iam.permissions p on p.id = rp.permission_id
  where p.classification_ceiling = 'STRICTLY_RESTRICTED'
    and r.key <> 'administrator'
    and r.key not like 'e2e_role_%';

  if v_bad is not null then
    raise exception
      'these role grants still reach STRICTLY_RESTRICTED, which PRD 16 allows only for the Administrator: %',
      v_bad;
  end if;

  -- 4. The Administrator still holds its wildcard. That grant is the entire
  --    mechanism by which anybody can administer the platform, and the delete
  --    above was written broadly enough to have taken it.
  if not exists (
    select 1
    from iam.role_permissions rp
    join iam.roles r on r.id = rp.role_id
    join iam.permissions p on p.id = rp.permission_id
    where r.key = 'administrator' and p.resource = '*' and p.action = '*'
  ) then
    raise exception
      'the Administrator has lost its wildcard, which would leave the platform with no administrator at all';
  end if;

  -- 5. The Manager can still do the job. Every one of these was held
  --    explicitly as well as through the wildcard, so losing any of them means
  --    the delete matched more than it was meant to.
  select count(*) into v_count
  from (values ('cases', 'view'), ('cases', 'edit'), ('cases', 'approve'),
               ('clients', 'edit'), ('engagements', 'approve'),
               ('reports', 'approve'), ('tasks', 'assign')) as needed(resource, action)
  where not exists (
    select 1
    from iam.role_permissions rp
    join iam.roles r on r.id = rp.role_id
    join iam.permissions p on p.id = rp.permission_id
    where r.key = 'manager'
      and p.resource = needed.resource
      and p.action = needed.action
  );

  if v_count > 0 then
    raise exception
      'the Manager lost % ordinary permission(s) it held explicitly, so this removed more than the wildcard and the three deletes',
      v_count;
  end if;

  -- 6. The catalogue survives, so any of the four can be granted again
  --    without a migration.
  if not exists (
    select 1 from iam.permissions where resource = '*' and action = '*'
  ) or (select count(*) from iam.permissions where action = 'delete') < 3 then
    raise exception
      'a catalogue row was removed rather than a grant, so the permission can no longer be given back';
  end if;
end $$;
