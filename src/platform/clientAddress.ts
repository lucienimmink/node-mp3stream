import { BlockList, isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";

const localAddresses = new BlockList();
localAddresses.addSubnet("127.0.0.0", 8, "ipv4");
localAddresses.addSubnet("10.0.0.0", 8, "ipv4");
localAddresses.addSubnet("172.16.0.0", 12, "ipv4");
localAddresses.addSubnet("192.168.0.0", 16, "ipv4");
localAddresses.addSubnet("169.254.0.0", 16, "ipv4");
localAddresses.addAddress("::1", "ipv6");
localAddresses.addSubnet("fc00::", 7, "ipv6");
localAddresses.addSubnet("fe80::", 10, "ipv6");

/** An IPv4 address that a dual-stack socket reports as IPv6, as plain IPv4. */
const plain = (address: string) => address.trim().replace(/^::ffff:(?=\d+\.)/i, "");

const isLocal = (address: string) => localAddresses.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

/** The address at the other end of the connection: the client, or the reverse proxy. */
export function socketAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // No socket, e.g. requests made in-process through app.request().
    return undefined;
  }
}

/**
 * Whose request it is. X-Forwarded-For counts only from a local address, where the
 * reverse proxy is, and then only its last entry: the proxy added that one, and
 * the client may have made up those before it.
 */
export function clientAddress(c: Context): string {
  const socket = plain(socketAddress(c) ?? "");
  if (!isIP(socket)) return "unknown";
  if (!isLocal(socket)) return socket;
  const forwarded = plain(c.req.header("x-forwarded-for")?.split(",").at(-1) ?? "");
  return isIP(forwarded) ? forwarded : socket;
}
