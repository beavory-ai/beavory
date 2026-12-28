import { expect, it } from "vitest";
import { domainList, domainRules } from "../src/options.js";

const DOMAIN_LABEL_MAX = "a".repeat(63);
// 254 characters: one more than a host name may have.
const TOO_LONG = [DOMAIN_LABEL_MAX, DOMAIN_LABEL_MAX, DOMAIN_LABEL_MAX, "a".repeat(62)].join(".");

function expectRejected(entries: readonly string[]) {
  for (const entry of entries) {
    let error: unknown;
    try {
      domainList(["example.com", entry], "allowedDomains");
    } catch (thrown) {
      error = thrown;
    }
    expect(error, JSON.stringify(entry)).toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("sandbox.allowedDomains[1]") });
    // The message names the entry by index and never repeats its value.
    expect((error as Error).message, JSON.stringify(entry)).not.toContain(JSON.stringify(entry));
  }
}

it("rejects allowed domains that are not host names", () => {
  expectRejected([
    "*.", "*", "exa mple.com", "-bad.com", "a..b", TOO_LONG,
    // URL parts the host parser would silently drop.
    "example.com/path", "example.com?q", "user@example.com", "example.com:80",
    // A wildcard over an IP address matches nothing a URL can name.
    "*.0.0.1", "*.1.2.3.4", "*.[::1]",
  ]);
});

it("rejects entries the URL parser would silently turn into another host", () => {
  expectRejected([
    // Percent-encoding is decoded; whitespace, control and format characters are dropped.
    "ex%61mple.com", "exa\tmple.com", "exa\nmple.com", " example.com", "example.com ", "exa\u00admple.com", "exa\u200bmple.com", "exa\u007fmple.com",
    // IPv4 shorthand is read as a dotted address.
    "0", "1.2.3", "127.1", "0x7f.0.0.1", "0x7f000001", "2130706433", "010.0.0.1", "1.2.3.04", "1.2.3.4.",
    // Width and compatibility mappings: fullwidth letters and digits, ideographic and fullwidth dots, a ligature.
    "\uff45xample.com", "\uff25xample.com", "example\u3002com", "example\uff0ecom", "\ufb01le.com", "\uff11.2.3.4", "*.\uff45xample.com",
    // An IPv6 address written with fullwidth colons.
    "[\uff1a\uff1a1]",
  ]);
});

it("keeps the accepted forms", () => {
  expect(domainList(["Bücher.de", "*.Bücher.de", "a_b.example.com", "::1", "[0:0::1]", "1.2.3.4", "0.0.0.0", "xn--bcher-kva.de"], "allowedDomains"))
    .toEqual(["xn--bcher-kva.de", "*.xn--bcher-kva.de", "a_b.example.com", "[::1]", "[::1]", "1.2.3.4", "0.0.0.0", "xn--bcher-kva.de"]);
  // Valid internationalised names keep a zero-width non-joiner (Persian) and ß.
  expect(domainList(["\u0645\u06cc\u200c\u0631\u0648.ir", "fa\u00df.de", "BÜCHER.de"], "allowedDomains"))
    .toEqual(["xn--wgb3bk04c632h.ir", "xn--fa-hia.de", "xn--bcher-kva.de"]);
  // A name written decomposed (u + combining diaeresis, as macOS often gives it) is the same host as its composed form.
  expect(domainList(["bu\u0308cher.de", "*.BU\u0308CHER.de"], "allowedDomains")).toEqual(["xn--bcher-kva.de", "*.xn--bcher-kva.de"]);
});

it("lowercases host names and keeps a leading *. wildcard", () => {
  expect(domainList(["*.Example.com", "api.test", "EXAMPLE.COM"], "allowedDomains")).toEqual(["*.example.com", "api.test", "example.com"]);
  expect(domainList(undefined, "allowedDomains")).toEqual([]);
});

it("takes * in allowedDomains only, and deniedDomains only beside allowedDomains", () => {
  expect(domainRules(["*", "Example.com"], ["*.Example.com", "::1"])).toEqual({ allowed: ["*", "example.com"], denied: ["*.example.com", "[::1]"] });
  expect(domainRules(undefined, undefined)).toEqual({ allowed: [], denied: [] });
  expect(domainRules([], ["example.com"])).toEqual({ allowed: [], denied: ["example.com"] });
  expect(() => domainRules(["*"], ["*"])).toThrow(expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringContaining("sandbox.deniedDomains[0]") }));
  expect(() => domainRules(undefined, ["example.com"])).toThrow(expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringContaining('allowedDomains: ["*"]') }));
});
