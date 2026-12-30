import test from "node:test";
import assert from "node:assert/strict";
import { addressKey, maxPerAccount, maxPerAddress, SignInLimit, signInWindowMs } from "../../src/auth/signInLimit.ts";

test("an address is refused after too many failed sign-ins, until the window has passed", () => {
  const limit = new SignInLimit();
  for (let i = 0; i < maxPerAddress; i++) assert.equal(limit.fromAddress("203.0.113.1", 1000), undefined);
  assert.equal(limit.fromAddress("203.0.113.1", 1000), signInWindowMs / 1000);
  assert.equal(limit.fromAddress("203.0.113.2", 1000), undefined);
  assert.equal(limit.fromAddress("203.0.113.1", 1000 + signInWindowMs), undefined);
});

test("an account is refused after too many failed sign-ins from everywhere", () => {
  const limit = new SignInLimit();
  for (let i = 0; i < maxPerAccount; i++) assert.equal(limit.toAccount("anna", 1000), undefined);
  assert.ok(limit.toAccount("anna", 1000));
  assert.equal(limit.toAccount("ben", 1000), undefined);
});

test("a sign-in that succeeds does not count, and leaves the failed ones", () => {
  const limit = new SignInLimit();
  for (let i = 0; i < maxPerAddress - 1; i++) limit.fromAddress("203.0.113.1", 1000);
  for (let i = 0; i < 20; i++) {
    assert.equal(limit.fromAddress("203.0.113.1", 2000 + i), undefined);
    limit.succeeded("203.0.113.1", "anna", 2000 + i);
  }
  assert.equal(limit.fromAddress("203.0.113.1", 3000), undefined);
  assert.ok(limit.fromAddress("203.0.113.1", 3000));
});

test("the addresses of one IPv6 network count as one", () => {
  assert.equal(addressKey("2001:db8:0:1::5"), addressKey("2001:0db8:0:1:aaaa:bbbb:cccc:dddd"));
  assert.notEqual(addressKey("2001:db8:0:1::5"), addressKey("2001:db8:0:2::5"));
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey("203.0.113.1"), "203.0.113.1");
});
