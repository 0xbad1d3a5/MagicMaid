import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertInsideWorkspace,
  buildDockerRunArgs,
  DockerSandbox,
  getSandboxContainerName,
  getSandboxWorkspaceVolumeName,
  measureDirectoryBytes,
  normalizeSandboxPath,
  resolveDockerInvocation,
  toWslPath,
  type DockerCommandRunner,
} from "../dist/sandbox/docker-sandbox.js";

/** What `docker inspect` says about a running container. */
const inspected = (config: object = {}) => ({
  stdout: `true ${JSON.stringify({ ReadonlyRootfs: true, NetworkMode: "none", Binds: null, Dns: null, ...config })}\n`,
  stderr: "",
  exitCode: 0,
  timedOut: false,
});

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
      workspaceDir: "C:\\MagicMaid\\.data\\sandboxes\\200000000000000002\\workspace",
      image: "magic-maid-sandbox:latest",
      network: "none",
      memory: "2g",
      cpus: "2",
      pidsLimit: 256,
    });

    assert.equal(args[0], "run");
    assert.ok(args.includes("--user"));
    assert.equal(args[args.indexOf("--user") + 1], "1000:1000");
    assert.ok(args.includes("--init"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--cap-drop=ALL"));
    assert.ok(args.includes("--security-opt=no-new-privileges:true"));
    assert.equal(args[args.indexOf("--network") + 1], "none");
    assert.equal(args[args.indexOf("--memory") + 1], "2g");
    assert.equal(args[args.indexOf("--cpus") + 1], "2");
    assert.equal(args[args.indexOf("--pids-limit") + 1], "256");
    assert.equal(args[args.indexOf("--ulimit") + 1], "fsize=1073741824:1073741824");
    assert.ok(args.includes("/tmp:rw,nosuid,nodev,size=256m"));
    assert.ok(args.includes("/home/sandbox:rw,nosuid,nodev,uid=1000,gid=1000,size=128m"));
    assert.ok(
      args.includes(
        "C:\\MagicMaid\\.data\\sandboxes\\200000000000000002\\workspace:/workspace:rw",
      ),
    );
  });

  it("manages container lifecycle and executes commands, reads, writes, and lists via docker exec", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-docker-sandbox-"));
    try {
      const workspaceDir = path.join(tmpDir, "workspace");
      const calls: Array<{ args: string[]; input?: string | Buffer }> = [];
      let running = false;

      const fakeRunner: DockerCommandRunner = async (args, opts) => {
        calls.push({ args, input: opts?.input });
        if (args[0] === "inspect") {
          return running
            ? inspected()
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

      const request = JSON.stringify({ path: "status.log", ssh: null });
      await sandbox.collectScheduledText("print('ok')", request, new AbortController().signal);
      const collector = calls.at(-1)!;
      assert.equal(collector.input, request);
      assert.deepEqual(collector.args.slice(0, 7),
        ["exec", "-i", "-u", "1000:1000", "-w", "/workspace", sandbox.containerName]);
      assert.ok(collector.args.includes("python3"));
      assert.ok(!collector.args.includes("bash"));

      const writeRes = await sandbox.writeFile("notes/test.txt", "hello world");
      assert.equal(writeRes.path, "/workspace/notes/test.txt");
      assert.equal(writeRes.bytes, 11);

      await assert.rejects(
        () => sandbox.writeFile("../escape.txt", "nope"),
        /inside \/workspace/i,
      );
      await assert.rejects(
        () => sandbox.writeFile("/workspace", "nope"),
        /not \/workspace itself/i,
      );

      const readRes = await sandbox.readFile("notes/test.txt");
      assert.equal(readRes.path, "/workspace/notes/test.txt");
      assert.equal(readRes.content, "1: line one\n");

      const info = await sandbox.getInfo();
      assert.equal(info.running, true);
      assert.equal(info.read_only_rootfs, true);
      assert.equal(info.container_name, "magic-maid-sandbox-200000000000000002");
      assert.equal(info.network, "none");
      assert.equal(info.disk_limit_mb, 1024);

      await sandbox.resetContainer();
      assert.equal(calls.some((c) => c.args[0] === "rm" && c.args.includes("-f")), true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces workspace disk quota on writeFile and exec, and upgrades legacy non-readonly containers", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "discord-docker-quota-"));
    try {
      const workspaceDir = path.join(tmpDir, "workspace");
      let readOnly = false;
      let removed = 0;

      const fakeRunner: DockerCommandRunner = async (args) => {
        if (args[0] === "inspect") {
          return inspected({ ReadonlyRootfs: readOnly });
        }
        if (args[0] === "rm") {
          removed += 1;
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        }
        if (args[0] === "run") {
          readOnly = args.includes("--read-only");
          return { stdout: "new-cid\n", stderr: "", exitCode: 0, timedOut: false };
        }
        if (args[0] === "exec") {
          // Simulate command writing a 2 MB file that blows past the 1 MB test quota
          writeFileSync(path.join(workspaceDir, "bloated.bin"), Buffer.alloc(2 * 1024 * 1024));
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
      };

      const sandbox = new DockerSandbox({
        userId: "200000000000000002",
        workspaceDir,
        diskLimitMb: 1,
        dockerRunner: fakeRunner,
      });

      // Legacy non-readonly container is automatically recreated with --read-only
      await sandbox.ensureRunning();
      assert.equal(readOnly, true);
      assert.equal(removed, 1);

      // Fill workspace just under 1 MB -> writeFile that would cross 1 MB must reject
      writeFileSync(path.join(workspaceDir, "existing.bin"), Buffer.alloc(1024 * 1024 - 10));
      assert.equal(measureDirectoryBytes(workspaceDir), 1024 * 1024 - 10);
      await assert.rejects(
        () => sandbox.writeFile("extra.txt", "this exceeds 10 bytes"),
        /Workspace disk quota exceeded/i,
      );

      // exec that grows workspace past 1 MB flags quota_exceeded, and the container stays for everything else in it
      const execRes = await sandbox.exec("dd if=/dev/zero of=bloated.bin bs=1M count=2");
      assert.equal(execRes.quota_exceeded, true);
      assert.equal(execRes.exit_code, 0, "it did finish");
      assert.match(execRes.stderr, /Workspace disk quota exceeded/i);
      assert.equal(removed, 1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("stops the writer only when the workspace is over its limit and still filling up", async () => {
    const mb = 1024 * 1024;
    let size = 0;
    let stops = 0;
    const commands: string[] = [];
    const sandbox = new DockerSandbox({
      userId: "1",
      workspaceDir: "unused",
      workspaceMode: "volume",
      diskLimitMb: 100,
      dockerRunner: async (args) => {
        const reply = { stdout: `${size} 0\n`, stderr: "", exitCode: size < 0 ? 1 : 0, timedOut: false };
        commands.push(args[0]);
        if (args[0] === "inspect") return inspected({ Binds: ["magic-maid-sandbox-ws-1:/workspace:rw"] });
        if (!args.at(-1)?.includes("quota exceeded")) return reply;
        stops += 1;
        return reply;
      },
    });
    const check = async (bytes: number) => {
      size = bytes;
      const before = stops;
      await sandbox.enforceDiskLimit();
      return stops > before;
    };
    assert.equal(await check(120 * mb), false, "it was already over the limit when Teto started");
    assert.equal(await check(120.6 * mb), false, "a command's own small files");
    assert.equal(await check(121.2 * mb), true, "but they add up");
    assert.equal(await check(121.2 * mb), false, "nothing is written any more");
    assert.equal(await check(110 * mb), false, "files are being deleted");
    assert.equal(await check(50 * mb), false);
    assert.equal(await check(90 * mb), false, "within the limit");
    assert.equal(await check(105 * mb), true);

    await assert.rejects(check(-1), /couldn't be measured/);
    assert.equal(await check(105 * mb), false, "a failed check doesn't make everything look new");

    assert.equal(await check(150 * mb), true);
    assert.equal(await check(150 * mb), false);
    assert.equal(commands.includes("rm"), false, "a single large file, already finished");
    for (const total of [152, 154]) assert.equal(await check(total * mb), true);
    assert.equal(commands.includes("rm"), false);
    assert.equal(await check(156 * mb), true);
    assert.equal(commands.includes("rm"), true, "stopping writers doesn't help");
  });

  it("reads usage without starting a container, and tells a missing one from a Docker failure", async () => {
    const reply = (stdout: string, stderr = "") => ({ stdout, stderr, exitCode: stderr ? 1 : 0, timedOut: false });
    const read = async (inspect: ReturnType<typeof reply>, exec = reply("")) => {
      const commands: string[] = [];
      const sandbox = new DockerSandbox({
        userId: "1",
        workspaceDir: "unused",
        workspaceMode: "volume",
        diskLimitMb: 4096,
        dockerRunner: async ([command]) => {
          commands.push(command);
          return command === "inspect" ? inspect : exec;
        },
      });
      return { usage: await sandbox.readUsage(), commands };
    };
    const running = reply("true 2026-01-10T00:00:00Z\n");
    assert.deepEqual(await read(running, reply("1000 0\n2000 max 54 256\n")), {
      usage: {
        startedAt: "2026-01-10T00:00:00Z", diskBytes: 1000, diskLimitBytes: 4096 * 1024 ** 2,
        memoryBytes: 2000, memoryLimitBytes: null, processes: 54, processLimit: 256,
      },
      commands: ["inspect", "exec"],
    });
    assert.deepEqual(await read(reply("false 2026-01-10T00:00:00Z\n")), { usage: null, commands: ["inspect"] });
    assert.deepEqual(await read(reply("", "Error: No such object: x")), { usage: null, commands: ["inspect"] });
    await assert.rejects(read(reply("", "Cannot connect to the Docker daemon")), /Cannot connect/);
    await assert.rejects(read(running, reply("", "exec failed")), /exec failed/);
  });

  it("converts Windows paths to WSL paths and builds wsl.exe docker invocations for headless WSL2 backend", () => {
    assert.equal(
      toWslPath("C:\\MagicMaid\\.data\\sandboxes\\200000000000000002\\workspace"),
      "/mnt/c/MagicMaid/.data/sandboxes/200000000000000002/workspace",
    );
    assert.equal(toWslPath("C:/Users/Test"), "/mnt/c/Users/Test");
    assert.equal(toWslPath("/mnt/d/already/posix"), "/mnt/d/already/posix");

    const inv = resolveDockerInvocation(["ps", "-q"], {
      dockerBackend: "wsl",
      wslDistro: "Ubuntu",
    });
    assert.equal(inv.command, "wsl.exe");
    assert.deepEqual(inv.args, [
      "-d",
      "Ubuntu",
      "--exec",
      "docker",
      "-H",
      "unix:///run/discord-sandbox-docker.sock",
      "ps",
      "-q",
    ]);

    const wslArgs = buildDockerRunArgs({
      containerName: getSandboxContainerName("200000000000000002"),
      userId: "200000000000000002",
      workspaceDir: "C:\\MagicMaid\\.data\\sandboxes\\200000000000000002\\workspace",
      image: "magic-maid-sandbox:latest",
      network: "none",
      memory: "2g",
      cpus: "2",
      pidsLimit: 256,
      dockerBackend: "wsl",
    });
    assert.ok(
      wslArgs.includes(
        "/mnt/c/MagicMaid/.data/sandboxes/200000000000000002/workspace:/workspace:rw",
      ),
    );
  });

  it("supports per-user extraMounts and recreates container when network or mounts change", async () => {
    const args = buildDockerRunArgs({
      containerName: getSandboxContainerName("200000000000000002"),
      userId: "200000000000000002",
      workspaceDir: "C:\\MagicMaid\\.data\\sandboxes\\200000000000000002\\workspace",
      image: "magic-maid-sandbox:latest",
      network: "gpu-only",
      extraMounts: ["/var/lib/discord-sandbox-ssh/200000000000000002:/home/sandbox/.ssh:ro"],
      memory: "2g",
      cpus: "2",
      pidsLimit: 256,
      dockerBackend: "wsl",
    });
    assert.ok(args.includes("--network"));
    assert.equal(args[args.indexOf("--network") + 1], "gpu-only");
    assert.ok(
      args.includes("/var/lib/discord-sandbox-ssh/200000000000000002:/home/sandbox/.ssh:ro"),
    );

    const calls: string[][] = [];
    const ws = mkdtempSync(path.join(os.tmpdir(), "dmcp-sb-net-"));
    try {
      const sb = new DockerSandbox({
        userId: "200000000000000002",
        workspaceDir: ws,
        network: "gpu-only",
        extraMounts: ["/var/lib/discord-sandbox-ssh/200000000000000002:/home/sandbox/.ssh:ro"],
        dockerRunner: async (dockerArgs) => {
          calls.push(dockerArgs);
          if (dockerArgs[0] === "inspect") {
            return inspected({ Binds: ["/tmp/ws:/workspace:rw"] });
          }
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        },
      });
      await sb.ensureRunning();
      assert.equal(calls[0][0], "inspect");
      assert.equal(calls[1][0], "rm");
      assert.equal(calls[2][0], "run");
      assert.ok(
        calls[2].includes("/var/lib/discord-sandbox-ssh/200000000000000002:/home/sandbox/.ssh:ro"),
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("recreates the container when it still has a mount or DNS server that was removed from the settings", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "dmcp-sb-stale-"));
    const shared = "/srv/shared:/shared:ro";
    const commandsFor = async (binds: string[], extraMounts: string[], dns: string[] = []) => {
      const commands: string[] = [];
      const sb = new DockerSandbox({
        userId: "200000000000000002",
        workspaceDir: ws,
        network: "none",
        extraMounts,
        dockerRunner: async (dockerArgs) => {
          commands.push(dockerArgs[0]);
          return dockerArgs[0] === "inspect" ? inspected({ Binds: binds, Dns: dns }) : { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        },
      });
      await sb.ensureRunning();
      return commands;
    };
    try {
      const workspace = "C:\\data\\workspace:/workspace:rw";
      assert.deepEqual(await commandsFor([workspace, shared], []), ["inspect", "rm", "run"]);
      assert.deepEqual(await commandsFor([workspace, shared], [shared]), ["inspect"]);
      assert.deepEqual(await commandsFor([workspace], []), ["inspect"]);
      assert.deepEqual(await commandsFor([workspace], [], ["1.1.1.1"]), ["inspect", "rm", "run"]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("uses the container that another command creates at the same moment", async () => {
    const commands: string[] = [];
    const sandbox = new DockerSandbox({
      userId: "1",
      workspaceDir: "unused",
      workspaceMode: "volume",
      dockerRunner: async ([command]) => {
        commands.push(command);
        const failed = { stdout: "", exitCode: 1, timedOut: false };
        if (command === "run") return { ...failed, stderr: 'Conflict. The container name "/x" is already in use by container "y".' };
        return commands.length > 2 ? inspected({ Binds: ["magic-maid-sandbox-ws-1:/workspace:rw"] }) : { ...failed, stderr: "No such object" };
      },
    });
    await sandbox.ensureRunning();
    assert.deepEqual(commands, ["inspect", "run", "inspect"]);
  });

  it("supports Docker-managed volume workspace mode and custom DNS without touching host workspace dir", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "dmcp-sb-vol-"));
    const unusedHostWorkspace = path.join(tmpDir, "should-not-exist");
    try {
      const volName = getSandboxWorkspaceVolumeName("200000000000000002");
      assert.equal(volName, "magic-maid-sandbox-ws-200000000000000002");

      const args = buildDockerRunArgs({
        containerName: getSandboxContainerName("200000000000000002"),
        userId: "200000000000000002",
        workspaceDir: unusedHostWorkspace,
        workspaceMode: "volume",
        image: "magic-maid-sandbox:latest",
        network: "internet-gpu",
        dns: ["1.1.1.1", "8.8.8.8"],
        memory: "2g",
        cpus: "2",
        pidsLimit: 256,
        dockerBackend: "wsl",
      });
      assert.ok(args.includes(`${volName}:/workspace:rw`));
      assert.ok(!args.some((a) => a.includes("should-not-exist")));
      const dnsIdx = args.indexOf("--dns");
      assert.ok(dnsIdx > 0);
      assert.equal(args[dnsIdx + 1], "1.1.1.1");
      assert.equal(args[dnsIdx + 2], "--dns");
      assert.equal(args[dnsIdx + 3], "8.8.8.8");

      const calls: string[][] = [];
      let currentBinds = ["/mnt/d/old/workspace:/workspace:rw"];
      let currentDns: string[] | null = null;
      let volumeBytes = 1024 * 1024 - 5;

      const sb = new DockerSandbox({
        userId: "200000000000000002",
        workspaceDir: unusedHostWorkspace,
        workspaceMode: "volume",
        network: "internet-gpu",
        dns: ["1.1.1.1", "8.8.8.8"],
        diskLimitMb: 1,
        dockerRunner: async (dockerArgs) => {
          calls.push(dockerArgs);
          if (dockerArgs[0] === "inspect") {
            return inspected({ NetworkMode: "internet-gpu", Binds: currentBinds, Dns: currentDns });
          }
          if (dockerArgs[0] === "run") {
            currentBinds = [`${volName}:/workspace:rw`];
            currentDns = ["1.1.1.1", "8.8.8.8"];
            return { stdout: "cid-vol\n", stderr: "", exitCode: 0, timedOut: false };
          }
          if (dockerArgs[0] === "exec" && dockerArgs.includes("python3")) {
            return { stdout: `${volumeBytes} 0\n`, stderr: "", exitCode: 0, timedOut: false };
          }
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        },
      });

      // Migrating from host bind mount to named volume triggers clean recreate
      await sb.ensureRunning();
      assert.equal(calls[0][0], "inspect");
      assert.equal(calls[1][0], "rm");
      assert.equal(calls[2][0], "run");
      assert.equal(existsSync(unusedHostWorkspace), false);

      // Volume quota enforcement rejects write exceeding 1 MB limit
      await assert.rejects(
        () => sb.writeFile("big.txt", "exceeds remaining 5 bytes"),
        /Workspace disk quota exceeded/i,
      );

      // getInfo reports volume mode, volume name, DNS, and container-measured usage
      volumeBytes = 512 * 1024;
      const info = await sb.getInfo();
      assert.equal(info.workspace_mode, "volume");
      assert.equal(info.workspace_volume, volName);
      assert.deepEqual(info.dns, ["1.1.1.1", "8.8.8.8"]);
      assert.equal(info.disk_used_mb, 0.5);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
