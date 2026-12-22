import test from "node:test";
import assert from "node:assert/strict";
import { redact, reportTooSoon } from "../../src/platform/clientReports.ts";

test("redact takes out tokens, media addresses and query strings", () => {
  const cases: [string, string][] = [
    ["GET http://user:pass@nas:16882/api/media/AbC_-9 failed", "GET http://nas:16882/api/media/[token] failed"],
    ["Authorization: Bearer eyJhbGci.eyJuYW1l.c2ln", "Authorization: Bearer [token]"],
    ["https://ws.audioscrobbler.com/2.0/?method=x&sk=abc&api_sig=1 broke", "https://ws.audioscrobbler.com/2.0/ broke"],
    ["at play (https://www.jsmusicdb.com/index.js?v=1:200:14)", "at play (https://www.jsmusicdb.com/index.js:200:14)"],
    ['{"refreshToken":"abc","n":1}', '{"refreshToken":"[removed]","n":1}'],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input), expected);
});

test("redact leaves ordinary text alone", () => {
  for (const text of ["Unexpected token < in JSON", "AC/DC - Are you ready?", "at play (index.js:1:200)"]) {
    assert.equal(redact(text), text);
  }
});

test("redact does not take long over long text without spaces", () => {
  for (const part of ["x", "a.", "/", "/a", "eyJ-", "a://", "?", "token=", ":1"]) {
    const start = performance.now();
    redact(part.repeat(4000 / part.length));
    assert.ok(performance.now() - start < 250, part);
  }
});

test("an account may send ten reports a minute", () => {
  const start = 1_000_000;
  for (let sent = 0; sent < 10; sent++) assert.equal(reportTooSoon("limited", start + sent), undefined);
  assert.equal(reportTooSoon("limited", start + 1000), 59);
  assert.equal(reportTooSoon("someone-else", start + 1000), undefined);
  assert.equal(reportTooSoon("limited", start + 60_000), undefined);
});
