import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const HOUR = 3600000;

test("retention: expired jobs lose their file but keep their history record; fresh jobs and other owners are untouched", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "flux-expiry-"));
  process.env.FLUX_DATA_DIR = dir;
  process.env.FLUX_RETENTION_HOURS = "1"; // the smallest value the server accepts
  // The server only answers to Host: localhost:$PORT, so reserve a free port first.
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  process.env.PORT = String(port);

  const now = Date.now();
  writeFileSync(
    path.join(dir, "sessions.json"),
    JSON.stringify(
      ["a", "b"].map((id) => [
        createHash("sha256").update(`${id}-token`).digest("hex"),
        {
          guestId: `guest-${id}`,
          user: { id },
          csrf: `csrf-${id}`,
          expires: now + 10 * HOUR,
        },
      ]),
    ),
  );
  const job = (owner, finishedAgo) => {
    const id = randomUUID();
    mkdirSync(path.join(dir, id));
    const file = path.join(dir, id, "clip.mp3");
    writeFileSync(file, "audio bytes");
    return {
      id,
      file,
      record: {
        id,
        owner: `user:${owner}`,
        mode: "full",
        url: "https://youtu.be/fixture",
        title: `${owner} job`,
        status: "completed",
        options: { format: "mp3" },
        filePaths: [file],
        createdAt: now - finishedAgo - 1000,
        finishedAt: now - finishedAgo,
      },
    };
  };
  const aOld = job("a", 2 * HOUR);
  const aNew = job("a", 60000);
  const bOld = job("b", 2 * HOUR);
  const bNew = job("b", 60000);
  writeFileSync(
    path.join(dir, "jobs.json"),
    JSON.stringify([aOld, aNew, bOld, bNew].map((j) => j.record)),
  );

  // Fake only the cleanup interval and the clock, so the one-minute sweep runs
  // without waiting for it and nothing sleeps for real.
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now });
  const { createServer } = await import("../server.mjs");
  const server = createServer();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const call = (token, route, post) =>
    fetch(`http://localhost:${port}${route}`, {
      method: post ? "POST" : "GET",
      headers: {
        Cookie: `flux-session=${token}-token`,
        ...(post
          ? {
              "Content-Type": "application/json",
              "X-Flux-Token": `csrf-${token}`,
            }
          : {}),
      },
      body: post ? "{}" : undefined,
    });
  const jobsOf = async (token) =>
    Object.fromEntries(
      (await (await call(token, "/api/jobs")).json()).map((j) => [j.id, j]),
    );
  const history = () =>
    JSON.parse(readFileSync(path.join(dir, "jobs.json"), "utf8"));
  try {
    // Before any sweep: a job past retention is already reported as expired
    // and its file is no longer served; a job inside the window is not.
    let list = await jobsOf("a");
    assert.equal(list[aOld.id].status, "expired");
    assert.deepEqual(list[aOld.id].files, []);
    assert.equal(list[aNew.id].status, "completed");
    assert.equal(list[aNew.id].files.length, 1);
    assert.equal((await call("a", `/api/jobs/${aOld.id}/files/0`)).status, 404);
    assert.equal((await call("a", `/api/jobs/${aNew.id}/files/0`)).status, 200);

    // The sweep deletes the expired files, keeps the records, and leaves
    // files inside the window alone, for every owner.
    t.mock.timers.tick(60000);
    assert.equal(existsSync(path.join(dir, aOld.id)), false);
    assert.equal(existsSync(path.join(dir, bOld.id)), false);
    assert.equal(existsSync(aNew.file), true);
    assert.equal(existsSync(bNew.file), true);
    const saved = Object.fromEntries(history().map((j) => [j.id, j]));
    for (const old of [aOld, bOld]) {
      assert.equal(saved[old.id].status, "expired");
      assert.deepEqual(saved[old.id].filePaths, []);
    }
    for (const fresh of [aNew, bNew]) {
      assert.equal(saved[fresh.id].status, "completed");
      assert.deepEqual(saved[fresh.id].filePaths, [fresh.file]);
    }
    list = await jobsOf("a");
    assert.equal(list[aOld.id].status, "expired", "history record remains");

    // Clearing one owner's library never touches the other owner's jobs.
    assert.equal((await call("a", "/api/jobs/clear", true)).status, 200);
    assert.deepEqual(await jobsOf("a"), {});
    assert.equal(existsSync(aNew.file), false);
    list = await jobsOf("b");
    assert.deepEqual(Object.keys(list).sort(), [bNew.id, bOld.id].sort());
    assert.equal(existsSync(bNew.file), true);
    assert.equal((await call("b", `/api/jobs/${bNew.id}/files/0`)).status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
