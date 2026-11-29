import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const BODY = "0123456789abcdefghijklmnopqrstuvwxyz"; // 36 bytes

test("file endpoint: Accept-Ranges, 206 partial and open-ended ranges, 416, and owner isolation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "flux-range-"));
  process.env.FLUX_DATA_DIR = dir;
  // The server only answers to Host: localhost:$PORT, so reserve a free port first.
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  process.env.PORT = String(port);
  const session = (id) => ({
    guestId: `guest-${id}`,
    user: { id },
    csrf: `csrf-${id}`,
    expires: Date.now() + 600000,
  });
  writeFileSync(
    path.join(dir, "sessions.json"),
    JSON.stringify(
      ["owner", "other"].map((id) => [
        createHash("sha256").update(`${id}-token`).digest("hex"),
        session(id),
      ]),
    ),
  );
  const id = randomUUID();
  const folder = path.join(dir, id);
  mkdirSync(folder);
  const file = path.join(folder, "clip.mp3");
  writeFileSync(file, BODY);
  writeFileSync(
    path.join(dir, "jobs.json"),
    JSON.stringify([
      {
        id,
        owner: "user:owner",
        mode: "full",
        url: "https://youtu.be/fixture",
        title: "Range fixture",
        status: "completed",
        options: { format: "mp3" },
        filePaths: [file],
        createdAt: Date.now(),
        finishedAt: Date.now(),
      },
    ]),
  );
  const { createServer } = await import("../server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const get = (token, range) =>
    fetch(`http://localhost:${port}/api/jobs/${id}/files/0`, {
      headers: {
        Cookie: `flux-session=${token}`,
        ...(range ? { Range: range } : {}),
      },
    });
  try {
    let res = await get("owner-token");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(res.headers.get("content-length"), String(BODY.length));
    assert.equal(await res.text(), BODY);

    res = await get("owner-token", "bytes=2-5");
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 2-5/${BODY.length}`);
    assert.equal(res.headers.get("content-length"), "4");
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(await res.text(), BODY.slice(2, 6));

    res = await get("owner-token", "bytes=30-");
    assert.equal(res.status, 206);
    assert.equal(
      res.headers.get("content-range"),
      `bytes 30-${BODY.length - 1}/${BODY.length}`,
    );
    assert.equal(await res.text(), BODY.slice(30));

    for (const range of [
      `bytes=${BODY.length}-`,
      "bytes=100-200",
      "bytes=5-2",
    ]) {
      res = await get("owner-token", range);
      assert.equal(res.status, 416, range);
      assert.equal(res.headers.get("content-range"), `bytes */${BODY.length}`);
      assert.equal(await res.text(), "");
    }

    // Another owner gets the same 404 with and without a Range header, and
    // never any bytes of the file.
    for (const range of [undefined, "bytes=0-3"]) {
      res = await get("other-token", range);
      assert.equal(res.status, 404, String(range));
      assert.doesNotMatch(await res.text(), /0123/);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
