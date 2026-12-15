/**
 * Phase 4.1 — Expanded Mutations Test Suite
 *
 * Tests all 5 new mutation handlers using mocked Prisma and context.
 * Pattern mirrors phase3.e2e.mocked.test.js — no real DB or network needed.
 */

import { vi, vi as jest, describe, it, expect, beforeEach } from 'vitest';

// ─── Shared helpers ────────────────────────────────────────────────────────────

/** Build a minimal mutation context */
function makeContext(overrides = {}) {
  return {
    tenantId: 'tenant-aaa',
    apiKeyId: 'key-111',
    actorId: 'user-actor',
    sourceIp: '127.0.0.1',
    requestId: 'req-test',
    scopes: ['cases:update', 'users:create', 'users:update'],
    ...overrides,
  };
}

/** Build a mock Prisma client for the given test shape */
function makePrisma(shape = {}) {
  return {
    apiKey: {
      findUnique: jest.fn().mockResolvedValue({ createdBy: 'user-actor' }),
    },
    case: {
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    caseHistory: {
      create: jest.fn().mockResolvedValue({}),
    },
    identityProjection: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    department: {
      findFirst: jest.fn(),
    },
    role: {
      findUnique: jest.fn(),
    },
    userRole: {
      create: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn((cb) => cb({
      case: { findFirst: jest.fn(), update: jest.fn() },
      caseHistory: { create: jest.fn().mockResolvedValue({}) },
      user: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
      department: { findFirst: jest.fn() },
      role: { findUnique: jest.fn() },
      userRole: { create: jest.fn().mockResolvedValue({}) },
    })),
    ...shape,
  };
}

// ─── updateCase ────────────────────────────────────────────────────────────────

describe('updateCase mutation', () => {
  let execute, schema;

  beforeEach(async () => {
    const mod = await import('../../src/engine/mutations/updateCase.mutation.js');
    execute = mod.execute;
    schema = mod.schema;
  });

  it('updates allowed fields on an open case', async () => {
    const prisma = makePrisma({
      case: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'case-1', status: 'open', caseNumber: 'TST-2026-0001',
        }),
        update: jest.fn().mockResolvedValue({
          id: 'case-1', caseNumber: 'TST-2026-0001',
          title: 'Updated Title', description: null,
          priority: 'high', type: 'standard',
          status: 'open', dueDate: null,
          updatedAt: new Date('2026-09-03T00:00:00Z'),
        }),
      },
    });

    const ctx = { ...makeContext(), prisma };
    const result = await execute(
      { caseId: 'case-1', title: 'Updated Title', priority: 'high' },
      ctx,
    );

    expect(result.caseNumber).toBe('TST-2026-0001');
    expect(result.updatedFields).toContain('title');
    expect(result.updatedFields).toContain('priority');
    expect(prisma.case.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'case-1' },
      data: expect.objectContaining({ title: 'Updated Title', priority: 'high' }),
    }));
  });

  it('blocks updates on a closed case', async () => {
    const prisma = makePrisma({
      case: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'case-1', status: 'closed', caseNumber: 'TST-2026-0001',
        }),
        update: jest.fn(),
      },
    });

    const ctx = { ...makeContext(), prisma };
    await expect(execute({ caseId: 'case-1', title: 'X' }, ctx))
      .rejects.toThrow(/closed/);
    expect(prisma.case.update).not.toHaveBeenCalled();
  });

  it('throws NotFoundError if case does not belong to tenant', async () => {
    const prisma = makePrisma({
      case: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
    });

    const ctx = { ...makeContext(), prisma };
    await expect(execute({ caseId: 'case-other', title: 'X' }, ctx))
      .rejects.toThrow(/not found/i);
  });

  it('rejects schema if only caseId is provided', () => {
    const result = schema.safeParse({ caseId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
    expect(result.success).toBe(false);
  });
});

// ─── closeCase ────────────────────────────────────────────────────────────────

describe('closeCase mutation', () => {
  let execute;

  beforeEach(async () => {
    const mod = await import('../../src/engine/mutations/closeCase.mutation.js');
    execute = mod.execute;
  });

  it('closes an open case and returns closedAt', async () => {
    const fakeCase = {
      id: 'case-2', status: 'open', caseNumber: 'TST-2026-0002',
      currentStepId: 'step-1',
      currentStep: { id: 'step-1', name: 'Initial' },
    };
    const txMock = {
      case: {
        findFirst: jest.fn().mockResolvedValue(fakeCase),
        update: jest.fn(),
      },
      caseHistory: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      apiKey: { findUnique: jest.fn().mockResolvedValue({ createdBy: 'user-actor' }) },
      $transaction: jest.fn((cb) => cb(txMock)),
    };

    const ctx = { ...makeContext(), prisma };
    const result = await execute({ caseId: 'case-2' }, ctx);

    expect(result.status).toBe('closed');
    expect(result.closedAt).toBeDefined();
    expect(txMock.case.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'closed' }),
    }));
    expect(txMock.caseHistory.create).toHaveBeenCalled();
  });

  it('throws BusinessRuleViolationError if case is already closed', async () => {
    const fakeCase = {
      id: 'case-2', status: 'closed', caseNumber: 'TST-2026-0002',
      currentStepId: 'step-1', currentStep: { id: 'step-1', name: 'Closed' },
    };
    const txMock = {
      case: { findFirst: jest.fn().mockResolvedValue(fakeCase), update: jest.fn() },
      caseHistory: { create: jest.fn() },
    };
    const prisma = {
      apiKey: { findUnique: jest.fn().mockResolvedValue({ createdBy: 'user-actor' }) },
      $transaction: jest.fn((cb) => cb(txMock)),
    };

    const ctx = { ...makeContext(), prisma };
    await expect(execute({ caseId: 'case-2' }, ctx))
      .rejects.toThrow(/already closed/i);
  });
});

// ─── inviteUser ────────────────────────────────────────────────────────────────

