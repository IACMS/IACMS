import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ file: { findFirst: vi.fn() } }));
vi.mock('../../src/config/database.js', () => ({ default: db }));

const attachmentService = await import('../../src/modules/attachments/attachment.service.js');

describe('Attachment Service', () => {
  beforeEach(() => vi.clearAllMocks());

  it('verifyOwnership: true only for an existing, not deleted file of the user', async () => {
    db.file.findFirst.mockResolvedValue({ id: 'f1' });
    expect(await attachmentService.verifyOwnership('f1', 'u1')).toBe(true);
    expect(db.file.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'f1', ownerId: 'u1', deleted: false } }));
  });

  it('verifyOwnership: false when the file is not the user\'s', async () => {
    db.file.findFirst.mockResolvedValue(null);
    expect(await attachmentService.verifyOwnership('f1', 'u2')).toBe(false);
  });

  it('verifyOwnership: fails closed on database errors', async () => {
    db.file.findFirst.mockRejectedValue(new Error('db down'));
    expect(await attachmentService.verifyOwnership('f1', 'u1')).toBe(false);
  });
});
