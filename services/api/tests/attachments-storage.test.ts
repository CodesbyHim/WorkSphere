import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ clients: [] as Array<{ config: Record<string, unknown>; commands: Array<{ name: string; input: Record<string, unknown> }> }>,
  signed: [] as Array<{ input: Record<string, unknown>; options: Record<string, unknown> }> }));
vi.mock("@aws-sdk/client-s3", () => {
  class Command { constructor(readonly input: Record<string, unknown>) {} }
  class S3Client {
    readonly record = { config: {} as Record<string, unknown>, commands: [] as Array<{ name: string; input: Record<string, unknown> }> };
    constructor(config: Record<string, unknown>) { this.record.config = config; sdk.clients.push(this.record); }
    async send(command: Command) {
      this.record.commands.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === "HeadObjectCommand") return { Metadata: { sha256 }, ContentLength: payload.length, ContentType: "text/csv" };
      if (command.constructor.name === "ListObjectsV2Command") return { Contents: [], NextContinuationToken: undefined };
      return {};
    }
    destroy() {}
  }
  class PutObjectCommand extends Command {}
  class HeadObjectCommand extends Command {}
  class GetObjectCommand extends Command {}
  class DeleteObjectCommand extends Command {}
  class ListObjectsV2Command extends Command {}
  return { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command };
});
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: async (_client: unknown, command: { input: Record<string, unknown> }, options: Record<string, unknown>) => {
  sdk.signed.push({ input: command.input, options });
  return "https://project-ref.storage.supabase.co/storage/v1/s3/worksphere-test/attachments/org/file?X-Amz-Signature=synthetic";
} }));

import { createObjectStorage } from "../src/attachments/storage.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";

const payload = Buffer.from("a,b\n1,2\n");
const sha256 = createHash("sha256").update(payload).digest("hex");

describe("Supabase S3 storage adapter", () => {
  it("keeps endpoint path, SHA metadata, presigned response overrides, listing and deletion compatible", async () => {
    const directory = await mkdtemp(join(tmpdir(), "worksphere-supabase-storage-"));
    const file = join(directory, "payload");
    await writeFile(file, payload);
    const endpoint = "https://project-ref.storage.supabase.co/storage/v1/s3";
    const parsed = parseIntegrationEnvironment({ NODE_ENV: "test", OBJECT_STORAGE_PROVIDER: "supabase",
      OBJECT_STORAGE_ENDPOINT: endpoint, OBJECT_STORAGE_REGION: "us-east-1", OBJECT_STORAGE_BUCKET: "worksphere-test",
      OBJECT_STORAGE_ACCESS_KEY_ID: "synthetic-access-key", OBJECT_STORAGE_SECRET_ACCESS_KEY: "synthetic-secret-key-value" });
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("Synthetic Supabase configuration rejected");
    const storage = createObjectStorage(parsed.data)!;
    try {
      await storage.put("attachments/org/file", file, { size: payload.length, checksum: sha256, contentType: "text/csv" });
      const put = sdk.clients.at(-1)!.commands.find(command => command.name === "PutObjectCommand")!.input;
      expect(sdk.clients.at(-1)!.config).toMatchObject({ endpoint, forcePathStyle: true });
      expect(put).toMatchObject({ Bucket: "worksphere-test", Key: "attachments/org/file", ContentLength: payload.length,
        ContentType: "text/csv", Metadata: { sha256 } });
      expect(put).not.toHaveProperty("ChecksumSHA256");
      await expect(storage.head("attachments/org/file")).resolves.toEqual({ size: payload.length, checksum: sha256, contentType: "text/csv" });
      await expect(storage.list("attachments/org/")).resolves.toEqual({ objects: [], nextCursor: undefined });
      const signed = await storage.signGet("attachments/org/file", "report.csv", "text/csv");
      expect(new URL(signed).pathname).toBe("/storage/v1/s3/worksphere-test/attachments/org/file");
      expect(sdk.signed.at(-1)).toMatchObject({ options: { expiresIn: 60 }, input: {
        ResponseContentDisposition: 'attachment; filename="report.csv"', ResponseContentType: "text/csv",
        ResponseCacheControl: "private, no-store",
      } });
      await storage.delete("attachments/org/file");
      expect(sdk.clients.at(-1)!.commands.some(command => command.name === "DeleteObjectCommand" &&
        command.input.Bucket === "worksphere-test" && command.input.Key === "attachments/org/file")).toBe(true);
    } finally { storage.close(); await rm(directory, { recursive: true, force: true }); }
  });
});
