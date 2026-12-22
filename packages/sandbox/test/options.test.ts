import { expect, it } from "vitest";
import { domainList } from "../src/options.js";

const DOMAIN_LABEL_MAX = "a".repeat(63);
// 254 characters: one more than a host name may have.
const TOO_LONG = [DOMAIN_LABEL_MAX, DOMAIN_LABEL_MAX, DOMAIN_LABEL_MAX, "a".repeat(62)].join(".");

it("rejects allowed domains that are not host names", () => {
  const invalid = [
    "*.", "*", "exa mple.com", "-bad.com", "a..b", TOO_LONG,
    // URL parts the host parser would silently drop.
    "example.com/path", "example.com?q", "user@example.com", "example.com:80",
    // A wildcard over an IP address matches nothing a URL can name.
    "*.0.0.1", "*.1.2.3.4", "*.[::1]",
  ];
  for (const domain of invalid)
    expect(() => domainList([domain], "allowedDomains")).toThrow(expect.objectContaining({
      code: "InvalidConfiguration",
      message: expect.stringContaining(`sandbox.allowedDomains entry ${JSON.stringify(domain)}`),
    }));
});

it("normalises entries the way the proxy sees a request's host", () => {
  expect(domainList(["0x7f.0.0.1", "1.2.3", "Bücher.de", "*.Bücher.de", "a_b.example.com", "::1", "[0:0::1]", "1.2.3.4"], "allowedDomains"))
    .toEqual(["127.0.0.1", "1.2.0.3", "xn--bcher-kva.de", "*.xn--bcher-kva.de", "a_b.example.com", "[::1]", "[::1]", "1.2.3.4"]);
});

it("lowercases host names and keeps a leading *. wildcard", () => {
  expect(domainList(["*.Example.com", "api.test"], "allowedDomains")).toEqual(["*.example.com", "api.test"]);
  expect(domainList(undefined, "allowedDomains")).toEqual([]);
});
