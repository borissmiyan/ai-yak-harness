import { describe, expect, it } from 'vitest';
import { validateSmokeSqlSafety, verifySqlSmoke } from '../verify-sql-smoke.mjs';

describe('Executable SQL Smoke Gate (verify-sql-smoke.mjs)', () => {
  it('accepts a valid BEGIN ... DO $$ ... END $$; ... ROLLBACK; smoke script', () => {
    const sql = `
      -- Leading comment with word COMMIT inside should be ignored
      BEGIN;
      DO $$
      BEGIN
        PERFORM 1;
      END $$;
      ROLLBACK;
    `;
    const res = validateSmokeSqlSafety(sql, 'valid.sql');
    expect(res.ok).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('rejects scripts containing top-level COMMIT or END TRANSACTION', () => {
    const withCommit = `BEGIN; SELECT 1; COMMIT; ROLLBACK;`;
    expect(validateSmokeSqlSafety(withCommit).ok).toBe(false);

    const withEnd = `BEGIN; SELECT 1; END TRANSACTION; ROLLBACK;`;
    expect(validateSmokeSqlSafety(withEnd).ok).toBe(false);
  });

  it('rejects scripts with statements after ROLLBACK or missing BEGIN', () => {
    expect(validateSmokeSqlSafety('SELECT 1; ROLLBACK;').ok).toBe(false);
    expect(validateSmokeSqlSafety('BEGIN; ROLLBACK; SELECT 1;').ok).toBe(false);
  });

  it('executes psql runner via DI when dbUrl is provided and fails closed on --require-db without dbUrl', () => {
    const executed = [];
    const okRes = verifySqlSmoke({
      rootDir: process.cwd(),
      file: 'supabase/tests/harness_runner_selftest.sql',
      dbUrl: 'postgresql://user:pass@localhost:5432/testdb',
      execPsqlFn: (_url, fp) => executed.push(fp),
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.executed).toBe(true);
    expect(executed).toHaveLength(1);

    const failRes = verifySqlSmoke({
      rootDir: process.cwd(),
      file: 'supabase/tests/harness_runner_selftest.sql',
      dbUrl: '',
      requireDb: true,
    });
    expect(failRes.ok).toBe(false);
  });
});
