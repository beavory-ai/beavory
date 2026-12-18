import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KeywordToolSearch, type ToolSearchEntry } from "../src/search.js";

const search = new KeywordToolSearch();
const entry = (namespace: string, name: string, description = "", extra: Partial<ToolSearchEntry> = {}): ToolSearchEntry => ({
  path: `${namespace}.${name}`,
  namespace,
  name,
  description,
  inputJsonSchema: { type: "object" },
  ...extra
});
const paths = (query: string, entries: ToolSearchEntry[]) => search.search(query, entries).map((m) => m.path);

describe("KeywordToolSearch", () => {
  const github = [entry("github", "list_pull_requests"), entry("github", "get_issue"), entry("github", "create_issue")];

  it("splits camelCase, snake_case and dotted queries alike", () => {
    for (const query of ["listPullRequests", "list_pull_requests", "list.pull-requests"]) {
      expect(paths(query, github)[0]).toBe("github.list_pull_requests");
    }
  });

  it("stems plurals and gerunds", () => {
    expect(paths("issues", github)).toContain("github.get_issue");
    expect(paths("creating", github)).toContain("github.create_issue");
  });

  it("ranks rare terms above common ones", () => {
    const entries = [...Array.from({ length: 10 }, (_, i) => entry("shop", `list_item${i}`)), entry("shop", "list_invoices")];
    expect(paths("list invoices", entries)[0]).toBe("shop.list_invoices");
  });

  it("has no coverage filter", () => {
    expect(paths("send email", [entry("mail", "sendMessage", "Send a message")])).toEqual(["mail.sendMessage"]);
  });

  it("indexes parameter names", () => {
    const entries = [
      entry("billing", "pay", "", { inputJsonSchema: { type: "object", properties: { invoiceId: { type: "string" } } } }),
      entry("billing", "refund"),
      entry("billing", "cancel")
    ];
    expect(paths("by invoice id", entries)).toEqual(["billing.pay"]);
  });

  it("indexes output schema properties", () => {
    const entries = [
      entry("a", "one", "", { outputJsonSchema: { type: "object", properties: { invoiceTotal: { type: "number" } } } }),
      entry("a", "two")
    ];
    expect(paths("invoice total", entries)).toEqual(["a.one"]);
  });

  it("expands prefixes and single typos", () => {
    const entries = [entry("pw", "browser_navigate"), entry("pw", "browser_click")];
    expect(paths("navig", entries)).toEqual(["pw.browser_navigate"]);
    expect(paths("navigete", entries)).toEqual(["pw.browser_navigate"]);
    expect(paths("na", entries)).toEqual([]);
  });

  it("adds a bonus for an exact name", () => {
    const entries = [entry("pw", "browser_click_extra", "browser click browser click"), entry("pw", "browser_click")];
    expect(paths("browser click", entries)[0]).toBe("pw.browser_click");
  });

  it("returns nothing for empty queries and non-ASCII-only queries", () => {
    // Fragments of accented words ("t", "g") must not match fragments like "doesn't" or "e.g.".
    const entries = [entry("mail", "send_email", "Send an email. It doesn't attach files."), entry("cal", "list_events", "List events, e.g. today's")];
    expect(paths("", entries)).toEqual([]);
    expect(paths("   ", entries)).toEqual([]);
    expect(paths("đặt lịch", entries)).toEqual([]);
    expect(paths("gửi email", entries)).toEqual(paths("email", entries));
    expect(paths("email", entries)).toEqual(["mail.send_email"]);
  });

  it("builds the index once per entries array", () => {
    let reads = 0;
    const counted = { ...entry("a", "one"), get description() { reads++; return "one"; } } as ToolSearchEntry;
    const entries = [counted, entry("a", "two")];
    for (let i = 0; i < 100; i++) search.search("one", entries);
    expect(reads).toBe(1);
  });

  it("reaches recall@5 on the Playwright catalog", () => {
    const read = (file: string) => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"));
    const tools: ToolSearchEntry[] = read("playwright-catalog.json").tools;
    const queries: { q: string; expected: string[] }[] = read("playwright-queries.json").queries;
    expect(tools).toHaveLength(72);
    expect(queries).toHaveLength(45);
    const hits = queries.filter(({ q, expected }) => paths(q, tools).slice(0, 5).some((p) => expected.includes(p))).length;
    expect(hits).toBeGreaterThanOrEqual(39);
  });
});
