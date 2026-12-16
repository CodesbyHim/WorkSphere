import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export const maxAttachmentBytes = 10_485_760;
const types: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".pdf": "application/pdf", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".csv": "text/csv" };
export type ValidatedFile = { filename: string; contentType: string; size: number; checksum: string };
function validOfficeArchive(bytes: Buffer, required: string): boolean {
  const start = Math.max(0, bytes.length - 65_557);
  let end = -1;
  for (let i = bytes.length - 22; i >= start; i--) if (bytes.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) return false;
  const count = bytes.readUInt16LE(end + 10), offset = bytes.readUInt32LE(end + 16);
  const directorySize = bytes.readUInt32LE(end + 12);
  if (!count || count > 1024 || offset + directorySize > end) return false;
  const names = new Set<string>();
  let position = offset, expanded = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (let i = 0; i < count; i++) {
      if (position + 46 > end || bytes.readUInt32LE(position) !== 0x02014b50) return false;
      const flags = bytes.readUInt16LE(position + 8), method = bytes.readUInt16LE(position + 10);
      const compressed = bytes.readUInt32LE(position + 20), size = bytes.readUInt32LE(position + 24);
      const local = bytes.readUInt32LE(position + 42);
      const length = bytes.readUInt16LE(position + 28), extra = bytes.readUInt16LE(position + 30);
      const comment = bytes.readUInt16LE(position + 32);
      if (flags & 1 || ![0, 8].includes(method) || !length || position + 46 + length + extra + comment > end ||
          size > 40_000_000 || (compressed === 0 && size > 0) || size > compressed * 100 + 1024) return false;
      if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50 ||
          local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28) + compressed > offset) return false;
      const name = decoder.decode(bytes.subarray(position + 46, position + 46 + length));
      const parts = name.endsWith("/") ? name.slice(0, -1).split("/") : name.split("/");
      if (name.startsWith("/") || name.includes("\\") || parts.some(segment => segment === ".." || segment === "") ||
          names.has(name) || name.length > 512) return false;
      names.add(name);
      expanded += size;
      if (expanded > 40_000_000) return false;
      position += 46 + length + extra + comment;
    }
  } catch { return false; }
  return position === offset + directorySize && names.has("[Content_Types].xml") && names.has(required);
}
export async function validateFile(path: string, suppliedFilename: string, declaredType: string): Promise<ValidatedFile> {
  // eslint-disable-next-line no-control-regex
  const filename = suppliedFilename.normalize("NFKC").replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim();
  if (!filename || filename.length > 255 || filename === "." || filename === "..") throw new Error("attachment_invalid_filename");
  const extension = extname(filename).toLowerCase(), contentType = types[extension];
  if (!contentType || contentType !== declaredType) throw new Error("attachment_invalid_type");
  const bytes = await readFile(path);
  if (!bytes.length || bytes.length > maxAttachmentBytes) throw new Error("attachment_invalid_size");
  let valid = false;
  if (contentType === "image/png") valid = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (contentType === "image/jpeg") valid = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === "image/webp") valid = bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  if (contentType === "application/pdf") valid = bytes.subarray(0, 5).toString() === "%PDF-";
  if (contentType === "text/csv") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // eslint-disable-next-line no-control-regex
    valid = !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
  }
  if (contentType.includes("openxmlformats")) {
    valid = bytes[0] === 0x50 && bytes[1] === 0x4b &&
      validOfficeArchive(bytes, contentType.endsWith("wordprocessingml.document") ? "word/document.xml" : "xl/workbook.xml");
  }
  if (!valid) throw new Error("attachment_content_invalid");
  return { filename, contentType, size: bytes.length, checksum: createHash("sha256").update(bytes).digest("hex") };
}
