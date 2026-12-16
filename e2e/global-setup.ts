// e2e/global-setup.ts

import { resetErrorBacklog } from './fixtures/errorBacklogLogger';

export default async function globalSetup(): Promise<void> {
    resetErrorBacklog();
}
