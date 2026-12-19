// upload_file's resumable upload, for a file over 6 MB, against a local stand-in for Supabase Storage's TUS endpoints:
// each way an upload can fail partway, and a token renewed between parts.
//
// The stand-in answers as Supabase Storage does: 201 with a location to make an upload, 204 with Upload-Offset for a
// part, the offset Supabase holds on HEAD, and a JSON body with statusCode and message for a refusal.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { objectId, resumableUpload, RESUMABLE_PART, PART_RETRIES } from "../cli/lib/session.mjs";

const SIZE = RESUMABLE_PART + 10;
const read = (buffer, length) => length;
const refusal = (status, message) => ({ status, body: { statusCode: String(status), error: "Error", message } });

/**
 * A stand-in whose part answers come from `answers`, one per PATCH, in order: "ok", "lost" (kept, but the connection
 * is cut before the answer), or a refusal. Past the list, each part is taken. It records every request.
 */
async function storage({ answers = [], made = null, exists = false } = {}) {
  const state = { calls: [], held: 0, patches: 0 };
  const server = createServer((req, res) => {
    let got = 0;
    req.on("data", chunk => { got += chunk.length; });
    req.on("end", () => {
      state.calls.push({ method: req.method, path: req.url, authorization: req.headers.authorization, upsert: req.headers["x-upsert"] });
      const send = ({ status, body }) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      // Supabase Storage reads x-upsert from each request but HEAD, and refuses a file already there without it.
      if (exists && req.method !== "HEAD" && req.method !== "GET" && req.headers["x-upsert"] !== "true") return send(refusal(409, "The resource already exists"));
      if (req.method === "POST") {
        if (made) return send(made);
        res.writeHead(201, { location: "/storage/v1/upload/resumable/u1" }); return res.end();
      }
      if (req.method === "HEAD") { res.writeHead(200, { "upload-offset": String(state.held) }); return res.end(); }
      if (req.method === "DELETE") { res.writeHead(204, { "tus-resumable": "1.0.0" }); return res.end(); }
      if (req.method === "GET") {
        if (req.url.endsWith("/missing.bin")) return send(refusal(400, "Object not found"));
        return send({ status: 200, body: { id: "5b1e0000-0000-4000-8000-000000000009", name: "a.bin" } });
      }
      const answer = answers[state.patches++] ?? "ok";
      if (answer === "ok" || answer === "lost") {
        if (Number(req.headers["upload-offset"]) !== state.held) return send(refusal(409, "Upload-Offset conflict"));
        state.held += got;
        if (answer === "lost") return req.socket.destroy();
        res.writeHead(204, { "upload-offset": String(state.held) }); return res.end();
      }
      send(answer);
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise(done => server.close(done));
  state.count = method => state.calls.filter(c => c.method === method).length;
  return state;
}

test("a part refused with 500 or 409 is sent again, and the upload then succeeds", async () => {
  const s = await storage({ answers: [refusal(500, "Internal Server Error"), refusal(409, "The resource already exists")] });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
    assert.equal(out.ok, true);
    assert.equal(s.count("PATCH"), 4, "the first part three times, then the second");
    assert.equal(s.held, SIZE);
    assert.equal(s.count("DELETE"), 0);
  } finally { await s.close(); }
});

test("an overwrite sends x-upsert with every request, so each part of a file already there is taken", async () => {
  const s = await storage({ exists: true });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream", true);
    assert.equal(out.ok, true, out.problem);
    assert.equal(s.held, SIZE);
    assert.deepEqual(s.calls.filter(c => c.method !== "HEAD").map(c => c.upsert), ["true", "true", "true"]);
  } finally { await s.close(); }
});

test("an overwrite that stops is cancelled with x-upsert, which Supabase reads on the DELETE as well", async () => {
  const s = await storage({ exists: true, answers: [refusal(403, "new row violates row-level security policy")] });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream", true);
    assert.equal(out.ok, false);
    assert.equal(out.partFailed, true);
    assert.deepEqual(s.calls.filter(c => c.method === "DELETE").map(c => c.upsert), ["true"]);
  } finally { await s.close(); }
});

test("without overwrite, a file already there is refused when the upload is made, and nothing is sent", async () => {
  const s = await storage({ exists: true });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
    assert.equal(out.ok, false);
    assert.equal(out.status, 409);
    assert.equal(s.count("PATCH"), 0);
  } finally { await s.close(); }
});

