import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createSandboxMcpServer } from "../dist/sandbox-mcp.js";
import { DockerSandbox, type DockerCommandRunner } from "../dist/sandbox/docker-sandbox.js";
import { rebuildImage } from "../dist/sandbox/safe-image.js";

const reply = { stdout: "", stderr: "", exitCode: 0, timedOut: false };

/** What the container answers: the original size, the new size, and the pixels. */
function pixels(width: number, height: number, data = Buffer.alloc(width * height * 4, 7), original = [width, height]) {
  const header = Buffer.alloc(16);
  [...original, width, height].forEach((n, i) => header.writeUInt32BE(n, i * 4));
  return { ...reply, rawStdout: Buffer.concat([header, data]) };
}

/** The pixels in a PNG made by Teto. */
function decode(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const rows = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width * 4; x++) out[y * width * 4 + x] = rows[y * (width * 4 + 1) + 1 + x] + (x < 4 ? 0 : out[y * width * 4 + x - 4]);
  }
  return { width, height, pixels: out };
}

describe("Images from a sandbox", () => {
  it("are opened in a throwaway container and made anew from its pixels", async () => {
    const data = randomBytes(30 * 20 * 4);
    const calls: Array<{ args: string[]; input: unknown }> = [];
    const original = Buffer.from("anything");
    const image = await rebuildImage(async (args, options) => {
      calls.push({ args, input: options?.input });
      return pixels(30, 20, data, [3000, 2000]);
    }, original);
    assert.deepEqual(decode(image.png), { width: 30, height: 20, pixels: data });
    assert.deepEqual([image.originalWidth, image.originalHeight], [3000, 2000]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, original);
    const command = calls[0].args.join(" ");
    for (const limit of ["--rm", "--pull never", "--network none", "--read-only", "--cap-drop=ALL", "--memory 512m", "--log-driver none"]) {
      assert.ok(command.includes(limit), limit);
    }
  });

  it("are refused if anything but the right number of pixels comes back", async () => {
    const answers = [
      { ...reply, rawStdout: Buffer.from("PNG") },
      pixels(30, 20, Buffer.alloc(30 * 20 * 4 + 1)),
      pixels(30, 20, Buffer.alloc(10)),
      pixels(0, 20),
      pixels(1, 5000),
      { ...reply, exitCode: 1, stderr: "it isn't a PNG, JPEG or WebP image" },
      { ...reply, exitCode: null, timedOut: true },
    ];
    for (const answer of answers) await assert.rejects(rebuildImage(async () => answer, Buffer.alloc(1)), /image/);
    const missing = { ...reply, exitCode: 125, stderr: "docker: Error response from daemon: No such image: magic-maid-pixels:latest" };
    await assert.rejects(rebuildImage(async () => missing, Buffer.alloc(1)), /isn't set up/);
  });

  it("get smaller until they can be sent", async () => {
    const image = await rebuildImage(async (args) => {
      const side = Number(args.at(-1));
      return pixels(side, side, randomBytes(side * side * 4), [4000, 4000]);
    }, Buffer.alloc(1));
    assert.equal(image.width, 760);
  });

  it("reach Copilot as images, and other files don't", async () => {
    const run: DockerCommandRunner = async (args) => {
      if (args[0] === "inspect") {
        return { ...reply, stdout: `true ${JSON.stringify({ ReadonlyRootfs: true, NetworkMode: "none", Binds: null, Dns: null })}` };
      }
      if (args[0] === "exec") return { ...reply, rawStdout: Buffer.alloc(args.at(-1) === "/workspace/huge.png" ? 20 * 1024 * 1024 + 1 : 5) };
      return pixels(3, 2, undefined, [3000, 2000]);
    };
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    const server = createSandboxMcpServer(new DockerSandbox({ userId: "1", workspaceDir: "unused", dockerRunner: run }));
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const view = async (path: string) => (await client.callTool({ name: "view_image", arguments: { path } })) as unknown as { content: Array<Record<string, string>>; isError?: boolean };

    const { content } = await view("page.png");
    assert.equal(content[0].text, "page.png: 3000x2000, shown at 3x2");
    assert.deepEqual([content[1].type, content[1].mimeType], ["image", "image/png"]);
    assert.equal(decode(Buffer.from(content[1].data, "base64")).width, 3);
    const huge = await view("huge.png");
    assert.equal(huge.isError, true);
    assert.match(huge.content[0].text, /larger than 20 MB/);
    await client.close();
  });
});
