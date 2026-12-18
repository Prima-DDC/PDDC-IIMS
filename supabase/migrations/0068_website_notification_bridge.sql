-- PDDC IIMS 0068 : one notification bell for both systems.
--
-- WHY THIS EXISTS
-- The same people use both systems with the same account, and each had its own
-- bell. An officer assigned a case here learned about it only by opening this
-- app, which is precisely the person who is out of the office. Identity is
-- already shared (iam.users.id = public.profiles.id = auth.users.id), so the
-- alerts can be too.
--
-- WHY THIS IS SAFE TO DO AT ALL
-- public.notifications is strictly own-row: the only policies on it are
-- `user_id = auth.uid()` for select and for update, and there is no
-- administrator read-all. A notification mirrored there is therefore readable
-- by exactly the person it was addressed to here, and by nobody else. That
-- property is what this migration depends on; if the website ever adds a
-- read-all policy to that table, this bridge has to be reconsidered.
--
-- WHAT CROSSES
-- The subject line and a link, and nothing else. `detail` never crosses: it is
-- the sentence that says what happened, and it is the one part likely to name
-- something. On a notification about a case classified above CONFIDENTIAL even
-- the subject line is replaced (PRD 7.4). The body says where to read it.
--
-- READ STATE
-- One way, like everything else here. Reading it in the IIMS marks the mirror
-- read; reading the mirror on the website marks only the mirror, because the
-- website holds no privilege in `notify` and giving it one would invert the
-- direction of this whole bridge. The link goes to the IIMS, so the ordinary
-- path (click, read, done) syncs itself.

-- ---------------------------------------------------------------------------
-- The website's half has to be in place first.
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'notifications'
      and column_name = 'iims_notification_id'
  ) then
    raise exception
      'public.notifications has no bridge column yet. Apply prima-website-2.0 '
      'migration 0024_iims_bridge_tasks_and_inbox.sql (npm run db:migrate in '
      'that repo) before this one.';
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Pushing one notification outward. Idempotent on iims_notification_id.
-- ---------------------------------------------------------------------------
create or replace function notify.publish_notification_to_website(
  p_notification uuid
)
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  v_note     record;
  v_title    text;
begin
  select
    n.id,
    n.recipient_id,
    n.title,
    n.link,
    n.read_at,
    n.in_app_suppressed,
    coalesce(lv.rank, 3) > 3 as withheld
  into v_note
  from notify.notifications n
  left join casework.cases c on c.id = n.case_id
  left join iam.classification_levels lv on lv.code = c.classification
  where n.id = p_notification;

  if not found then
    return;
  end if;

  -- Suppressed in this app's own bell means suppressed everywhere: the point
  -- of the flag is that somebody has been told another way.
  if v_note.in_app_suppressed then
    delete from public.notifications where iims_notification_id = v_note.id;
    return;
  end if;

  -- public.notifications.user_id is a foreign key into public.profiles. A
  -- recipient who exists only in iam gets no mirror rather than a failed
  -- write, exactly as with the case and task assignees.
  if not exists (select 1 from public.profiles where id = v_note.recipient_id) then
    return;
  end if;

  v_title := case
    when v_note.withheld then 'A notification about a restricted case'
    else v_note.title
  end;

  insert into public.notifications (
    user_id, title, body, link, read, iims_notification_id
  ) values (
    v_note.recipient_id,
    v_title,
    'Raised in the PDDC IIMS. Open it there to read the detail.',
    v_note.link,
    v_note.read_at is not null,
    v_note.id
  )
  on conflict (iims_notification_id) where iims_notification_id is not null
  do update set
    title = excluded.title,
    link  = excluded.link,
    -- Never un-reads the mirror: somebody who dismissed it on the website
    -- should not have it come back because this republished.
    read  = notifications.read or excluded.read;
end
$$;

comment on function notify.publish_notification_to_website(uuid) is
  'Mirrors the subject line and link of one notification to '
  'public.notifications, which is own-row only. Idempotent. Detail never '
  'crosses. Called by trigger.';

-- ---------------------------------------------------------------------------
-- The trigger.
-- ---------------------------------------------------------------------------
create or replace function notify.publish_notification_row_to_website()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
begin
  perform notify.publish_notification_to_website(new.id);
  return null; -- AFTER trigger: the return value is discarded
end
$$;

drop trigger if exists notifications_publish_to_website on notify.notifications;
create trigger notifications_publish_to_website
  after insert or update of read_at, in_app_suppressed
  on notify.notifications
  for each row
  execute function notify.publish_notification_row_to_website();

-- ---------------------------------------------------------------------------
-- Backfill. Publishing is idempotent, so this is safe to re-run.
-- ---------------------------------------------------------------------------
do $$
declare
  v_note  record;
  v_count int := 0;
begin
  for v_note in
    select id from notify.notifications order by created_at
  loop
    perform notify.publish_notification_to_website(v_note.id);
    v_count := v_count + 1;
  end loop;
  raise notice 'Mirrored % existing notification(s) to the website bell.', v_count;
end
$$;

grant execute on function notify.publish_notification_to_website(uuid) to iims_app;
