// Every test starts without remembered changes: the repeat guard (src/nshift/guards.ts) is process-wide.
import { beforeEach } from 'vitest';
import { forgetChanges } from '../src/nshift/guards.js';

beforeEach(() => {
  forgetChanges();
});
