-- Travia session storage. The app talks to these tables only from the server,
-- with the project's secret key. Row level security is on with no policies,
-- so the public (anon / publishable) key cannot read or write them.

create table if not exists public.sessions (
  id text primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  state jsonb not null
);

create table if not exists public.segments (
  id bigint generated always as identity primary key,
  session_id text not null references public.sessions(id) on delete cascade,
  phase text not null,
  text text not null,
  round integer not null default 0,
  variation_id text,
  question text,
  section text,
  at double precision not null
);

create index if not exists segments_session_id_idx on public.segments (session_id, id);
create index if not exists sessions_updated_at_idx on public.sessions (updated_at desc);

alter table public.sessions enable row level security;
alter table public.segments enable row level security;
