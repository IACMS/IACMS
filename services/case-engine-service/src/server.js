import express from 'express';
import dotenv from 'dotenv';
import { errorHandler } from '../../../shared/middleware/errorHandler.js';
import caseRoutes from './routes/case.routes.js';
import assignmentRoutes from './routes/assignment.routes.js';
import attachmentRoutes from './routes/attachment.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import workflowRoutes from './routes/workflow.routes.js';
import referralRoutes from './routes/referral.routes.js';
import Logger from '../../../shared/common/logger.js';
import { setupSwagger } from '../../../shared/swagger.js';
import { iamServiceAuth } from '../../../shared/iam/service.js';
import { peopleInResponses } from '../../../shared/iam/people.js';
import prisma from './config/database.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3003;
const logger = new Logger('case-engine-service');

app.use(express.json());

// Setup Swagger OpenAPI Documentation
setupSwagger(app, 'Case Engine Service', PORT);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'case-engine-service', timestamp: new Date().toISOString() });
});

// Every request carries an IAM access token for the IACMS API (people via the gateway, IACMS services with the
// backend machine client's token). Identity headers are written from the verified token only.
app.use(iamServiceAuth({ prisma }));
// People (assignee, creator, actor, …) come from the IACMS directory, filled into every JSON response.
app.use(peopleInResponses(prisma));

app.use('/cases', caseRoutes);
app.use('/assignments', assignmentRoutes);
app.use('/attachments', attachmentRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/workflows', workflowRoutes);
app.use('/referrals', referralRoutes);

app.use(errorHandler);

app.listen(PORT, () => {
  logger.info(`Case Engine Service running on port ${PORT}`);
});

export default app;