test("a part whose answer was lost is found held with HEAD, and is not sent twice", async () => {
  const s = await storage({ answers: ["lost"] });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
    assert.equal(out.ok, true);
    assert.equal(s.count("HEAD"), 1);
    assert.equal(s.count("PATCH"), 2, "the first part once, the second once");
    assert.equal(s.held, SIZE);
  } finally { await s.close(); }
});

test("a part that fails every time is tried three times, gives partFailed, and the upload is cancelled", async () => {
  const s = await storage({ answers: Array(PART_RETRIES + 1).fill(refusal(500, "Internal Server Error")) });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
    assert.equal(out.ok, false);
    assert.equal(out.partFailed, true);
    assert.equal(out.status, undefined, "no status a caller could read as the file being there already");
    assert.equal(out.problem, `The upload of a.bin stopped at byte 0 of ${SIZE}, after 3 tries: Internal Server Error`);
    assert.equal(s.count("PATCH"), PART_RETRIES + 1);
    assert.deepEqual(s.calls.filter(c => c.method === "DELETE").map(c => c.path), ["/storage/v1/upload/resumable/u1"]);
  } finally { await s.close(); }
});

test("a part refused with 401, 403 or 413 is not sent again, and the upload is cancelled", async () => {
  for (const [status, message] of [[401, "jwt expired"], [403, "new row violates row-level security policy"], [413, "The object exceeded the maximum allowed size"]]) {
    const s = await storage({ answers: [refusal(status, message)] });
    try {
      const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
      assert.equal(out.partFailed, true);
      assert.equal(out.problem, `The upload of a.bin stopped at byte 0 of ${SIZE}, after 1 try: ${message}`);
      assert.equal(s.count("PATCH"), 1, `${status} is not retried`);
      assert.equal(s.count("DELETE"), 1);
    } finally { await s.close(); }
  }
});

test("an upload over the project's file size limit is refused with Supabase's status and sentence, and sends no part", async () => {
  const s = await storage({ made: refusal(413, "The object exceeded the maximum allowed size") });
  try {
    const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
    assert.deepEqual(out, { ok: false, status: 413, problem: "The object exceeded the maximum allowed size" });
    assert.equal(s.count("PATCH"), 0);
  } finally { await s.close(); }
});

test("an upload that cannot be started says so", async () => {
  const s = await storage();
  await s.close();
  const out = await resumableUpload(s.url, "k", "t", "general", "a.bin", SIZE, read, "application/octet-stream");
  assert.equal(out.ok, false);
  assert.match(out.problem, /^The upload of a\.bin could not be started: /);
});

test("a token renewed between parts is the one each part, the cancel and the id's lookup send", async () => {
  const s = await storage();
  try {
    let n = 0;
    const token = async () => `t${++n}`;
    const out = await resumableUpload(s.url, "k", token, "general", "a.bin", RESUMABLE_PART * 2 + 5, read, "application/octet-stream");
    assert.equal(out.ok, true);
    assert.deepEqual(s.calls.map(c => [c.method, c.authorization]), [["POST", "Bearer t1"], ["PATCH", "Bearer t2"], ["PATCH", "Bearer t3"], ["PATCH", "Bearer t4"]]);
    assert.equal(await objectId(s.url, "k", token, "general", "a.bin"), "5b1e0000-0000-4000-8000-000000000009");
    assert.equal(s.calls.at(-1).authorization, "Bearer t5");
  } finally { await s.close(); }
});

test("a session that ends partway stops the upload with its reason, and sends no more parts", async () => {
  const s = await storage();
  try {
    let n = 0;
    const token = async () => { if (++n > 2) throw new Error("Supabase ended the session"); return `t${n}`; };
    const out = await resumableUpload(s.url, "k", token, "general", "a.bin", RESUMABLE_PART * 2 + 5, read, "application/octet-stream");
    assert.equal(out.ok, false);
    assert.equal(out.problem, `The upload of a.bin stopped at byte ${RESUMABLE_PART} of ${RESUMABLE_PART * 2 + 5}: Supabase ended the session`);
    assert.equal(s.count("PATCH"), 1);
  } finally { await s.close(); }
});

test("an id lookup that finds nothing gives null, and so does one that cannot reach Storage", async () => {
  const s = await storage();
  try {
    assert.equal(await objectId(s.url, "k", "t", "general", "missing.bin"), null);
  } finally { await s.close(); }
  assert.equal(await objectId(s.url, "k", "t", "general", "a.bin"), null);
  assert.equal(await objectId(s.url, "k", async () => { throw new Error("signed out"); }, "general", "a.bin"), null);
});
