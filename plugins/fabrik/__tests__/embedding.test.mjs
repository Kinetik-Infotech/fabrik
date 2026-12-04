// lib/embedding.mjs's loading of the model: what it downloads, and when.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModel, MODEL, ORT_VERSION } from "../cli/lib/embedding.mjs";

/** A cache holding the model's files and an Apple silicon native build, none of them matching its pinned SHA-256. */
function brokenNativeCache() {
  const root = mkdtempSync(join(tmpdir(), "fabrik-embedding-"));
  for (const file of Object.keys(MODEL.files)) {
    const path = join(root, "models", `gte-small-${MODEL.revision}`, ...file.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "not the model");
  }
  const native = join(root, "native", `onnxruntime-node-${ORT_VERSION}-darwin-arm64`);
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, "package.json"), "{}");
  return root;
}

test("with download false, a native build that fails to load falls back to ONNX Runtime Web only when it is here, and downloads nothing", async () => {
  const root = brokenNativeCache();
  const fetched = [];
  const fetcher = async url => { fetched.push(url); throw new Error("no network in this test"); };
  try {
    await assert.rejects(loadModel({ env: { FABRIK_CACHE: root }, fetcher, download: false, platform: "darwin-arm64" }),
      /ONNX Runtime Web is not on this computer yet/);
    assert.deepEqual(fetched, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("with download true, the same computer downloads ONNX Runtime Web from npm", async () => {
  const root = brokenNativeCache();
  const fetched = [];
  const fetcher = async url => { fetched.push(url); throw new Error("no network in this test"); };
  try {
    await assert.rejects(loadModel({ env: { FABRIK_CACHE: root }, fetcher, platform: "darwin-arm64" }), /no network in this test/);
    assert.deepEqual(fetched, [`https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-${ORT_VERSION}.tgz`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
