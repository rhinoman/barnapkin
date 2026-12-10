// DNS-rebinding protection for the local daemon. The daemon binds to loopback
// only; these checks stop a malicious web page from reaching it through a
// hostname that resolves to 127.0.0.1.
import type { IncomingHttpHeaders } from "node:http";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The Host header must name a loopback host (any port, so the Vite dev proxy works). */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/** Browsers send Origin; non-browser clients (agents) usually do not. */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

export function isAllowedRequest(headers: IncomingHttpHeaders): boolean {
  return isLoopbackHost(headers.host) && isAllowedOrigin(headers.origin);
}
