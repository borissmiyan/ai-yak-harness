import { describe, it, expect } from 'vitest';
import { auditSchemaQueries } from '../verify-db-schema-queries.mjs';

describe('verify-db-schema-queries: table-keyed selections dictionary parity', () => {
  const tableCols = new Map([
    ['debts', new Set(['id', 'user_id', 'person', 'amount', 'updated_at', 'deleted'])],
    ['transactions', new Set(['id', 'user_id', 'amount', 'updated_at', 'deleted'])],
  ]);

  it('flags unknown column inside SyncService-style selections map', () => {
    const files = [
      {
        relPath: 'src/services/SyncService.ts',
        content: `
          const selections: { [key: string]: string } = {
            debts: 'id, user_id, person, metadata, updated_at, deleted',
            transactions: 'id, user_id, amount, updated_at, deleted, savings_goal:savings_goals(name)',
          };
          const select = selections[table] || '*';
          await supabase.from(table).select(select);
        `,
      },
    ];

    const res = auditSchemaQueries(files, tableCols, {});
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0].rule).toBe('SCHEMA_QUERY_UNKNOWN_COLUMN');
    expect(res.violations[0].key).toContain('debts.metadata');
  });

  it('passes when all columns in selections map exist (including nested PostgREST embeds)', () => {
    const withMetadata = new Map([
      ['debts', new Set(['id', 'user_id', 'person', 'metadata', 'updated_at', 'deleted'])],
      ['transactions', new Set(['id', 'user_id', 'amount', 'updated_at', 'deleted'])],
    ]);

    const files = [
      {
        relPath: 'src/services/SyncService.ts',
        content: `
          const selections: { [key: string]: string } = {
            debts: 'id, user_id, person, metadata, updated_at, deleted',
            transactions: 'id, user_id, amount, updated_at, deleted, savings_goal:savings_goals(name)',
          };
          const select = selections[table] || '*';
          await supabase.from(table).select(select);
        `,
      },
    ];

    const res = auditSchemaQueries(files, withMetadata, {});
    expect(res.violations).toHaveLength(0);
  });

  it('ignores non-select dictionaries and interpolated templates', () => {
    const files = [
      {
        relPath: 'src/features/debts/labels.ts',
        content: `
          const labels: Record<string, string> = {
            debts: 'one, two, three',
          };
        `,
      },
      {
        relPath: 'src/services/DynamicSync.ts',
        content: `
          const selections: Record<string, string> = {
            debts: \`id, \${dynamicCol}, updated_at\`,
          };
          await supabase.from(table).select(selections[table]);
        `,
      },
    ];

    const res = auditSchemaQueries(files, tableCols, {});
    expect(res.violations).toHaveLength(0);
  });
});
