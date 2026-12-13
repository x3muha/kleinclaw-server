import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { execFileSync } from "node:child_process";
import { CdpLocator } from "../dist/browser/cdp-locator.js";
import { uploadPayload, MAX_UPLOAD_BYTES } from "../dist/browser/cdp-upload.js";

it("transfers image bytes in requested order without host paths", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-upload-"));
  try {
    const a = path.join(tmp, "a.png"), b = path.join(tmp, "b.jpg");
    await fs.writeFile(a, Buffer.from([1, 2, 255])); await fs.writeFile(b, "jpeg");
    const calls = [];
    const page = { transferInputFiles: true, evaluate: async () => null, client: { send: async (method, params) => {
      calls.push({ method, params });
      if (method === "Runtime.evaluate") return { result: { objectId: "input" } };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 7 } };
      return {};
    } } };
    await new CdpLocator(page, [{ kind: "css", value: "input[type=file]", index: 0 }]).setInputFiles([b, a]);
    const transfer = calls.find(c => c.method === "Runtime.callFunctionOn");
    assert.deepEqual(transfer.params.arguments[0].value.map(f => f.name), ["b.jpg", "a.png"]);
    assert.equal(transfer.params.arguments[0].value[1].data, "AQL/");
    assert.equal(transfer.params.arguments[0].value[1].type, "image/png");
    assert.equal(JSON.stringify(transfer).includes(tmp), false);
    assert.equal(calls.some(c => c.method === "DOM.setFileInputFiles"), false);
    assert.match(transfer.params.functionDeclaration, /DataTransfer/);
    assert.match(transfer.params.functionDeclaration, /dispatchEvent/);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

it("rejects symlinks, nonimages, oversized and excessive uploads", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-upload-"));
  try {
    const image = path.join(tmp, "a.png"), link = path.join(tmp, "link.png");
    await fs.writeFile(image, "image"); await fs.symlink(image, link);
    await assert.rejects(uploadPayload([link]), /could not be read safely/);
    await assert.rejects(uploadPayload([path.join(tmp, "missing.png")]), error =>
      error.message === "Upload image could not be read safely" && !error.message.includes(tmp));
    if (process.platform === "linux") {
      const fifo = path.join(tmp, "pipe.png");
      execFileSync("mkfifo", [fifo]);
      await assert.rejects(uploadPayload([fifo]), /regular image/);
    }
    await assert.rejects(uploadPayload([path.join(tmp, "secret.txt")]), /Unsupported/);
    await assert.rejects(uploadPayload(Array(21).fill(image)), /At most/);
    const h = await fs.open(image, "r+"); await h.truncate(MAX_UPLOAD_BYTES + 1); await h.close();
    await assert.rejects(uploadPayload([image]), /size limits/);
    assert.deepEqual(await uploadPayload([]), []);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
