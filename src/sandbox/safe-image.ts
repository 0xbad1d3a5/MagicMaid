import { crc32, deflateSync } from "node:zlib";
import type { DockerCommandRunner } from "./docker-sandbox.js";

export const PIXELS_IMAGE = "magic-maid-pixels:latest";
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** Models see about this much detail. If the image is still too large to send, a smaller one is made. */
const LONGEST_SIDES = [1568, 1100, 760];
const MAX_PNG_BYTES = 3_500_000;
const TIMEOUT_MS = 10_000;
const HEADER_BYTES = 16;

export interface SafeImage {
  png: Buffer;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

const pixelArgs = (longestSide: number) => [
  "run", "--rm", "-i",
  // It's only ever built here, so nothing with that name may be downloaded.
  "--pull", "never",
  "--network", "none",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges:true",
  "--pids-limit", "32",
  // 24 megapixels take about 300 MB.
  "--memory", "512m",
  "--memory-swap", "512m",
  "--cpus", "1",
  // Docker would otherwise write all the pixels to its log.
  "--log-driver", "none",
  PIXELS_IMAGE,
  String(longestSide),
];

/**
 * Makes a new image with the same content. The original is only opened in a throwaway container, and what comes out of
 * that is plain pixels, so nothing hidden or malicious in the file gets any further.
 */
export async function rebuildImage(docker: DockerCommandRunner, original: Buffer): Promise<SafeImage> {
  let image: SafeImage | null = null;
  for (const side of LONGEST_SIDES) {
    image = await redraw(docker, original, side);
    if (image.png.length <= MAX_PNG_BYTES) return image;
  }
  throw new Error("The image is too detailed to send. Try a smaller part of it.");
}

async function redraw(docker: DockerCommandRunner, original: Buffer, side: number): Promise<SafeImage> {
  const maxOutputBytes = HEADER_BYTES + side * side * 4;
  const res = await docker(pixelArgs(side), { input: original, timeoutMs: TIMEOUT_MS, maxOutputBytes });
  if (res.timedOut) throw new Error("Opening the image took too long.");
  if (res.exitCode !== 0) {
    const reason = res.stderr.trim();
    if (/unable to find image|no such image/i.test(reason)) throw new Error("Viewing images isn't set up on this Teto.");
    throw new Error(`Couldn't open the image: ${reason.slice(0, 200) || `exit ${res.exitCode}`}.`);
  }
  const output = res.rawStdout ?? Buffer.alloc(0);
  if (output.length < HEADER_BYTES) throw new Error("Couldn't open the image: no pixels came back.");
  const [originalWidth, originalHeight, width, height] = [0, 4, 8, 12].map((at) => output.readUInt32BE(at));
  if (width < 1 || height < 1 || width > side || height > side || output.length !== HEADER_BYTES + width * height * 4) {
    throw new Error("Couldn't open the image: the pixels don't match its size.");
  }
  return { png: encodePng(output.subarray(HEADER_BYTES), width, height), width, height, originalWidth, originalHeight };
}

/** Pixels are 4 bytes each: red, green, blue, opacity. */
export function encodePng(pixels: Buffer, width: number, height: number): Buffer {
  const stride = width * 4;
  // Every row starts with how it's stored. 1 means as the difference to the pixel on the left, which compresses better.
  const rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const from = y * stride;
    const to = y * (stride + 1);
    rows[to] = 1;
    for (let x = 0; x < stride; x++) rows[to + 1 + x] = pixels[from + x] - (x < 4 ? 0 : pixels[from + x - 4]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const result = Buffer.alloc(body.length + 8);
  result.writeUInt32BE(data.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), body.length + 4);
  return result;
}
