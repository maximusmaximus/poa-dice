create table if not exists poa_dice_docs (
  key text primary key,
  doc jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists poa_dice_claims (
  key text primary key,
  value jsonb not null,
  created_at timestamptz not null default now()
);
