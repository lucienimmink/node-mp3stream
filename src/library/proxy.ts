import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { LookupOptions } from "node:dns";
import type { IncomingMessage } from "node:http";

const maxResponseSize = 5 * 1024 * 1024;
const allowedContentTypes =
  /^image\/(jpeg|png|gif|webp|avif|bmp|tiff|x-icon)$/;
const allowedFeedContentTypes = new Set([
  "application/atom+xml",
  "application/rss+xml",
  "application/xml",
  "text/xml",
]);
const blockedIPv4Addresses = new BlockList();
const blockedIPv6Addresses = new BlockList();
const globalIPv6Addresses = new BlockList();

const blockedIPv4Subnets: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const blockedIPv6Subnets: Array<[string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
];

for (const [address, prefix] of blockedIPv4Subnets) {
  blockedIPv4Addresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of blockedIPv6Subnets) {
  blockedIPv6Addresses.addSubnet(address, prefix, "ipv6");
}
globalIPv6Addresses.addSubnet("2000::", 3, "ipv6");

export class ProxyError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function isAllowedContentType(contentType: string): boolean {
  return (
    contentType === "application/json" ||
    allowedContentTypes.test(contentType) ||
    allowedFeedContentTypes.has(contentType)
  );
}

interface ResolvedAddress {
  address: string;
  family: number;
}

interface ProxyResponse {
  body: Buffer;
  contentType: string;
}

function isPublicAddress({ address, family }: ResolvedAddress): boolean {
  if (family === 4) {
    return !blockedIPv4Addresses.check(address, "ipv4");
  }
  return (
    globalIPv6Addresses.check(address, "ipv6") &&
    !blockedIPv6Addresses.check(address, "ipv6")
  );
}

export function parseProxyUrl(remote: string): URL {
  if (!remote || remote.length > 2048) {
    throw new ProxyError("Invalid proxy target", 400);
  }

  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    throw new ProxyError("Invalid proxy target", 400);
  }

  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    (url.port &&
      !(
        (url.protocol === "http:" && url.port === "80") ||
        (url.protocol === "https:" && url.port === "443")
      ))
  ) {
    throw new ProxyError("Unsupported proxy target", 400);
  }
  return url;
}

async function resolvePublicHost(hostname: string): Promise<ResolvedAddress[]> {
  const ipVersion = isIP(hostname);
  const addresses: ResolvedAddress[] = ipVersion
    ? [{ address: hostname, family: ipVersion }]
    : await lookup(hostname, { all: true, verbatim: true });

  if (
    !addresses.length ||
    addresses.some(
      (address) =>
        (address.family !== 4 && address.family !== 6) ||
        !isPublicAddress(address)
    )
  ) {
    throw new ProxyError("Proxy target resolves to a restricted address", 400);
  }
  return addresses;
}

function requestRemote(
  url: URL,
  addresses: ResolvedAddress[]
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const lookupPinned: LookupFunction = (
      _hostname: string,
      options: LookupOptions,
      callback
    ) => {
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const address = addresses[0];
      if (!address) {
        callback(
          Object.assign(new Error("No public DNS address is available"), {
            code: "ENOTFOUND",
          }),
          "",
          0
        );
        return;
      }
      callback(null, address.address, address.family);
    };

    const request = transport.get(url, { lookup: lookupPinned }, resolve);
    request.setTimeout(10_000, () => {
      request.destroy(new ProxyError("Proxy request timed out", 502));
    });
    request.once("error", reject);
  });
}

export async function fetchPublicResource(remote: string): Promise<ProxyResponse> {
  const url = parseProxyUrl(remote);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await resolvePublicHost(hostname);
  const response = await requestRemote(url, addresses);

  if (response.statusCode !== 200) {
    response.resume();
    throw new ProxyError("Remote server returned an error", 502);
  }

  const contentType = response.headers["content-type"]
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (!contentType || !isAllowedContentType(contentType)) {
    response.resume();
    throw new ProxyError("Remote response has an unsupported content type", 415);
  }

  const contentLength = Number(response.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxResponseSize) {
    response.destroy();
    throw new ProxyError("Remote response exceeds size limit", 413);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxResponseSize) {
      response.destroy();
      throw new ProxyError("Remote response exceeds size limit", 413);
    }
    chunks.push(buffer);
  }

  return { body: Buffer.concat(chunks), contentType };
}
