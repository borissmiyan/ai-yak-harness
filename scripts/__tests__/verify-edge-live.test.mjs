import { describe, expect, it } from 'vitest';
import { auditLiveEdgeResponses } from '../verify-edge-live.mjs';

describe('verify-edge-live (AI Yak Harness v6)', () => {
    it('passes when protected function returns 401 and public function passes OPTIONS', () => {
        const { violations } = auditLiveEdgeResponses([
            { fnName: 'delete-account', isPublic: false, skipPost: false, optionsStatus: 200, corsHeader: '*', postStatus: 401 },
            { fnName: 'request-dev-access', isPublic: true, skipPost: false, optionsStatus: 200, corsHeader: '*', postStatus: null },
        ]);
        expect(violations).toHaveLength(0);
    });

    it('flags 500 or 200 auth bypass on protected function and 404 on OPTIONS', () => {
        const { violations } = auditLiveEdgeResponses([
            { fnName: 'broken-fn', isPublic: false, skipPost: false, optionsStatus: 200, corsHeader: '*', postStatus: 500 },
            { fnName: 'leaking-fn', isPublic: false, skipPost: false, optionsStatus: 200, corsHeader: '*', postStatus: 200 },
            { fnName: 'undeployed-fn', isPublic: true, skipPost: false, optionsStatus: 404, corsHeader: '', postStatus: null },
        ]);
        expect(violations.map(v => v.rule)).toEqual([
            'EDGE_LIVE_500_ON_UNAUTH',
            'EDGE_LIVE_AUTH_BYPASS',
            'EDGE_LIVE_OPTIONS_FAILED',
        ]);
    });
});
