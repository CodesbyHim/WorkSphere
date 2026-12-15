import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createObjectStorage } from "../src/attachments/storage.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";

const parsed = parseIntegrationEnvironment(process.env);
if (!parsed.success || parsed.data.OBJECT_STORAGE_PROVIDER !== "supabase") {
  throw new Error("Supabase integration settings are required for this opt-in test.");
}
const storage = createObjectStorage(parsed.data)!;

it("verifies hosted Supabase upload metadata, byte integrity, signed download, listing and deletion", async () => {
  const organizationId = randomUUID(), attachmentId = randomUUID();
  const key = `attachments/${organizationId}/${attachmentId}`;
  const payload = Buffer.from("WorkSphere synthetic Supabase storage verification\n", "utf8");
  const checksum = createHash("sha256").update(payload).digest("hex");
  const directory = await mkdtemp(join(tmpdir(), "worksphere-supabase-verify-"));
  const path = join(directory, "synthetic.csv");
  await writeFile(path, payload, { mode: 0o600 });
  let uploaded = false;
  try {
    await storage.put(key, path, { size: payload.length, checksum, contentType: "text/csv" });
    uploaded = true;
    await expect(storage.head(key)).resolves.toEqual({ size: payload.length, checksum, contentType: "text/csv" });
    const listed = await storage.list(`attachments/${organizationId}/`);
    expect(listed.objects.some(object => object.key === key)).toBe(true);

    const signed = await storage.signGet(key, "synthetic.csv", "text/csv");
    const response = await fetch(signed, { signal: AbortSignal.timeout(30_000) });
    expect(response.status).toBe(200);
    const downloaded = Buffer.from(await response.arrayBuffer());
    expect(downloaded.equals(payload)).toBe(true);
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(checksum);
    expect(response.headers.get("content-type")).toContain("text/csv");
    expect(response.headers.get("content-disposition")).toContain("attachment");

    await storage.delete(key);
    uploaded = false;
    const afterDelete = await storage.list(`attachments/${organizationId}/`);
    expect(afterDelete.objects.some(object => object.key === key)).toBe(false);
  } finally {
    try { if (uploaded) await storage.delete(key); }
    finally { storage.close(); await rm(directory, { recursive: true, force: true }); }
  }
});
