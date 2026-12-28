import type { IncomingMessage } from "node:http";

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Refuses requests a website sent, including ones that point their own domain at this PC. */
export function isLocalRequest(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  return Boolean(host) && isLocalUrl(`http://${host}`) && (!origin || isLocalUrl(origin));
}
