import { expect, it } from "vitest";
import { domainList } from "../src/options.js";

const DOMAIN_LABEL_MAX = "a".repeat(63);
// 254 characters: one more than a host name may have.
const TOO_LONG = [DOMAIN_LABEL_MAX, DOMAIN_LABEL_MAX, DOMAIN_LABEL_MAX, "a".repeat(62)].join(".");

it("rejects allowed domains that are not host names", () => {
  for (const domain of ["*.", "*", "exa mple.com", "-bad.com", "a..b", TOO_LONG])
    expect(() => domainList([domain], "allowedDomains")).toThrow(expect.objectContaining({
      code: "InvalidConfiguration",
      message: expect.stringContaining("sandbox.allowedDomains"),
    }));
});

it("lowercases host names and keeps a leading *. wildcard", () => {
  expect(domainList(["*.Example.com", "api.test"], "allowedDomains")).toEqual(["*.example.com", "api.test"]);
  expect(domainList(undefined, "allowedDomains")).toEqual([]);
});
