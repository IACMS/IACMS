import prisma from '../../config/database.js';


/**
 * Verify that the user uploaded the file to the File Service.
 * This prevents users from referencing arbitrary fileIds they don't own.
 */
export async function verifyOwnership(fileId, userId) {
  // The file must exist, belong to the user and not be deleted (shared database).
  try {
    const file = await prisma.file.findFirst({
      where: {
        id: fileId,
        ownerId: userId,
        deleted: false,
      },
      select: { id: true },
    });
    return !!file;
  } catch (err) {
    console.error(`[attachment-service] Database check failed for file ownership ${fileId}:`, err.message);
    return false;
  }
}

