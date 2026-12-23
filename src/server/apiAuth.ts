/**
 * Developer API key helpers. Authentication, scope checks and metering now run
 * through the unified auth middleware (see src/server/auth.ts).
 */

import crypto from 'crypto';

export function hashApiKey(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext).digest('hex');
}

export { requiredScopeForRequest } from './auth';
