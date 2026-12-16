import { describe, expect, it } from 'vitest';
import { computeStaleBaseline, dedupeSorted } from '../harness/profile-loader.mjs';
import { auditCumulativeSqlSecurity } from '../verify-db-security.mjs';
import { buildCumulativeSqlState } from '../harness/sql-parser.mjs';

describe('Ratchet Auto-Shrink (computeStaleBaseline & dedupeSorted)', () => {
  it('dedupeSorted normalizes slashes, removes duplicates, and sorts lexicographically', () => {
    expect(dedupeSorted(['b\\x', 'a', 'b/x', '', null, 'a'])).toEqual(['a', 'b/x']);
  });

  it('detects stale baseline entries that no longer trigger and counts duplicates', () => {
    const baseline = [
      'RULE_A:file1.ts',
      'RULE_A:file1.ts', // duplicate
      'RULE_B:fixed_file.ts', // stale (fixed!)
    ];
    const active = ['RULE_A:file1.ts'];

    const res = computeStaleBaseline(baseline, active);
    expect(res.staleEntries).toEqual(['RULE_B:fixed_file.ts']);
    expect(res.duplicateCount).toBe(1);
    expect(res.uniqueBaseline).toEqual(['RULE_A:file1.ts', 'RULE_B:fixed_file.ts']);
  });

  it('respects ignorePrefixes (e.g., DB_LOST_SECURITY_DEFINER in --live mode)', () => {
    const baseline = [
      'DB_LOST_SECURITY_DEFINER:old_fn()',
      'DB_PII_OPEN_RLS:profiles::open_pol',
    ];
    const active = [];
    const res = computeStaleBaseline(baseline, active, {
      ignorePrefixes: ['DB_LOST_SECURITY_DEFINER:'],
    });
    expect(res.staleEntries).toEqual(['DB_PII_OPEN_RLS:profiles::open_pol']);
  });

  it('flags stale entries in auditCumulativeSqlSecurity when a baselined SQL hole is fixed', () => {
    const state = buildCumulativeSqlState([
      {
        file: '001_fixed.sql',
        sql: `
          CREATE OR REPLACE FUNCTION public.safe_rpc()
          RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$ BEGIN END; $$;
          REVOKE ALL ON FUNCTION public.safe_rpc() FROM PUBLIC, anon;
        `,
      },
    ]);

    const profile = {
      overrides: {},
      baseline: {
        dbSecurity: ['DB_SEARCH_PATH_MISSING:safe_rpc()'],
      },
    };

    const res = auditCumulativeSqlSecurity(state, profile);
    expect(res.violations).toHaveLength(0);
    expect(res.baselined).toHaveLength(0);
    expect(res.staleBaseline).toEqual(['DB_SEARCH_PATH_MISSING:safe_rpc()']);
  });
});
