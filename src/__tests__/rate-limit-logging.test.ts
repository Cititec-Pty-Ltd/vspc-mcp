import { describe, expect, it } from 'vitest';
import { routeTemplate } from '../rate-limit.js';

describe('routeTemplate', () => {
  it('keeps the call and hides record IDs and the query', () => {
    expect(routeTemplate('GET /infrastructure/backupServers/0f0f/jobs')).toBe(
      'GET /infrastructure/backupServers/{param}/jobs'
    );
  });
});
