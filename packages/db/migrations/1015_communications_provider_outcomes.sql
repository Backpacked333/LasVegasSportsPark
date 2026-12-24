-- 1015_communications_provider_outcomes.sql
-- Communications module: what a real messaging provider needs recorded (SPK-COMMS-004, §4.11,
-- §4.12; DEC-020). Four facts:
--
-- 1. `delivery_attempts.send_tries`: how often the provider has answered "try again later" (rate
--    limit, outage) for this attempt. The attempt stays one row and keeps its id, which is the
--    idempotency key handed to the provider, so a repeated hand-off can never become a second
--    message. Bounded by the communication policy; after that the attempt fails for good.
-- 2. `delivery_attempts.address_hash`: the SHA-256 of the email address or phone number the attempt
--    was handed to, never the address itself (contact points stay in identity). A bounce or spam
--    complaint names the attempt; this says which address it was about even when the person has
--    changed it since.
-- 3. `undeliverable_addresses`: an address the provider reported as dead (`bounced`,
--    `suppressed`) or whose owner reported our mail as spam (`complained`). Later sends to it are
--    refused before the provider is called. One row per address and channel, by hash only.
-- 4. `push_receipts`: a push service answers a hand-off per device at once and says later whether
--    Apple or Google took the message. One row per device and attempt until that answer is read,
--    so a dead device is retired (SPK-UX-001) and an attempt no device took is recorded as failed.

alter table delivery_attempts
  add column send_tries integer not null default 0 check (send_tries between 0 and 100),
  add column address_hash text check (address_hash is null or address_hash ~ '^[0-9a-f]{64}$');

create table undeliverable_addresses (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  channel text not null check (channel in ('email', 'sms')),
  address_hash text not null check (address_hash ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('bounced', 'suppressed', 'complained')),
  provider text not null check (length(provider) between 1 and 100),
  delivery_attempt_id uuid not null,
  reported_at timestamptz not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, channel, address_hash),
  foreign key (organization_id, delivery_attempt_id) references delivery_attempts (organization_id, id)
);
create trigger undeliverable_addresses_touch before update on undeliverable_addresses
  for each row execute function touch_updated_at();

create table push_receipts (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  delivery_attempt_id uuid not null,
  push_device_id uuid not null,
  provider text not null check (length(provider) between 1 and 100),
  receipt_id text not null check (length(receipt_id) between 1 and 200),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected', 'expired')),
  -- What the push service said when it did not take the message (`DeviceNotRegistered`, ...).
  problem text check (problem is null or length(problem) between 1 and 200),
  sent_at timestamptz not null,
  check_after timestamptz not null,
  settled_at timestamptz,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (provider, receipt_id),
  unique (organization_id, delivery_attempt_id, push_device_id),
  foreign key (organization_id, delivery_attempt_id) references delivery_attempts (organization_id, id),
  foreign key (organization_id, push_device_id) references push_devices (organization_id, id),
  check ((status = 'pending') = (settled_at is null)),
  check (status <> 'rejected' or problem is not null),
  check (check_after >= sent_at)
);
create index push_receipts_due_idx on push_receipts (check_after) where status = 'pending';
create trigger push_receipts_touch before update on push_receipts
  for each row execute function touch_updated_at();
