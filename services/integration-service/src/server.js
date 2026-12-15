import express from 'express';
import dotenv from 'dotenv';
import { errorHandler } from '../../../shared/middleware/errorHandler.js';
import integrationRoutes from './routes/integration.routes.js';
import webhookRoutes from './routes/webhook.routes.js';
import Logger from '../../../shared/common/logger.js';
import { setupSwagger } from '../../../shared/swagger.js';
import prisma from './config/database.js';
import { iamServiceAuth } from '../../../shared/iam/service.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3007;
const logger = new Logger('integration-service');

app.use(express.json());

// Setup Swagger OpenAPI Documentation
setupSwagger(app, 'Integration Service', PORT);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'integration-service', timestamp: new Date().toISOString() });
});

// Every request carries an IAM access token for the IACMS API (people via the gateway, IACMS services and workers
// with the backend machine client's token). Identity headers are written from the verified token only.
app.use(iamServiceAuth({ prisma }));

app.use('/integrations', integrationRoutes);
app.use('/webhooks', webhookRoutes);

app.use(errorHandler);

app.listen(PORT, () => {
  logger.info(`Integration Service running on port ${PORT}`);
});

export default app;

