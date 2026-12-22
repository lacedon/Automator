import type { Core } from '@core/index';

// Shared between the test files' `vi.mock('../../lib/core')` and the harness, without an import cycle.
export const holder: { core: Core | null } = { core: null };
