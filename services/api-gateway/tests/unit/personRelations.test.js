import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/config/database.js', () => ({ default: {}, prismaPartner: {} }));
import { buildPrismaQuery } from '../../src/engine/queryBuilder.js';
import { fillPeople } from '../../src/graphql/resolvers/queryHelper.js';

const U1 = '11111111-1111-4111-8111-111111111111';

describe('partner queries: people come from the IACMS directory', () => {
  it('selects the subject id instead of joining a users table', () => {
    const q = buildPrismaQuery({ entity: 'cases', select: ['caseNumber', 'assignee.firstName', 'creator.lastName'], pagination: { limit: 5 } }, 'tenant-1');
    expect(q.args.select).toMatchObject({ caseNumber: true, assignedTo: true, createdBy: true });
    expect(q.args.select).not.toHaveProperty('assignee');
    expect(q.people).toEqual({ assignee: { idField: 'assignedTo', fields: ['firstName'] }, creator: { idField: 'createdBy', fields: ['lastName'] } });
  });

  it('refuses fields the allowlist does not offer', () => {
    expect(() => buildPrismaQuery({ entity: 'cases', select: ['assignee.passwordHash'] }, 't')).toThrow(/not queryable/);
    expect(() => buildPrismaQuery({ entity: 'cases', select: ['assignee.email.x'] }, 't')).toThrow(/not available/);
  });

  it('fills only the asked fields and hides helper id columns', async () => {
    const db = { identityProjection: { findMany: vi.fn().mockResolvedValue([{ subjectId: U1, firstName: 'Ana', lastName: 'B', email: 'a@x' }]) } };
    const rows = [{ id: 'c1', assignedTo: U1 }, { id: 'c2', assignedTo: null }, { id: 'c3', assignedTo: 'c_machine' }];
    await fillPeople(rows, { assignee: { idField: 'assignedTo', fields: ['firstName'] } }, [], db);
    expect(rows).toEqual([{ id: 'c1', assignee: { firstName: 'Ana' } }, { id: 'c2', assignee: null }, { id: 'c3', assignee: { firstName: null } }]);
  });
});
