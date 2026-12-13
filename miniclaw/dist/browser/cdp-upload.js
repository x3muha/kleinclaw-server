/* SPDX-License-Identifier: AGPL-3.0-or-later
 * Byte-upload port inspired by exashox/kleinclaw ec13caf776cde315d3dbcbd72b566b77eea8c1f0.
 * Modified 2026-12-12: bounded regular-file transfer, no host paths in browser payload.
 */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
const MIME = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".heic": "image/heic" };
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;
export async function uploadPayload(files) {
    if (files.length > 20)
        throw new Error("At most 20 upload images are allowed");
    const payload = [];
    let total = 0;
    for (const file of files) {
        const type = MIME[path.extname(file).toLowerCase()];
        if (!type)
            throw new Error("Unsupported upload image type");
        // O_NOFOLLOW also protects the final path against a concurrent symlink replacement.
        let handle;
        try {
            handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size > MAX_UPLOAD_BYTES || (total += stat.size) > MAX_TOTAL_BYTES) {
                throw new Error("Upload must be a regular image within the size limits");
            }
            // A file can grow after stat: bounded reads prevent unbounded allocation.
            const buffer = Buffer.alloc(stat.size + 1);
            let bytesRead = 0;
            while (bytesRead < buffer.length) {
                const part = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
                if (part.bytesRead === 0)
                    break;
                bytesRead += part.bytesRead;
            }
            if (bytesRead !== stat.size)
                throw new Error("Upload image changed while reading");
            payload.push({ name: path.basename(file), type, data: buffer.subarray(0, bytesRead).toString("base64") });
        }
        catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (message === "Upload must be a regular image within the size limits" ||
                message === "Upload image changed while reading")
                throw error;
            throw new Error("Upload image could not be read safely");
        }
        finally {
            await handle?.close().catch(() => { });
        }
    }
    return payload;
}
export const TRANSFER_INPUT_FILES_FUNCTION = `function (files) {
  const transfer = new DataTransfer();
  for (const file of files) {
    const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
    transfer.items.add(new File([bytes], file.name, { type: file.type }));
  }
  this.files = transfer.files;
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;
