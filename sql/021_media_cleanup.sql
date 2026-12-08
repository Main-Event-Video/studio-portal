-- 021: Media cleanup (Josh 12/7/2026, approved). 90 days after a client's
-- event date, the portal asks Josh/Robyn to delete what the client uploaded
-- (photos, videos and their crops). Nothing is deleted until an admin clicks
-- Approve delete. Rough cuts, finals, the account and the character build stay.
-- One row per client once it has been asked about. Server routes only.
create table if not exists public.studio_media_cleanup (
  client_id uuid primary key references public.studio_clients(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'postponed', 'kept', 'deleted')),
  notified_at timestamptz,          -- when info@ was last emailed about it
  ask_after date,                   -- postponed: ask again on/after this day
  decided_by text,                  -- admin email that clicked the button
  decided_at timestamptz,
  files_deleted integer,
  bytes_deleted bigint,
  created_at timestamptz not null default now()
);
alter table public.studio_media_cleanup enable row level security;
grant select, insert, update, delete on table public.studio_media_cleanup to service_role;
