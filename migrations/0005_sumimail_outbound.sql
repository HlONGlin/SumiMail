-- All sending stays off until an administrator explicitly enables it.
CREATE TABLE outbound_policy (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  mode TEXT NOT NULL CHECK(mode IN ('off','verified','paid')),
  targets TEXT NOT NULL,
  cap INTEGER NOT NULL CHECK(cap BETWEEN 1 AND 100000),
  revision INTEGER NOT NULL
);
INSERT INTO outbound_policy VALUES (1, 'off', '[]', 100, 0);
-- Reservations survive mailbox removal, delivery errors and plan changes.
CREATE TABLE outbound_attempt (id TEXT PRIMARY KEY NOT NULL, month TEXT NOT NULL);
CREATE INDEX outbound_month ON outbound_attempt(month);
