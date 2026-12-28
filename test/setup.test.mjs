import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const skip = process.platform === "win32" && "needs POSIX tar and sh";
const which = (name) =>
  spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
    encoding: "utf8",
  }).stdout.trim();

// Runs scripts/setup.mjs in a scratch project, on a pretend platform, with a
// PATH that has no FFmpeg and with GitHub replaced by local files.
function runSetup(t, { platform, arch, toolExit = 0, badDigest = false }) {
  const dir = mkdtempSync(path.join(tmpdir(), "flux-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const d of ["scripts", "path", "assets/build/bin"])
    mkdirSync(path.join(dir, d), { recursive: true });
  copyFileSync(
    new URL("../scripts/setup.mjs", import.meta.url),
    path.join(dir, "scripts/setup.mjs"),
  );
  for (const tool of ["tar", "xz"])
    symlinkSync(which(tool), path.join(dir, "path", tool));
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const file = path.join(dir, "assets/build/bin", tool);
    writeFileSync(file, `#!/bin/sh\nexit ${toolExit}\n`);
    chmodSync(file, 0o755);
  }
  const archive = path.join(dir, "assets/ffmpeg.tar.xz");
  assert.equal(
    spawnSync("tar", ["-cJf", archive, "-C", path.join(dir, "assets"), "build"])
      .status,
    0,
  );
  const digest = createHash("sha256")
    .update(badDigest ? "other" : readFileSync(archive))
    .digest("hex");
  writeFileSync(
    path.join(dir, "stub.mjs"),
    `import { readFileSync, appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
Object.defineProperty(process, "platform", { value: "${platform}" });
Object.defineProperty(process, "arch", { value: "${arch}" });
const engine = Buffer.from("engine");
const asset = (name, digest) => ({ name, digest: "sha256:" + digest, browser_download_url: "https://assets.test/" + name });
globalThis.fetch = async (url) => {
  if (url.startsWith("https://assets.test/")) {
    const name = url.split("/").pop();
    appendFileSync("downloads.txt", name + "\\n");
    return new Response(name.startsWith("ffmpeg") ? readFileSync("assets/ffmpeg.tar.xz") : engine);
  }
  const engineDigest = createHash("sha256").update(engine).digest("hex");
  return Response.json({ tag_name: "latest", assets: url.includes("yt-dlp")
    ? ["yt-dlp_macos", "yt-dlp_linux", "yt-dlp_linux_aarch64"].map((n) => asset(n, engineDigest))
    : ["linux64", "linuxarm64"].map((n) => asset("ffmpeg-master-latest-" + n + "-gpl.tar.xz", "${digest}")) });
};
`,
  );
  const run = spawnSync(
    process.execPath,
    ["--import", "./stub.mjs", "scripts/setup.mjs"],
    {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: path.join(dir, "path") },
    },
  );
  return {
    ...run,
    has: (name) => existsSync(path.join(dir, "bin", name)),
    downloads: readFileSync(path.join(dir, "downloads.txt"), "utf8"),
  };
}

for (const [arch, build] of [
  ["x64", "linux64"],
  ["arm64", "linuxarm64"],
])
  test(`setup installs FFmpeg on Linux ${arch}`, { skip }, (t) => {
    const run = runSetup(t, { platform: "linux", arch });
    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.downloads,
      new RegExp(`^ffmpeg-master-latest-${build}-gpl\\.tar\\.xz$`, "m"),
    );
    assert.ok(run.has("ffmpeg") && run.has("ffprobe"));
    assert.ok(!run.has("ffmpeg-extracted"));
  });

test("setup rejects an FFmpeg archive with a wrong checksum", { skip }, (t) => {
  const run = runSetup(t, { platform: "linux", arch: "x64", badDigest: true });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Checksum verification failed/);
  assert.ok(!run.has("ffmpeg"));
});

test("setup removes an FFmpeg build that cannot run here", { skip }, (t) => {
  const run = runSetup(t, { platform: "linux", arch: "x64", toolExit: 1 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /does not run on this system.*apk add ffmpeg/);
  assert.ok(!run.has("ffmpeg") && !run.has("ffprobe"));
});

test("setup explains how to install FFmpeg on macOS", { skip }, (t) => {
  const run = runSetup(t, { platform: "darwin", arch: "arm64" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /brew install ffmpeg/);
  assert.doesNotMatch(run.downloads, /ffmpeg/);
});
