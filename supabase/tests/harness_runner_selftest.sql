-- Self-test fixture for AI Yak Harness v3 Executable SQL Smoke Gate.
-- Runs cleanly on vanilla PostgreSQL 17 in CI to verify psql execution,
-- ON_ERROR_STOP=1 behavior, and strict transactional ROLLBACK hygiene.

BEGIN;

CREATE TEMP TABLE _harness_smoke_probe (
  id uuid PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('active', 'expired', 'canceled'))
) ON COMMIT DROP;

INSERT INTO _harness_smoke_probe (id, status)
VALUES ('00000000-0000-0000-0000-000000000001', 'active');

DO $$
DECLARE
  v_count integer;
BEGIN
  UPDATE _harness_smoke_probe
  SET status = 'expired'
  WHERE id = '00000000-0000-0000-0000-000000000001';

  SELECT count(*) INTO v_count
  FROM _harness_smoke_probe
  WHERE status = 'expired';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Harness SQL smoke self-test assertion failed: expected 1 row, got %', v_count;
  END IF;
END $$;

ROLLBACK;
