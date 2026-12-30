import { isIP } from "node:net";

export const signInWindowMs = 15 * 60 * 1000;
/** Failed sign-ins from one address in the window. */
export const maxPerAddress = 10;
/** Failed sign-ins to one account from all addresses together: for guesses spread over many. */
export const maxPerAccount = 50;
/** What is kept at most, so that made-up names or addresses cannot fill the memory. */
const maxKeys = 10_000;

/** One IPv6 connection has a whole /64 of addresses to choose from, so that counts as one. */
export function addressKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head = "", tail] = address.split("%")[0]!.toLowerCase().split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const groups =
    tail === undefined ? start : [...start, ...Array<string>(Math.max(0, 8 - start.length - end.length)).fill("0"), ...end];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Attempts per key. An attempt counts from its start, so many at once cannot slip through. */
class Attempts {
  private readonly times = new Map<string, number[]>();
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  /** Counts an attempt, or returns how many seconds to wait. */
  start(key: string, now: number): number | undefined {
    const recent = (this.times.get(key) ?? []).filter((time) => time > now - signInWindowMs);
    if (recent.length >= this.max) return Math.max(1, Math.ceil((recent[0]! + signInWindowMs - now) / 1000));
    recent.push(now);
    // Set again, so the map stays in order of the last attempt and the oldest goes first.
    this.times.delete(key);
    this.times.set(key, recent);
    for (const [other, times] of this.times) {
      if (this.times.size <= maxKeys && times.at(-1)! > now - signInWindowMs) break;
      this.times.delete(other);
    }
    return undefined;
  }

  /** Takes back an attempt that turned out right. */
  forget(key: string, time: number): void {
    const times = this.times.get(key);
    const index = times?.indexOf(time) ?? -1;
    if (index < 0) return;
    times!.splice(index, 1);
    if (!times!.length) this.times.delete(key);
  }
}

export class SignInLimit {
  private readonly addresses = new Attempts(maxPerAddress);
  private readonly accounts = new Attempts(maxPerAccount);

  fromAddress(address: string, now = Date.now()) {
    return this.addresses.start(addressKey(address), now);
  }

  toAccount(account: string, now = Date.now()) {
    return this.accounts.start(account, now);
  }

  succeeded(address: string, account: string, time: number) {
    this.addresses.forget(addressKey(address), time);
    this.accounts.forget(account, time);
  }
}
