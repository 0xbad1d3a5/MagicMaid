import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertInsideWorkspace,
  buildDockerRunArgs,
  DockerSandbox,
  getSandboxContainerName,
  normalizeSandboxPath,
  type DockerCommandRunner,
} from "../dist/docker-sandbox.js";

describe("DockerSandbox helpers & container hardening", () => {
  it("normalizes sandbox paths and blocks workspace escape on writes", () => {
    assert.equal(normalizeSandboxPath("hello.py"), "/workspace/hello.py");
    assert.equal(normalizeSandboxPath("sub\\dir\\a.txt"), "/workspace/sub/dir/a.txt");
    assert.equal(normalizeSandboxPath("/workspace/../etc/passwd"), "/etc/passwd");
    assert.throws(() => normalizeSandboxPath("bad\0path"), /null bytes/i);

    assert.equal(assertInsideWorkspace("/workspace/src/app.py"), "/workspace/src/app.py");
    assert.throws(() => assertInsideWorkspace("/etc/passwd"), /inside \/workspace/i);
    assert.throws(() => assertInsideWorkspace("/workspace2/evil"), /inside \/workspace/i);
  });

  it("builds hardened docker run args with non-root user, dropped caps, no-new-privileges, air-gapped network, and limits", () => {
    const args = buildDockerRunArgs({
      containerName: getSandboxContainerName("200000000000000002"),
      userId: "200000000000000002",
      workspaceDir: "C:\\DiscordMCP\\.data\\sandboxes\\200000000000000002\\workspace",
      image: "discord-mcp-sandbox:latest",
      network: "none",
      memory: "2g",
      cpus: "2",
      pidsLimit: 256,
    });

    assert.equal(args[0], "run");
    assert.ok(args.includes("--user"));
    assert.equal(args[args.indexOf("--user") + 1], "1000:1000");
    assert.ok(args.includes("--cap-drop=ALL"));
    assert.ok(args.includes("--security-opt=no-new-privileges:true"));
    assert.equal(args[args.indexOf("--network") + 1], "none");
    assert.equal(args[args.indexOf("--memory") + 1], "2g");
    assert.equal(args[args.indexOf("--cpus") + 1], "2");
    assert.equal(args[args.indexOf("--pids-limit") + 1], "256");
    assert.ok(
      args.includes(
        "C:\\DiscordMCP\\.data\\sandboxes\\200000000000000002\\workspace:/workspace:rw",
      ),
    );
  });

  it("manages container lifecycle and executes commands, reads, writes, and lists via docker exec", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-docker-sandbox-"));
    try {
      const workspaceDir = path.join(tmpDir, "workspace");
      const calls: Array<{ args: string[]; input?: string }> = [];
      let running = false;

      const fakeRunner: DockerCommandRunner = async (args, opts) => {
        calls.push({ args, input: opts?.input });
        if (args[0] === "inspect") {
          return running
            ? { stdout: "true\n", stderr: "", exitCode: 0, timedOut: false }
            : { stdout: "", stderr: "No such object", exitCode: 1, timedOut: false };
        }
        if (args[0] === "run") {
          running = true;
          return { stdout: "container-id-123\n", stderr: "", exitCode: 0, timedOut: false };
        }
        if (args[0] === "rm") {
          running = false;
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        }
        if (args[0] === "exec") {
          if (args.includes("bash")) {
            return { stdout: "hello from linux\n", stderr: "", exitCode: 0, timedOut: false };
          }
          if (opts?.input !== undefined) {
            return {
              stdout: String(Buffer.byteLength(opts.input, "utf8")),
              stderr: "",
              exitCode: 0,
              timedOut: false,
            };
          }
          return { stdout: "1: line one\n", stderr: "", exitCode: 0, timedOut: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      };

      const sandbox = new DockerSandbox({
        userId: "200000000000000002",
        workspaceDir,
        dockerRunner: fakeRunner,
      });

      const execRes = await sandbox.exec("echo hi");
      assert.equal(execRes.exit_code, 0);
      assert.equal(execRes.stdout, "hello from linux\n");
      assert.equal(calls.some((c) => c.args[0] === "run"), true);

      const writeRes = await sandbox.writeFile("notes/test.txt", "hello world");
      assert.equal(writeRes.path, "/workspace/notes/test.txt");
      assert.equal(writeRes.bytes, 11);

      await assert.rejects(
        () => sandbox.writeFile("../escape.txt", "nope"),
        /inside \/workspace/i,
      );

      const readRes = await sandbox.readFile("notes/test.txt");
      assert.equal(readRes.path, "/workspace/notes/test.txt");
      assert.equal(readRes.content, "1: line one\n");

      const info = await sandbox.getInfo();
      assert.equal(info.running, true);
      assert.equal(info.container_name, "discord-mcp-sandbox-200000000000000002");
      assert.equal(info.network, "none");

      await sandbox.resetContainer();
      assert.equal(calls.some((c) => c.args[0] === "rm" && c.args.includes("-f")), true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
