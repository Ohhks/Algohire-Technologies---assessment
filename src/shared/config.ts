import dotenv from 'dotenv';
dotenv.config();

/**
 * Central configuration loaded from environment variables.
 * Kept simple and explicit so every port, URL, and threshold is easy to inspect and change live.
 */
export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  get useEmbeddedInfra() {
    return process.env.USE_EMBEDDED_INFRA === '1';
  },

  databaseUrl:
    process.env.DATABASE_URL || 'postgresql://pariksha:pariksha_pass@localhost:5432/parikshahub',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  rabbitmqUrl: process.env.RABBITMQ_URL || 'amqp://pariksha:pariksha_pass@localhost:5672',

  s3: {
    endpoint: process.env.S3_ENDPOINT || 'http://localhost:9000',
    accessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.S3_SECRET_KEY || 'minioadmin',
    bucket: process.env.S3_BUCKET || 'parikshahub-artifacts',
    region: process.env.S3_REGION || 'ap-south-1',
  },

  ports: {
    gateway: Number(process.env.GATEWAY_PORT || 4001),
    examOps: Number(process.env.EXAM_OPS_PORT || 4002),
    results: Number(process.env.RESULTS_PORT || 4003),
    notifications: Number(process.env.NOTIFICATION_PORT || 4004),
    simulators: Number(process.env.SIMULATOR_PORT || 4005),
  },

  urls: {
    gateway: process.env.GATEWAY_URL || 'http://localhost:4001',
    examOps: process.env.EXAM_OPS_URL || 'http://localhost:4002',
    results: process.env.RESULTS_URL || 'http://localhost:4003',
    notifications: process.env.NOTIFICATION_URL || 'http://localhost:4004',
    simulators: process.env.SIMULATOR_URL || 'http://localhost:4005',
  },

  security: {
    jwtSecret: process.env.JWT_SECRET || 'parikshahub-demo-jwt-secret-change-in-prod',
    hmacSecret: process.env.HMAC_SECRET || 'parikshahub-demo-hmac-secret-change-in-prod',
    qrSecret: process.env.QR_SIGNING_SECRET || 'parikshahub-demo-qr-secret-change-in-prod',
    tokenTtl: '2h',
  },

  examRules: {
    examFeePaise: 50000, // ₹500
    objectionFeePaise: 10000, // ₹100 per question
    questionsPerShift: 150,
    correctMark: 1.0,
    wrongPenalty: -0.25,
    smsRatePerSecond: 100,
    smsReceiptTimeoutMs: 2500, // Watchdog threshold before failing over to WhatsApp
  },
};
