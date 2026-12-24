import { describe, it, expect } from 'vitest';
import {
  normalizeLimits,
  countLimitedInserts,
  planLimitChecks,
  planLimitError,
} from './limits.js';

describe('managed limits — normalizeLimits', () => {
  it('keeps finite non-negative numbers and floors fractions', () => {
    expect(normalizeLimits({ users: 10, companies: '2', maxTokensPerRequest: 4096 })).toEqual({ users: 10, companies: 2 });
    expect(normalizeLimits({ users: 2.9 })).toEqual({ users: 2 });
    expect(normalizeLimits({ users: 0 })).toEqual({ users: 0 });
  });

  it('normalizes and counts branches plan limits too', () => {
    expect(normalizeLimits({ branches: '3', users: 5 })).toEqual({ branches: 3, users: 5 });
    expect(countLimitedInserts([
      'INSERT INTO branches (company_id, name) VALUES ($1, $2)',
      'insert into public."branches" (company_id, name) values ($1, $2)',
    ])).toEqual({ branches: 2 });
    expect(planLimitChecks({
      statements: ['INSERT INTO branches (company_id) VALUES ($1)'],
      limits: { branches: 2 },
    })).toEqual([{ key: 'branches', table: 'branches', inserts: 1, limit: 2 }]);
    expect(planLimitChecks({
      statements: ['UPDATE branches SET name = $1 WHERE company_id = $2'],
      limits: { branches: 0 },
    })).toEqual([]);
  });

  it('treats missing, null, negative and non-numeric values as unlimited', () => {
    expect(normalizeLimits(undefined)).toEqual({});
    expect(normalizeLimits({})).toEqual({});
    expect(normalizeLimits({ users: null, companies: -1 })).toEqual({});
    expect(normalizeLimits({ users: 'many', companies: NaN })).toEqual({});
    expect(normalizeLimits({ users: '' })).toEqual({});
  });
});

describe('managed limits — countLimitedInserts', () => {
  it('counts INSERT INTO users / companies regardless of case, schema or leading comments', () => {
    const counts = countLimitedInserts([
      'INSERT INTO users (company_id, username) VALUES ($1, $2)',
      '/* app */ insert into "public".users (company_id) values ($1)',
      '-- comment\nINSERT INTO companies (name) VALUES ($1)',
      'insert into public.companies (name) values ($1)',
    ]);
    expect(counts).toEqual({ users: 2, companies: 2 });
  });

  it('ignores non-insert statements and other tables', () => {
    expect(countLimitedInserts([
      'SELECT * FROM users WHERE company_id = $1',
      'UPDATE users SET full_name = $1 WHERE id = $2 AND company_id = $3',
      'INSERT INTO roles (company_id, name) VALUES ($1, $2)',
      'INSERT INTO ai_usage_log (company_id) VALUES ($1)',
    ])).toEqual({});
  });
});

describe('managed limits — planLimitChecks', () => {
  it('returns a check per limited table being inserted into', () => {
    const checks = planLimitChecks({
      statements: [
        'INSERT INTO users (company_id) VALUES ($1)',
        'INSERT INTO users (company_id) VALUES ($2)',
        'INSERT INTO companies (name) VALUES ($3)',
      ],
      limits: { users: 10, companies: 2, maxTokensPerRequest: 4096 },
    });
    expect(checks).toEqual([
      { key: 'users', table: 'users', inserts: 2, limit: 10 },
      { key: 'companies', table: 'companies', inserts: 1, limit: 2 },
    ]);
  });

  it('returns nothing when no limit is configured for the inserted table', () => {
    expect(planLimitChecks({
      statements: ['INSERT INTO users (company_id) VALUES ($1)'],
      limits: { companies: 2 },
    })).toEqual([]);
    expect(planLimitChecks({ statements: ['INSERT INTO users (company_id) VALUES ($1)'], limits: {} })).toEqual([]);
  });

  it('enforces a zero limit (feature effectively off)', () => {
    const checks = planLimitChecks({
      statements: ['INSERT INTO companies (name) VALUES ($1)'],
      limits: { companies: 0 },
    });
    expect(checks).toEqual([{ key: 'companies', table: 'companies', inserts: 1, limit: 0 }]);
  });
});

describe('managed limits — planLimitError', () => {
  it('builds the 403 envelope the client maps to an upgrade message', () => {
    expect(planLimitError({ key: 'users', limit: 10, current: 10 })).toEqual({
      status: 403,
      body: {
        success: false,
        code: 'plan-limit-reached',
        error: 'plan limit reached: users (10/10)',
        limit: 'users',
        max: 10,
        current: 10,
      },
    });
  });
});
