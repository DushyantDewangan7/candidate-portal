import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { buckets } from '@ph/contracts';
import { env } from './config';

function client(endpoint: string) {
  return new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: env('S3_ACCESS_KEY', 'parikshahub'), secretAccessKey: env('S3_SECRET_KEY', 'parikshahub-dev-only') },
  });
}

let internal: S3Client | undefined;
let publicClient: S3Client | undefined;
const s3c = () => (internal ??= client(env('S3_ENDPOINT', 'http://localhost:8333')));
/** Presigned URLs are opened by browsers, so they are signed for the host the browser uses. */
const s3p = () => (publicClient ??= client(env('S3_PUBLIC_ENDPOINT', env('S3_ENDPOINT', 'http://localhost:8333'))));

export const s3 = {
  async ensureBuckets(names: string[] = Object.values(buckets)): Promise<void> {
    for (const Bucket of names) {
      try {
        await s3c().send(new CreateBucketCommand({ Bucket }));
      } catch (err: any) {
        const code = err?.name ?? err?.Code;
        if (code !== 'BucketAlreadyOwnedByYou' && code !== 'BucketAlreadyExists') throw err;
      }
    }
  },
  async put(bucket: string, key: string, body: Buffer | string, contentType = 'application/octet-stream'): Promise<void> {
    await s3c().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
  },
  async get(bucket: string, key: string): Promise<Buffer> {
    const res = await s3c().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const bytes = await res.Body!.transformToByteArray();
    return Buffer.from(bytes);
  },
  async exists(bucket: string, key: string): Promise<boolean> {
    try {
      await s3c().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  },
  async presignGet(bucket: string, key: string, ttlSec = 300): Promise<string> {
    return getSignedUrl(s3p(), new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: ttlSec });
  },
};
