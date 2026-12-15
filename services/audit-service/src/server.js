import express from 'express';
import { errorHandler } from '../../../shared/middleware/errorHandler.js';
import auditRoutes from './routes/audit.routes.js';
import Logger from '../../../shared/common/logger.js';
import { setupSwagger } from '../../../shared/swagger.js';
import { iamServiceAuth } from '../../../shared/iam/service.js';
import EventBus, { TOPICS } from '../../../shared/utils/eventBus.js';
import { handleAuditLog } from './consumers/audit.consumer.js';
import prisma from './config/database.js';

// Prevent any async Kafka errors from killing the process
process.on('unhandledRejection', (reason) => {
  console.warn('[audit-service] Unhandled rejection (non-fatal):', reason?.message || reason);
});

const app = express();
const PORT = process.env.PORT || 3006;
const logger = new Logger('audit-service');

app.use(express.json());

// Setup Swagger OpenAPI Documentation
setupSwagger(app, 'Audit Service', PORT);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'audit-service', timestamp: new Date().toISOString() });
});

// Every request carries an IAM access token for the IACMS API (people via the gateway, IACMS services and workers
// with the backend machine client's token). Identity headers are written from the verified token only.
app.use(iamServiceAuth({ prisma }));

// Subscribe to audit events and persist them to the database
const eventBus = new EventBus(process.env.KAFKA_BROKERS || 'localhost:9092', 'audit-service');
eventBus.subscribe(TOPICS.AUDIT_LOG, handleAuditLog).catch(err =>
  logger.warn('Kafka subscription failed — audit events will not be persisted until Kafka is available', { error: err.message })
);

app.use('/audit', auditRoutes);

app.use(errorHandler);

app.listen(PORT, () => {
  logger.info(`Audit Service running on port ${PORT}`);
});

export default app;
