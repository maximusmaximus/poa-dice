create table if not exists poa_vault (
  key text primary key,
  doc jsonb not null,
  updated_at timestamptz not null default now()
);
