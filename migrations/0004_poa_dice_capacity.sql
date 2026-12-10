create table if not exists poa_dice_capacity (
  scope text primary key
);

create table if not exists poa_dice_reservations (
  scope text not null,
  key text not null,
  micros bigint not null,
  expires_at timestamptz not null,
  primary key (scope, key)
);
