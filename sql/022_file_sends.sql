-- 022: Send files (Josh 12/9/2026, mockup approved). Send a client ANY files
-- (songs, videos, photos, PDFs, zips) on one no-login page, optionally asking
-- them to pick one ("Music Options"). Server routes only.
create table if not exists public.studio_file_sends (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.studio_clients(id) on delete cascade,
  title text not null,
  note text,
  ask_pick boolean not null default false,
  sent_to text,
  created_at timestamptz not null default now(),
  opened_at timestamptz,
  picked_item_id uuid,
  picked_at timestamptz
);
create index if not exists studio_file_sends_client_idx on public.studio_file_sends (client_id, created_at desc);
create table if not exists public.studio_file_send_items (
  id uuid primary key default gen_random_uuid(),
  send_id uuid not null references public.studio_file_sends(id) on delete cascade,
  ord integer not null default 0,
  label text not null,
  filename text,
  r2_key text not null,
  content_type text,
  size_bytes bigint
);
create index if not exists studio_file_send_items_send_idx on public.studio_file_send_items (send_id, ord);
alter table public.studio_file_sends enable row level security;
alter table public.studio_file_send_items enable row level security;
grant select, insert, update, delete on table public.studio_file_sends to service_role;
grant select, insert, update, delete on table public.studio_file_send_items to service_role;
