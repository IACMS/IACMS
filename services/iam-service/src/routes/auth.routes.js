import express from 'express';
import { login, refreshToken, logout } from '../controllers/auth/auth.session.controller.js';
import { register, createUser, verifyEmail, resendVerification } from '../controllers/auth/auth.register.controller.js';
import { forgotPassword, resetPassword, changePassword, getPasswordStatus } from '../controllers/auth/auth.password.controller.js';
import { getProfile, updateProfile }   from '../controllers/auth/auth.profile.controller.js';
import {
  listUsers,
  getUser,
  updateUser,
  assignRole,
  deactivateUser,
  reactivateUser,
  deleteUser,
} from '../controllers/auth/admin.users.controller.js';
import { getRoles, getRole, createRole, updateRole, deleteRole } from '../controllers/role.controller.js';
import { getPermissions, getPermission } from '../controllers/permission.controller.js';
import { authenticateToken, requirePasswordChange } from '../middleware/auth.middleware.js';
import { authenticateAdminRequest } from '../middleware/admin-auth.middleware.js';

const router = express.Router();

// ── Public routes (no auth) ───────────────────────────────────────────────
router.post('/login',           login);
router.post('/register',        register);
router.post('/refresh',         refreshToken);
router.post('/forgot-password', forgotPassword);
router.post('/reset-password',  resetPassword);
router.post('/verify-email',    verifyEmail);

// ── Protected routes (require JWT) ───────────────────────────────────────
// change-password and resend-verification are excluded from requirePasswordChange so
// new accounts can verify email and set a new password before other protected routes.
router.post('/change-password',        authenticateToken, changePassword);
router.get('/password-status',         authenticateToken, getPasswordStatus);
router.post('/resend-verification',    authenticateToken, resendVerification);
router.post('/logout',                 authenticateToken, logout);
router.get('/profile',                 authenticateToken, requirePasswordChange, getProfile);
router.patch('/profile',               authenticateToken, requirePasswordChange, updateProfile);

// ── Admin: create user ────────────────────────────────────────────────────
router.post('/users/create',    authenticateAdminRequest, createUser);

// ── Admin: user management ────────────────────────────────────────────────
router.get('/users',                    authenticateAdminRequest, listUsers);
router.get('/users/:id',                authenticateAdminRequest, getUser);
router.patch('/users/:id',              authenticateAdminRequest, updateUser);
router.patch('/users/:id/role',         authenticateAdminRequest, assignRole);
router.patch('/users/:id/deactivate',   authenticateAdminRequest, deactivateUser);
router.patch('/users/:id/reactivate',   authenticateAdminRequest, reactivateUser);
router.delete('/users/:id',             authenticateAdminRequest, deleteUser);

// ── Roles (accessible via /api/v1/auth/roles) ────────────────────────────
router.get('/roles',            authenticateAdminRequest, getRoles);
router.get('/roles/:id',        authenticateAdminRequest, getRole);
router.post('/roles',           authenticateAdminRequest, createRole);
router.put('/roles/:id',        authenticateAdminRequest, updateRole);
router.delete('/roles/:id',     authenticateAdminRequest, deleteRole);

// ── Permissions (accessible via /api/v1/auth/permissions) ────────────────
router.get('/permissions',      authenticateAdminRequest, getPermissions);
router.get('/permissions/:id',  authenticateAdminRequest, getPermission);

export default router;
