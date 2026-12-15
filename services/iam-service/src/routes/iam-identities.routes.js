import { Router } from 'express';
import { authenticateAdminRequest } from '../middleware/admin-auth.middleware.js';
import {
  createIamIdentity,
  listIamIdentities,
  getIamIdentity,
} from '../controllers/iam-identities.controller.js';

const router = Router();
router.use(authenticateAdminRequest);

router.get('/', listIamIdentities);
router.get('/:id', getIamIdentity);
router.post('/', createIamIdentity);

export default router;
