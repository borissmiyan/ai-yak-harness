import { describe, expect, it } from 'vitest';
import { auditSyncAndStorage } from '../verify-sync-and-storage.mjs';

describe('Sync & Storage Hygiene Gate v4 (verify-sync-and-storage.mjs)', () => {
  it('flags uncleaned localStorage keys while allowing uiOnly keys and prefix-cleaned keys', () => {
    const res = auditSyncAndStorage(
      [
        {
          relPath: 'src/feature.ts',
          content: `
            localStorage.setItem('i18nextLng', 'ru');
            localStorage.setItem('yak_voice_session:1', 'x');
            localStorage.setItem('secret_user_cache', 'leak');
          `,
        },
        {
          relPath: 'src/core/store/authStore.ts',
          content: `if (k.startsWith('yak_voice_session:')) localStorage.removeItem(k);`,
        },
      ],
      {
        profile: {
          detected: { frontend: { resetLocations: ['src/core/store/authStore.ts'] } },
          overrides: { uiOnlyStorageKeys: ['i18nextLng'] },
        },
      }
    );

    expect(res.violations.map(v => v.key)).toEqual(['STORAGE_KEY_NOT_CLEANED:secret_user_cache']);
  });

  it('catches partitioned table upsert missing its partition key in onConflict', () => {
    const res = auditSyncAndStorage(
      [
        {
          relPath: 'src/services/badSync.ts',
          content: `await supabase.from('budgets').upsert(row, { onConflict: 'id' });`,
        },
        {
          relPath: 'src/services/goodSync.ts',
          content: `await supabase.from('budgets').upsert(row, { onConflict: 'month,id' });`,
        },
      ],
      {
        partitionedTables: new Map([['budgets', 'month']]),
      }
    );

    expect(res.violations.map(v => v.key)).toEqual(['PARTITION_ONCONFLICT_MISSING_KEY:src/services/badSync.ts:budgets']);
  });

  it('flags uncleaned sessionStorage keys and Dexie tables when no global clear exists', () => {
    const res = auditSyncAndStorage(
      [
        {
          relPath: 'src/hooks/invite.ts',
          content: `sessionStorage.setItem('yak_pending_token', 'abc');`,
        },
        {
          relPath: 'src/db/db.ts',
          content: `this.version(1).stores({ accounts: 'id', transactions: 'id' });`,
        },
        {
          relPath: 'src/core/store/authStore.ts',
          content: `localStorage.removeItem('x');`,
        },
      ],
      {
        profile: {
          detected: { frontend: { resetLocations: ['src/core/store/authStore.ts'] } },
          overrides: {},
          baseline: {},
        },
      }
    );
    expect(res.violations.map(v => v.rule)).toEqual([
      'SESSION_STORAGE_KEY_NOT_CLEANED',
      'DEXIE_TABLE_NOT_CLEANED',
      'DEXIE_TABLE_NOT_CLEANED',
    ]);
  });
});
