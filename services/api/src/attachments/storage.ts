import { createReadStream } from "node:fs";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { IntegrationEnvironment } from "../config/integrations.js";

export type ObjectMetadata = { size: number; checksum: string; contentType: string };
export interface ObjectStorage {
  put(key: string, path: string, metadata: ObjectMetadata): Promise<void>;
  head(key: string): Promise<ObjectMetadata | undefined>;
  signGet(key: string, filename: string, contentType: string): Promise<string>;
  delete(key: string): Promise<void>;
  list(prefix: string, cursor?: string): Promise<{ objects: Array<{ key: string; lastModified?: Date }>; nextCursor?: string }>;
  close(): void;
}
export class StorageError extends Error { constructor() { super("OBJECT_STORAGE_FAILURE"); } }

export function createObjectStorage(config: IntegrationEnvironment): ObjectStorage | undefined {
  if (config.OBJECT_STORAGE_PROVIDER === "disabled") return undefined;
  const client = new S3Client({ region: config.OBJECT_STORAGE_REGION!, endpoint: config.OBJECT_STORAGE_ENDPOINT,
    forcePathStyle: true, maxAttempts: 2,
    credentials: { accessKeyId: config.OBJECT_STORAGE_ACCESS_KEY_ID!, secretAccessKey: config.OBJECT_STORAGE_SECRET_ACCESS_KEY! },
    });
  const bucket = config.OBJECT_STORAGE_BUCKET!;
  const timeout = config.EMAIL_API_TIMEOUT_MS;
  async function bounded<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    try { return await fn(AbortSignal.timeout(timeout)); } catch { throw new StorageError(); }
  }
  return {
    async put(key, path, metadata) {
      await bounded(async signal => { await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: createReadStream(path),
        ContentLength: metadata.size, ContentType: metadata.contentType,
        ...(config.OBJECT_STORAGE_PROVIDER === "supabase" ? {} : { ChecksumSHA256: Buffer.from(metadata.checksum, "hex").toString("base64") }),
        Metadata: { sha256: metadata.checksum } }), { abortSignal: signal }); });
    },
    async head(key) {
      try {
        const value = await bounded(signal => client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal }));
        const checksum = value.Metadata?.sha256;
        return checksum && value.ContentLength !== undefined && value.ContentType
          ? { size: value.ContentLength, checksum, contentType: value.ContentType } : undefined;
      } catch { throw new StorageError(); }
    },
    async signGet(key, filename, contentType) {
      return bounded(() => getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key,
        ResponseContentDisposition: `attachment; filename="${filename.replace(/["\\\r\n]/g, "_")}"`,
        ResponseContentType: contentType, ResponseCacheControl: "private, no-store" }), { expiresIn: config.DOWNLOAD_URL_EXPIRY_SECONDS }));
    },
    async delete(key) {
      try { await bounded(signal => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal })); }
      catch (error) { if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw error; }
    },
    async list(prefix, cursor) {
      const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
      const result = await bounded(signal => client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix,
        ContinuationToken: cursor, MaxKeys: 100 }), { abortSignal: signal }));
      return { objects: (result.Contents ?? []).flatMap(item => item.Key ? [{ key: item.Key, lastModified: item.LastModified }] : []),
        nextCursor: result.NextContinuationToken };
    },
    close() { client.destroy(); },
  };
}
