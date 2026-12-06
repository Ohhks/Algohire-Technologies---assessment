import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CreateBucketCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { config } from './config.js';

const embeddedRoot = path.join(os.tmpdir(), 'parikshahub-s3-mock');

let s3Client: S3Client | null = null;
let bucketEnsured = false;

function getS3(): S3Client {
  if (!s3Client) {
    s3Client = new S3Client({
      region: config.s3.region,
      endpoint: config.s3.endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.s3.accessKey,
        secretAccessKey: config.s3.secretKey,
      },
    });
  }
  return s3Client;
}

async function ensureBucket(): Promise<void> {
  if (config.useEmbeddedInfra) {
    await fs.mkdir(embeddedRoot, { recursive: true });
    bucketEnsured = true;
    return;
  }
  if (bucketEnsured) return;
  const client = getS3();
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.s3.bucket }));
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket: config.s3.bucket }));
    } catch {
      // Ignore if concurrently created
    }
  }
  bucketEnsured = true;
}

/**
 * Stores binary objects (photos, admit card PDFs, OMR sheet images) in S3/MinIO,
 * keeping PostgreSQL clean of large blobs.
 */
export async function putObject(
  key: string,
  body: Buffer | string,
  contentType = 'application/octet-stream'
): Promise<string> {
  await ensureBucket();
  const buf = typeof body === 'string' ? Buffer.from(body) : body;

  if (config.useEmbeddedInfra) {
    const filePath = path.join(embeddedRoot, key);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, buf);
    return key;
  }

  await getS3().send(
    new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      Body: buf,
      ContentType: contentType,
    })
  );
  return key;
}

export async function getObject(key: string): Promise<Buffer> {
  await ensureBucket();
  if (config.useEmbeddedInfra) {
    return fs.readFile(path.join(embeddedRoot, key));
  }

  const res = await getS3().send(
    new GetObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
    })
  );
  const bytes = await res.Body?.transformToByteArray();
  if (!bytes) throw new Error(`Object not found: ${key}`);
  return Buffer.from(bytes);
}
