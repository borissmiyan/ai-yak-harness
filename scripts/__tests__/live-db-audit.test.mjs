import { describe, expect, it } from 'vitest';
import {
  buildLiveSqlStateFromCatalogRows,
  runLiveDbSecurityAudit,
} from '../harness/live-db-audit.mjs';
import { auditCumulativeSqlSecurity } from '../verify-db-security.mjs';

describe('Live DB Catalog Audit (live-db-audit.mjs)', () => {
  it('treats proacl = null as PUBLIC EXECUTE allowed and catches DB_PUBLIC_EXEC_NOT_REVOKED', () => {
    const state = buildLiveSqlStateFromCatalogRows({
      functions: [
        {
          name: 'dangerous_rpc',
          raw_args: 'p_user_id uuid',
          return_type: 'void',
          is_security_definer: true,
          proconfig: ['search_path=public, pg_temp'],
          proacl: null, // PostgreSQL default = PUBLIC has EXECUTE!
          body: 'BEGIN DELETE FROM profiles WHERE id = p_user_id; END;',
        },
      ],
      policies: [],
      triggers: [],
    });

    const res = auditCumulativeSqlSecurity(state, { overrides: {}, baseline: { dbSecurity: [] } });
    expect(res.violations.map(v => v.rule)).toContain('DB_PUBLIC_EXEC_NOT_REVOKED');
    expect(res.violations.map(v => v.rule)).toContain('DB_IDOR_MISSING_AUTH_UID');
    // Signature must match sql-parser.mjs normalized format: fn(uuid)
    expect(res.violations[0].key).toContain('dangerous_rpc(uuid)');
  });

  it('normalizes parenthesized pg_policies.qual "(true)" and catches DB_PII_OPEN_RLS', () => {
    const state = buildLiveSqlStateFromCatalogRows({
      functions: [],
      policies: [
        {
          table: 'profiles',
          name: 'open_read',
          command: 'SELECT',
          qual: '(true)',
          with_check: '',
        },
      ],
      triggers: [],
    });

    const res = auditCumulativeSqlSecurity(state, {
      overrides: { piiTables: ['profiles'] },
      baseline: { dbSecurity: [] },
    });
    expect(res.violations.map(v => v.key)).toEqual(['DB_PII_OPEN_RLS:profiles::open_read']);
  });

  it('passes when SECURITY DEFINER RPC revokes PUBLIC, pins search_path, checks auth.uid(), and guards server columns', async () => {
    const res = await runLiveDbSecurityAudit({
      profile: {
        overrides: {
          piiTables: ['profiles'],
          serverOwnedColumns: { profiles: ['is_premium'] },
        },
        baseline: {
          // Historical DB_LOST_SECURITY_DEFINER must NOT fail --strict-ratchet in --live mode
          dbSecurity: ['DB_LOST_SECURITY_DEFINER:legacy_fn()'],
        },
      },
      strictRatchet: true,
      queryCatalogFn: async () => ({
        functions: [
          {
            name: 'safe_user_rpc',
            raw_args: 'p_user_id uuid',
            return_type: 'void',
            is_security_definer: true,
            proconfig: ['search_path=public, pg_temp'],
            proacl: ['postgres=X/postgres', 'authenticated=X/postgres'],
            body: 'BEGIN IF p_user_id <> auth.uid() THEN RAISE EXCEPTION \'denied\'; END IF; END;',
          },
        ],
        policies: [
          { table: 'profiles', name: 'own_read', command: 'SELECT', qual: '(id = auth.uid())', with_check: '' },
        ],
        triggers: [
          {
            name: 'trg_guard_profiles',
            table: 'profiles',
            tgtype: 18, // BEFORE (2) + UPDATE (16)
            function_name: 'fn_guard_profiles',
            function_body: 'BEGIN NEW.is_premium := OLD.is_premium; RETURN NEW; END;',
          },
        ],
      }),
    });

    expect(res.ok).toBe(true);
    expect(res.violations).toHaveLength(0);
    expect(res.staleBaseline).toHaveLength(0);
  });

  it('fails closed when --live is requested without credentials, and skips softly when allowMissingCreds is true', async () => {
    const prevDb = process.env.DATABASE_URL;
    const prevSupa = process.env.SUPABASE_DB_URL;
    const prevTok = process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.DATABASE_URL;
    delete process.env.SUPABASE_DB_URL;
    delete process.env.SUPABASE_ACCESS_TOKEN;

    try {
      const strictRes = await runLiveDbSecurityAudit({
        profile: { overrides: {}, baseline: {} },
        allowMissingCreds: false,
        disableCliFallback: true,
      });
      expect(strictRes.ok).toBe(false);
      expect(strictRes.skipped).toBe(true);

      const softRes = await runLiveDbSecurityAudit({
        profile: { overrides: {}, baseline: {} },
        allowMissingCreds: true,
        disableCliFallback: true,
      });
      expect(softRes.ok).toBe(true);
      expect(softRes.skipped).toBe(true);
    } finally {
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
      if (prevSupa !== undefined) process.env.SUPABASE_DB_URL = prevSupa;
      if (prevTok !== undefined) process.env.SUPABASE_ACCESS_TOKEN = prevTok;
    }
  });

  it('allows USING (true) on PII table ONLY when roles is strictly [service_role], and blocks public or mixed roles', async () => {
    const res = await runLiveDbSecurityAudit({
      profile: {
        overrides: { piiTables: ['gift_claims'], serverOwnedColumns: {} },
        baseline: {},
      },
      queryCatalogFn: async () => ({
        functions: [],
        policies: [
          { table: 'gift_claims', name: 'svc_only', command: 'ALL', roles: ['service_role'], qual: 'true', with_check: 'true' },
          { table: 'gift_claims', name: 'mixed_roles', command: 'SELECT', roles: ['service_role', 'authenticated'], qual: 'true', with_check: '' },
          { table: 'gift_claims', name: 'public_open', command: 'SELECT', roles: ['public'], qual: '(true)', with_check: '' },
        ],
        triggers: [],
      }),
    });

    expect(res.ok).toBe(false);
    const keys = res.violations.map(v => v.key);
    expect(keys).not.toContain('DB_PII_OPEN_RLS:gift_claims::svc_only');
    expect(keys).toContain('DB_PII_OPEN_RLS:gift_claims::mixed_roles');
    expect(keys).toContain('DB_PII_OPEN_RLS:gift_claims::public_open');
  });
});
