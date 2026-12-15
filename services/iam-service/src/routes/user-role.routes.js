import express from 'express';
import { assignRole, revokeRole, getUserRoles, checkPermission } from '../controllers/user-role.controller.js';
import { authenticateAdminRequest } from '../middleware/admin-auth.middleware.js';

const router = express.Router();

router.use(authenticateAdminRequest);

router.post('/assign', assignRole);
router.post('/revoke', revokeRole);
router.get('/user/:userId', getUserRoles);
router.post('/check', checkPermission);

export default router;

