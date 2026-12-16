import { describe, expect, it } from 'vitest';
import {
  auditEdgeContracts,
  extractInvocations,
  extractTopLevelObjectKeys,
} from '../verify-edge-contracts.mjs';

describe('Client <-> Edge Function Contract & Spoofing Gate', () => {
  it('extracts function name stripping ?query and /subpath including template literals', () => {
    const code = `
      await supabase.functions.invoke('telegram-auth-deep-link?action=init-link', { body: { token } });
      await supabase.functions.invoke(\`telegram-auth-deep-link?action=\${act}\`, { body: { code: '123' } });
      await supabase.functions.invoke('get-shared-debt/v1', { body: { shareToken } });
    `;
    const calls = extractInvocations(code);
    expect(calls.map(c => c.fnName)).toEqual([
      'telegram-auth-deep-link',
      'telegram-auth-deep-link',
      'get-shared-debt',
    ]);
    expect(calls[0].bodyKeys).toEqual(['token']);
    expect(calls[1].bodyKeys).toEqual(['code']);
    expect(calls[2].bodyKeys).toEqual(['shareToken']);
  });

  it('extractTopLevelObjectKeys ignores nested object keys and skips spread objects', () => {
    expect(extractTopLevelObjectKeys('{ a: 1, nested: { innerKey: 2 }, b }')).toEqual(['a', 'nested', 'b']);
    expect(extractTopLevelObjectKeys('{ ...payload, a: 1 }')).toBeNull();
  });

  it('flags EC_UNKNOWN_FUNCTION when invoking non-existent Edge Function', () => {
    const res = auditEdgeContracts({
      clientFiles: [
        { relPath: 'src/api/foo.ts', content: `supabase.functions.invoke('ghost-fn', { body: { x: 1 } });` },
      ],
      edgeFiles: [
        { relPath: 'supabase/functions/real-fn/index.ts', content: `const { x } = await req.json();` },
      ],
      profile: {},
    });
    expect(res.violations.some(v => v.rule === 'EC_UNKNOWN_FUNCTION' && v.key.includes('ghost-fn'))).toBe(true);
  });

  it('flags EC_BODY_KEY_MISMATCH when client sends key unread by Edge Function (including req.text support)', () => {
    const res = auditEdgeContracts({
      clientFiles: [
        {
          relPath: 'src/api/debt.ts',
          content: `supabase.functions.invoke('get-shared-debt', { body: { shareToken, phantomKey: 1 } });`,
        },
      ],
      edgeFiles: [
        {
          relPath: 'supabase/functions/get-shared-debt/index.ts',
          content: `const raw = await req.text(); const { shareToken } = JSON.parse(raw);`,
        },
      ],
      profile: {},
    });
    expect(res.violations.map(v => v.key)).toEqual([
      'EC_BODY_KEY_MISMATCH:src/api/debt.ts:get-shared-debt:phantomKey',
    ]);
  });

  it('flags EC_CLIENT_BODY_SPOOFING when untrusted body.userId goes straight into .insert/.rpc without guard', () => {
    const res = auditEdgeContracts({
      clientFiles: [],
      edgeFiles: [
        {
          relPath: 'supabase/functions/award-bonus/index.ts',
          content: `
            const { userId, amount_xp } = await req.json();
            await supabaseAdmin.from('profiles').update({ xp: amount_xp }).eq('id', userId);
          `,
        },
      ],
      profile: {},
    });
    expect(res.violations.some(v => v.rule === 'EC_CLIENT_BODY_SPOOFING')).toBe(true);
  });

  it('allows spoofable field when Edge Function validates it against authenticated user.id', () => {
    const res = auditEdgeContracts({
      clientFiles: [],
      edgeFiles: [
        {
          relPath: 'supabase/functions/create-split-mirror-debts/index.ts',
          content: `
            const { senderId } = await req.json();
            if (senderId && senderId !== user.id) return new Response('Forbidden', { status: 403 });
            await supabaseAdmin.from('debts').insert({ user_id: user.id });
          `,
        },
      ],
      profile: {},
    });
    expect(res.violations).toHaveLength(0);
  });
});
