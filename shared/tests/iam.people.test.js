import { describe, it, expect, vi } from 'vitest';
import { attachPeople, peopleInResponses } from '../iam/people.js';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

const db = (rows) => ({ identityProjection: { findMany: vi.fn().mockResolvedValue(rows) } });

describe('people from the IACMS directory', () => {
  it('fills nested person fields with one directory query', async () => {
    const prisma = db([{ subjectId: U1, firstName: 'Ana', lastName: 'B', email: 'a@x', username: 'a' }]);
    const data = { case: { id: 'c', assignedTo: U1, createdBy: 'c_partner', history: [{ actorId: U1, at: new Date() }] } };
    await attachPeople(prisma, data);
    expect(data.case.assignee).toEqual({ id: U1, firstName: 'Ana', lastName: 'B', email: 'a@x', username: 'a' });
    expect(data.case.creator).toEqual({ id: 'c_partner', firstName: null, lastName: null, email: null, username: null });
    expect(data.case.history[0].actor.firstName).toBe('Ana');
    expect(prisma.identityProjection.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.identityProjection.findMany.mock.calls[0][0].where.subjectId.in).toEqual([U1]); // machines are not looked up
  });

  it('keeps person objects that are already there and skips work without ids', async () => {
    const prisma = db([]);
    const data = [{ senderId: U2, sender: { id: U2, firstName: 'Kept' } }, { title: 'x' }];
    await attachPeople(prisma, data);
    expect(data[0].sender.firstName).toBe('Kept');
    expect(prisma.identityProjection.findMany).not.toHaveBeenCalled();
  });

  it('enriches res.json bodies, and still answers when the directory fails', async () => {
    const send = vi.fn();
    const res = { json: send };
    peopleInResponses(db([{ subjectId: U1, firstName: 'Ana' }]))({}, res, () => {});
    res.json({ assignedTo: U1 });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0][0].assignee.firstName).toBe('Ana');

    const send2 = vi.fn();
    const res2 = { json: send2 };
    peopleInResponses({ identityProjection: { findMany: vi.fn().mockRejectedValue(new Error('db')) } })({}, res2, () => {});
    res2.json({ assignedTo: U1 });
    await vi.waitFor(() => expect(send2).toHaveBeenCalledWith({ assignedTo: U1 }));
  });
});
