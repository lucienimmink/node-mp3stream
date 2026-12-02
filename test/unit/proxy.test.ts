import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchPublicResource,
  isAllowedContentType,
  parseProxyUrl,
} from "../../src/modules/proxy.ts";

test("proxy accepts RSS and XML media types but continues to reject HTML", () => {
  assert.equal(isAllowedContentType("text/xml"), true);
  assert.equal(isAllowedContentType("application/rss+xml"), true);
  assert.equal(isAllowedContentType("application/atom+xml"), true);
  assert.equal(isAllowedContentType("text/html"), false);
});

test("proxy accepts public HTTP API URLs with encoded query parameters", () => {
  const url = parseProxyUrl(
    'https://api.deezer.com/search/artist?q=artist%3A%2230%20Seconds%20To%20Mars%22'
  );
  assert.equal(url.hostname, "api.deezer.com");
  assert.equal(url.pathname, "/search/artist");
  assert.match(url.search, /30%20Seconds%20To%20Mars/);
});

test("proxy rejects private addresses and non-HTTP schemes", async () => {
  await assert.rejects(fetchPublicResource("http://127.0.0.1/admin"), {
    statusCode: 400,
  });
  assert.throws(() => parseProxyUrl("file:///etc/passwd"), {
    message: "Unsupported proxy target",
  });
});
