import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "libsql";
import { chromium, type Browser, type Page } from "playwright-core";
import { z } from "zod";
import { Agent, Controller, createTool, MemoryStorage, tool, type PluginContext } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { defineScorer, Evals } from "@beavory/evals";
import { defineNodeInterruption, END, Graph, last } from "@beavory/graph";
import { OpenAIChat } from "@beavory/openai";
import { Beavory } from "@beavory/server";

const SERVER = resolve("tests/fixtures/apps/server/dist/main.js"), CLI = resolve("packages/cli/dist/bin.js");
const START_TIMEOUT_MS = 15_000, TEST_TIMEOUT_MS = 60_000;
/** A crashed server holds its run for up to 30 seconds. */
const LEASE_TIMEOUT_MS = 45_000;
const PHONE = { width: 375, height: 740 }, DESKTOP = { width: 1440, height: 900 };
/** How often the node of a long run runs. */
const LOOPS = 8;

/** A busy machine can take long to start Chrome the first time, which must not count for the first test. */
const FIRST_CHROME_TIMEOUT_MS = 180_000;
beforeAll(async () => { await (await chromium.launch({ channel: "chrome" }).catch(() => undefined))?.close(); }, FIRST_CHROME_TIMEOUT_MS);

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); }, START_TIMEOUT_MS);

/** Resolves with the first address the process prints. */
function start(entry: string, args: readonly string[], env: Record<string, string> = {}): Promise<{ url: string; child: ChildProcess }> {
  const child = spawn(process.execPath, [entry, ...args], { env: { ...process.env, ...env } });
  cleanup.push(() => stop(child));
  return new Promise((done, fail) => {
    let output = "";
    const read = (data: Buffer) => { output += data; const url = /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0]; if (url) done({ url, child }); };
    child.stdout.on("data", read);
    child.stderr.on("data", data => { output += data; });
    child.once("exit", () => fail(new Error("Stopped early: " + output)));
    setTimeout(() => fail(new Error("Did not start: " + output)), START_TIMEOUT_MS).unref();
  });
}
/** Ends it at once, as a crash does. */
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(done => child.once("exit", done));
  child.kill("SIGKILL");
  await exited;
}
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "beavory-playground-"));
  cleanup.push(() => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return path;
}
/** The playground of `target` in Chrome, at one agent or the list of them, with every error its console shows. */
async function openPage(target: string, viewport = DESKTOP, agent = "/assistant"): Promise<{ page: Page; errors: string[] } | undefined> {
  let browser: Browser;
  try { browser = await chromium.launch({ channel: "chrome" }); }
  catch (error) { if (process.env.CI) throw error; return undefined; }
  cleanup.push(() => browser.close());
  // The next free port, which the command prints.
  const { url } = await start(CLI, ["dev", "--url", target, "--port", "0"], { BROWSER: "none" });
  const page = await browser.newPage({ viewport }), errors: string[] = [];
  // Chrome reports by itself that a server without evals answers 404.
  page.on("console", message => { if (message.type() === "error" && !message.location().url.endsWith("/evals/scorers")) errors.push(message.text()); });
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(START_TIMEOUT_MS);
  await page.goto(new URL("/agents" + agent, url).href);
  return { page, errors };
}
const composer = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.keyboard.press("Enter");
}

test("approve after the server crashed and restarted, without reloading: the tool runs once", async context => {
  const folder = await directory(), effect = join(folder, "effect");
  const env = { BEAVORY_FIXTURE_DB: join(folder, "db"), BEAVORY_FIXTURE_EFFECT: effect, BEAVORY_FIXTURE_SUSPEND: "tool" };
  const server = await start(SERVER, [], env);
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await send(page, "Do the work");
  await page.getByRole("button", { name: "Approve" }).waitFor();
  expect(existsSync(effect)).toBe(false);
  await stop(server.child);
  await page.getByText(`No Beavory server at ${server.url}`).waitFor();
  // The browser itself reports each request that met the stopped server.
  expect(errors.filter(error => !error.startsWith("Failed to load resource"))).toEqual([]);
  await start(SERVER, [], { ...env, BEAVORY_FIXTURE_RESUMED: "1", BEAVORY_FIXTURE_PORT: new URL(server.url).port });
  await page.getByText("Trying again").waitFor({ state: "hidden" });
  errors.length = 0;
  // The lost server may have died with the chat in its hands, which the page says until that ends.
  const holdUntil = (time: number) => {
    const database = new Database(join(folder, "db"));
    database.prepare("UPDATE leases SET owner_token = 'lost', expires_at = ?").run(time);
    database.close();
  };
  holdUntil(Date.now() + TEST_TIMEOUT_MS);
  await page.getByRole("button", { name: "Approve" }).click();
  await page.getByText("Look again in a moment").waitFor();
  holdUntil(0);
  errors.length = 0;
  await page.getByRole("button", { name: "Approve" }).click();
  await page.getByText("server fixture answer").waitFor();
  expect(await readFile(effect, "utf8")).toBe("effect\n");
  await page.reload();
  await page.getByText("server fixture answer").waitFor();
  // The work is one closed line above the answer; what the user wrote is on the right.
  const answer = page.getByRole("region", { name: "Agent", exact: true }), work = answer.getByRole("button", { name: /^work/ });
  expect(await work.count()).toBe(0);
  await answer.getByRole("button", { name: "Used 1 tool" }).click();
  await work.click();
  await answer.getByText("Input", { exact: true }).waitFor();
  const chat = (await page.getByRole("region", { name: "User", exact: true }).boundingBox())!, bubble = (await page.getByRole("region", { name: "User", exact: true }).getByText("Do the work").boundingBox())!;
  expect(bubble.x).toBeGreaterThan(chat.x + chat.width / 2);
  // Running it again leaves this chat as it is.
  const first = page.url();
  await answer.getByRole("button", { name: "Run again" }).click();
  await expect.poll(() => page.url()).not.toBe(first);
  await page.getByRole("region", { name: "User", exact: true }).getByText("Do the work").waitFor();
  await page.getByRole("button", { name: "Approve" }).or(answer).first().waitFor();
  // A chat of the list is renamed and forked: the copy opens beside the chat it came from.
  await page.goto(first);
  const list = page.getByRole("navigation", { name: "Chats" }).getByRole("listitem"), current = list.filter({ has: page.locator("[aria-current=page]") });
  await expect.poll(() => list.count()).toBe(2);
  await current.getByRole("button", { name: /^Options for/ }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Chat name" }).fill("The first");
  await page.keyboard.press("Enter");
  // The rename made it the last active one; it is still the oldest.
  await expect.poll(() => list.first().innerText()).toBe("The first");
  await page.getByRole("button", { name: "Order of the chats: Last active" }).click();
  await page.getByRole("menuitemradio", { name: "Date created" }).click();
  await expect.poll(() => list.last().innerText()).toBe("The first");
  // A pinned chat stays on top, also after a reload.
  await current.getByRole("button", { name: /^Options for/ }).click();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect.poll(() => list.first().innerText()).toBe("The first");
  await page.reload();
  await expect.poll(() => list.first().innerText()).toBe("The first");
  await list.first().getByRole("img", { name: "Pinned" }).waitFor();
  // The name above the chat has the same menu.
  const head = page.getByRole("button", { name: "Options for this chat" });
  await head.click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect.poll(() => page.getByRole("img", { name: "Pinned" }).count()).toBe(0);
  await head.click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Chat name" }).fill("Still the first");
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Still the first" }).waitFor();
  await list.getByText("Still the first").waitFor();
  await current.getByRole("button", { name: /^Options for/ }).click();
  await page.getByRole("menuitem", { name: "Fork" }).click();
  await expect.poll(() => page.url()).not.toBe(first);
  await answer.getByText("server fixture answer").waitFor();
  await expect.poll(() => list.count()).toBe(3);
  expect(await list.getByRole("img", { name: "Running" }).count()).toBe(0);
  await page.getByRole("button", { name: "Current chats" }).click();
  await expect.poll(() => list.count()).toBe(0);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("never loads a remote image or runs HTML from the model", async context => {
  const requested: string[] = [];
  const pixels = createServer((request, response) => { requested.push(request.url!); response.end(); });
  await new Promise<void>(done => pixels.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise(done => { pixels.close(done); pixels.closeAllConnections(); }));
  const pixel = `http://127.0.0.1:${(pixels.address() as AddressInfo).port}/pixel.png`;
  const answer = `![a chart](${pixel})\n\n<img src=x onerror="document.title='changed'">\n\n<script>document.title='changed'</script>\n\nthe end`;
  const server = await start(SERVER, [], { BEAVORY_FIXTURE_ANSWER: answer });
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await send(page, "Show a chart");
  await page.getByText("the end").waitFor();
  expect(await page.getByRole("link", { name: "a chart", exact: true }).getAttribute("href")).toBe(pixel);
  expect(await page.title()).toBe("Beavory Playground");
  expect(requested).toEqual([]);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("works on a phone's width and by keyboard", async context => {
  const folder = await directory();
  const server = await start(SERVER, [], { BEAVORY_FIXTURE_DB: join(folder, "db"), BEAVORY_FIXTURE_EFFECT: join(folder, "effect"), BEAVORY_FIXTURE_SUSPEND: "tool" });
  const opened = await openPage(server.url, PHONE);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await send(page, "Do the work with a_name_that_is_far_too_long_to_fit_in_one_line_of_a_small_phone_screen_and_has_no_spaces");
  await page.getByRole("button", { name: "Approve" }).waitFor();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);
  await page.getByRole("button", { name: "Toggle Sidebar" }).first().focus();
  const reached: string[] = [];
  for (let step = 0; step < 20; step++) {
    reached.push(await page.evaluate(() => document.activeElement!.getAttribute("aria-label") ?? document.activeElement!.textContent!));
    await page.keyboard.press("Tab");
  }
  expect(reached).toEqual(expect.arrayContaining(["Chats", "Configuration", "Approve", "Reject", "Message"]));
  await page.getByRole("button", { name: "Configuration", exact: true }).press("Enter");
  await page.getByRole("dialog", { name: "Configuration" }).getByRole("tab", { name: "Trace" }).click();
  await page.getByRole("dialog", { name: "Configuration" }).getByRole("navigation", { name: "Steps" }).getByRole("button", { name: /^Do the work/ }).first().waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Configuration" }).waitFor({ state: "hidden" });
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("another page of the menu keeps the draft", async context => {
  const server = await start(SERVER, []);
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await composer(page).fill("half a message");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByText("This agent has no tools.").first().waitFor();
  expect(new URL(page.url()).pathname).toBe("/tools");
  expect(await composer(page).isVisible()).toBe(false);
  await page.goBack();
  expect(await composer(page).inputValue()).toBe("half a message");
  expect(new URL(page.url()).pathname).toBe("/agents/assistant");
  // The menu opens the list of agents, and the way back to one keeps its draft too.
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("row", { name: "assistant" }).click();
  expect(await composer(page).inputValue()).toBe("half a message");
  await page.getByRole("button", { name: "All agents" }).click();
  await page.getByRole("columnheader", { name: "Last run" }).waitFor();
  expect(new URL(page.url()).pathname).toBe("/agents");
  await page.goto(new URL("/tools", page.url()).href);
  await page.getByRole("heading", { name: "assistant" }).waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("the columns are as wide as they are dragged, also after a reload and with the keyboard", async context => {
  const server = await start(SERVER, []);
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  const configuration = page.getByRole("region", { name: "Configuration" }), line = page.getByRole("separator", { name: "Width of the configuration" });
  const width = async () => (await configuration.boundingBox())!.width;
  await page.getByRole("heading", { name: "What should assistant do?" }).waitFor();
  await page.getByRole("region", { name: "Chat", exact: true }).getByText("No chats yet.").waitFor();
  await page.getByRole("button", { name: "Agent: assistant" }).waitFor();
  await composer(page).fill("half a message");
  const before = await width(), place = (await line.boundingBox())!;
  await page.mouse.move(place.x, place.y + 200);
  await page.mouse.down();
  await page.mouse.move(place.x + 150, place.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.round(before - await width())).toBeGreaterThan(120);
  expect(await composer(page).inputValue()).toBe("half a message");
  const dragged = await width();
  await page.reload();
  await page.getByRole("button", { name: "Agent: assistant" }).waitFor();
  await expect.poll(async () => Math.abs(await width() - dragged)).toBeLessThan(3);
  await line.press("ArrowLeft");
  await expect.poll(width).toBeGreaterThan(dragged + 5);
  await page.getByRole("tab", { name: "Trace" }).click();
  await page.getByText("No runs yet").or(page.getByText("Runs of this agent are not stored")).waitFor();
  // All of them still have their room in the narrowest window that shows them beside each other.
  await page.setViewportSize({ width: 1024, height: 800 });
  await expect.poll(async () => { const box = (await configuration.boundingBox())!; return Math.round(box.x + box.width); }).toBeLessThanOrEqual(1024);
  expect(await width()).toBeGreaterThanOrEqual(319);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("chooses the model and one of its efforts in the message box, from the catalog of the provider", async context => {
  const asked: unknown[] = [];
  const provider = async (_url: unknown, init?: RequestInit) => { asked.push(JSON.parse(String(init!.body))); return Response.json({ error: { message: "No credit" } }, { status: 402 }); };
  const model = new OpenAIChat({ model: "gpt-5.4", apiKey: "test", fetch: provider });
  const controllers = [new Controller({ id: "support", agent: new Agent({ id: "support", model }) }), new Controller({ id: "alone", agent: new Agent({ id: "alone", model: new MockModel([]) }) })];
  const host = await new Beavory({ controllers }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/support");
  if (!opened) return context.skip("Chrome is not installed");
  const { page } = opened;
  const box = page.locator("form").filter({ has: composer(page) }), models = page.getByRole("dialog", { name: "Choose a model" });
  const levels = async () => { await models.getByRole("button", { name: /^Effort: / }).hover(); await page.getByRole("menuitemradio").first().waitFor(); return page.getByRole("menuitemradio").allTextContents(); };
  const effortsOf = (id: string) => ["default", ...model.models().find(({ modelId }) => modelId === id)!.efforts!];
  await box.getByRole("button", { name: "Model: GPT-5.4, effort: default" }).click();
  await models.getByRole("group", { name: "OpenAI", exact: true }).getByRole("option", { name: /^GPT-5\.4 ?gpt-5\.4 Selected$/ }).getByRole("img", { name: "Selected" }).waitFor();
  expect(await levels()).toEqual(effortsOf("gpt-5.4"));
  await page.keyboard.press("Escape");
  await page.getByPlaceholder("Search models").fill("nothing like it");
  await models.getByText("No models found").waitFor();
  // Without closing the menu: another model, then one of its own efforts.
  await page.getByPlaceholder("Search models").fill("gpt-6-astra");
  await models.getByRole("option", { name: /^GPT-6 Astra ?gpt-6-astra$/ }).click();
  expect(await levels()).toEqual(effortsOf("gpt-6-astra"));
  expect(effortsOf("gpt-6-astra")).not.toEqual(effortsOf("gpt-5.4"));
  await page.getByRole("menuitemradio", { name: "high", exact: true }).click();
  await models.waitFor({ state: "hidden" });
  await box.getByRole("button", { name: "Model: GPT-6 Astra, effort: high" }).waitFor();
  await send(page, "Hi");
  await vi.waitFor(() => expect(asked[0]).toMatchObject({ model: "gpt-6-astra", reasoning: { effort: "high" } }));
  // Nothing is known of this one, so nothing is offered.
  await page.getByRole("button", { name: "All agents" }).click();
  await page.getByRole("row", { name: "alone" }).click();
  await box.getByRole("button", { name: "Model: mock-model", exact: true }).click();
  await models.getByRole("option", { name: "mock-model" }).waitFor();
  expect(await models.getByRole("button", { name: /^Effort/ }).count()).toBe(0);
}, TEST_TIMEOUT_MS);

test("an approval in Alerts runs the tool once and tells a second person that it is answered", async context => {
  const folder = await directory(), effect = join(folder, "effect");
  const server = await start(SERVER, [], { BEAVORY_FIXTURE_DB: join(folder, "db"), BEAVORY_FIXTURE_EFFECT: effect, BEAVORY_FIXTURE_SUSPEND: "tool" });
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await send(page, "Do the work");
  await page.getByRole("button", { name: "Approve" }).waitFor();
  const other = await page.context().browser()!.newPage({ viewport: DESKTOP });
  // The chat asks in its place too.
  await other.goto(new URL("/tools", page.url()).href);
  await other.getByRole("button", { name: "Alerts, 1 to look at" }).click();
  const approval = other.getByRole("main"), row = { name: "Approval", exact: true };
  await approval.getByRole("button", row).click();
  await approval.getByRole("button", { name: "Approve" }).waitFor();
  expect(existsSync(effect)).toBe(false);
  // This second person does not learn by itself that the run went on.
  await other.route(/status=suspended/, route => route.abort());
  // The first one that fails tells that no earlier question is still on its way.
  await other.waitForEvent("requestfailed");
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await page.getByRole("button", { name: "Alerts, 1 to look at" }).click();
  await page.getByRole("main").getByRole("button", row).click();
  await page.getByRole("main").getByRole("button", { name: "Approve" }).click();
  await page.getByText("Nothing waits for you.").waitFor();
  await page.getByRole("button", { name: "Alerts", exact: true, includeHidden: true }).waitFor({ state: "attached" });
  await approval.getByRole("button", { name: "Approve" }).click();
  await approval.getByText("Someone already answered this.").waitFor();
  // The reason stays when the list learns it too.
  await other.unroute(/status=suspended/);
  await other.getByRole("button", { name: "Alerts", exact: true }).waitFor();
  await approval.getByText("Someone already answered this.").waitFor();
  expect(await readFile(effect, "utf8")).toBe("effect\n");
  // The chat it came from goes on by itself.
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.getByRole("row", { name: "assistant" }).click();
  await page.getByRole("button", { name: "Approve" }).waitFor({ state: "hidden" });
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("Alerts keeps a half-written answer, and closes the column after an answer, so that no other approval takes its place", async context => {
  const legal = defineNodeInterruption({ id: "legal", version: 1, responseSchema: z.object({ reason: z.string() }), resolve: () => ({}) }), brand = defineNodeInterruption({ id: "brand", version: 1, responseSchema: z.boolean(), resolve: () => ({}) });
  const graph = new Graph({ id: "article", state: { title: last(z.string()) } })
    .node("ask legal", (_state, node) => node.suspend(legal)).node("ask brand", (_state, node) => node.suspend(brand))
    .interruption(legal).interruption(brand).start(["ask legal", "ask brand"]).edge("ask legal", END).edge("ask brand", END);
  const host = await new Beavory({ graphs: [graph] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await page.getByRole("button", { name: "Graphs", exact: true }).click();
  await page.getByRole("textbox", { name: "title" }).fill("Mice");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page.getByRole("region", { name: "Approval" }).nth(1).waitFor();
  await page.getByRole("button", { name: "Alerts, 2 to look at" }).click();
  const main = page.getByRole("main"), column = main.getByRole("complementary"), row = (name: string) => main.getByRole("button", { name, exact: true }), reason = column.getByRole("textbox", { name: "reason" });
  await row("Approval").waitFor();
  expect(await column.count()).toBe(0);
  await row("Question").click();
  await reason.fill("It is fine");
  await row("Approval").click();
  await column.getByRole("button", { name: "Approve" }).waitFor();
  await row("Question").click();
  expect(await reason.inputValue()).toBe("It is fine");
  // Back from a look at the run, the same one is open.
  await column.getByRole("button", { name: "Open the run" }).click();
  await page.waitForURL(/graphs/);
  await page.goBack();
  expect(await reason.inputValue()).toBe("It is fine");
  await page.setViewportSize(PHONE);
  expect(await page.getByRole("dialog", { name: "Question: article, ask legal" }).getByRole("textbox", { name: "reason" }).inputValue()).toBe("It is fine");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(PHONE.width);
  await page.setViewportSize(DESKTOP);
  await row("Approval").click();
  await column.getByRole("button", { name: "Approve" }).click();
  await page.getByRole("button", { name: "Alerts, 1 to look at" }).waitFor();
  expect(await column.count()).toBe(0);
  await row("Question").click();
  await column.getByRole("button", { name: "Send answer" }).click();
  await page.getByText("Nothing waits for you.").waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("the traces page continues a run whose server was killed inside a tool, which does not run again", async context => {
  const folder = await directory(), effect = join(folder, "effect");
  const env = { BEAVORY_FIXTURE_DB: join(folder, "db"), BEAVORY_FIXTURE_EFFECT: effect, BEAVORY_FIXTURE_SUSPEND: "tool" };
  const server = await start(SERVER, [], { ...env, BEAVORY_FIXTURE_HANG: "1" });
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page } = opened;
  await send(page, "Do the work");
  await page.getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => existsSync(effect), { timeout: START_TIMEOUT_MS }).toBe(true);
  // The dot of a chat is green while it runs, also when another one is open.
  const running = page.getByRole("navigation", { name: "Chats" }).getByRole("img", { name: "Running" });
  await running.waitFor();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("heading", { name: "What should assistant do?" }).waitFor();
  await running.waitFor();
  await page.getByRole("button", { name: "Traces", exact: true }).click();
  // Its server is alive, so there is nothing to continue.
  await page.getByRole("cell", { name: "running" }).click();
  const trace = page.getByRole("complementary", { name: "Trace" });
  await trace.getByRole("navigation", { name: "Steps" }).getByRole("button", { name: /^Do the work/ }).first().waitFor();
  expect(await trace.getByRole("button", { name: "Continue" }).count()).toBe(0);
  await stop(server.child);
  await start(SERVER, [], { ...env, BEAVORY_FIXTURE_RESUMED: "1", BEAVORY_FIXTURE_PORT: new URL(server.url).port });
  await page.getByRole("cell", { name: "cut off" }).waitFor({ timeout: LEASE_TIMEOUT_MS });
  await page.getByRole("button", { name: /^Alerts/ }).click();
  const alerts = page.getByRole("main");
  await alerts.getByRole("button", { name: "Run cut off" }).click();
  await alerts.getByRole("complementary", { name: "Run cut off" }).getByRole("button", { name: "Continue" }).click();
  await alerts.getByText("Nothing waits for you.").waitFor();
  await page.goBack();
  await page.getByRole("cell", { name: "cancelled" }).click();
  await trace.getByText("may or may not have done its work").waitFor();
  expect(await readFile(effect, "utf8")).toBe("effect\n");
}, TEST_TIMEOUT_MS + LEASE_TIMEOUT_MS);

test("the dashboard leads to a graph, which is run, answered node by node and opened again on its drawing", async context => {
  const legal = defineNodeInterruption({ id: "legal", version: 1, responseSchema: z.boolean(), resolve: ok => ({ legal: ok }) });
  const brand = defineNodeInterruption({ id: "brand", version: 1, responseSchema: z.boolean(), resolve: ok => ({ brand: ok }) });
  const writer = new Agent({ id: "writer", instructions: "Be exact.", model: new MockModel([{ text: "Yes" }]) });
  const graph = new Graph({ id: "article", state: { title: last(z.string()), legal: last(z.boolean().optional()), brand: last(z.boolean().optional()) } })
    .node("ask legal", async (_state, node) => { await writer.generate("Is it legal?", { signal: node.signal }); return node.suspend(legal); }).node("ask brand", (_state, node) => node.suspend(brand))
    .node("publish", ({ brand }) => { if (!brand) throw new Error("not allowed"); return {}; })
    .interruption(legal).interruption(brand).start(["ask legal", "ask brand"]).edge(["ask legal", "ask brand"], "publish").edge("publish", END);
  const host = await new Beavory({ graphs: [graph] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await page.getByText("This server has no agents").waitFor();
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await page.getByRole("row", { name: "article Graph 0 0" }).click();
  await page.getByRole("textbox", { name: "title" }).fill("Mice");
  // A node can be dragged alone, and the background with all of them.
  const publish = page.getByRole("button", { name: "publish", exact: true }), legalNode = page.getByRole("button", { name: "ask legal", exact: true });
  const drag = async (x: number, y: number) => { await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 40, y + 60, { steps: 5 }); await page.mouse.up(); };
  const [before, still] = [(await publish.boundingBox())!, (await legalNode.boundingBox())!];
  await drag(before.x + 20, before.y + 10);
  await expect.poll(async () => Math.round((await publish.boundingBox())!.y - before.y)).toBeGreaterThan(40);
  expect((await legalNode.boundingBox())!.y).toBeCloseTo(still.y, 0);
  expect(await publish.getAttribute("aria-pressed")).toBe("false");
  const corner = (await page.getByRole("region", { name: "Drawing" }).boundingBox())!;
  await drag(corner.x + 20, corner.y + 20);
  await expect.poll(async () => Math.round((await legalNode.boundingBox())!.y - still.y)).toBeGreaterThan(40);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  // Each node asks its own question, in the drawing.
  await page.getByRole("region", { name: "Approval" }).nth(1).waitFor();
  await page.getByRole("button", { name: "Approve" }).first().click();
  await page.getByText("The graph goes on when its other questions are answered too.").waitFor();
  await page.getByRole("button", { name: "Reject" }).click();
  await page.getByRole("button", { name: "publish, failed" }).waitFor();
  await page.getByRole("button", { name: "ask brand, done" }).waitFor();
  expect(new URL(page.url()).pathname).toMatch(/^\/graphs\/article\/runs\/./);
  // The input stays on the left for the next run, and on the right the run is there to read, without a click.
  const details = page.getByRole("region", { name: "Run details" }), step = (name: string) => details.getByRole("listitem", { name }), title = page.getByRole("form", { name: "Input" }).getByRole("textbox", { name: "title" });
  expect(await title.inputValue()).toBe("Mice");
  await step("ask legal").getByText("Update").waitFor();
  await step("publish").getByText("GraphNodeFailed").waitFor();
  // The agent works inside its node.
  await page.getByRole("button", { name: "mock-model, succeeded" }).click();
  await page.getByRole("group", { name: "Prompt" }).getByText("Be exact.").waitFor();
  await details.getByRole("tab", { name: "Trace" }).click();
  expect(await details.getByRole("navigation", { name: "Steps" }).locator("[aria-current]").textContent()).toContain("mock-model");
  await page.reload();
  await page.getByText("The server does not say which node failed.").waitFor();
  await page.getByRole("button", { name: "ask legal, done" }).click();
  await step("ask legal").getByText("Update").waitFor();
  await page.setViewportSize(PHONE);
  await page.getByRole("button", { name: "Input", exact: true }).click();
  await page.getByRole("dialog", { name: "Input" }).getByRole("textbox", { name: "title" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Run details" }).click();
  await page.getByRole("dialog", { name: "Run details" }).getByRole("listitem", { name: "ask legal" }).waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize(DESKTOP);
  await page.getByRole("button", { name: "Dashboard", exact: true }).click();
  await page.getByRole("figure", { name: "Runs over time" }).waitFor();
  await page.getByRole("region", { name: "Latest failures" }).getByRole("row", { name: "failed article" }).click();
  await page.getByRole("button", { name: "ask legal, done" }).waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a click in the drawing goes to that step of a long run, as often as it is made", async context => {
  const checker = new Agent({ id: "checker", instructions: "Check.", model: new MockModel(Array.from({ length: LOOPS }, () => ({ text: "Checked" }))) });
  const graph = new Graph({ id: "loop", state: { n: last(z.number()) } })
    .node("count", async ({ n }, node) => { await checker.generate("Go on?", { signal: node.signal }); return { n: n + 1 }; }).node("report", () => ({}))
    .start("count").edge("count", ({ n }) => n < LOOPS ? "count" : "report", ["count", "report"]).edge("report", END);
  const host = await new Beavory({ graphs: [graph] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, details = page.getByRole("region", { name: "Run details" }), steps = details.getByRole("list", { name: "Steps" });
  await page.goto(new URL("/graphs/loop", page.url()).href);
  await page.getByRole("textbox", { name: "n", exact: true }).or(page.getByRole("spinbutton", { name: "n", exact: true })).fill("0");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const count = page.getByRole("button", { name: `count, ran ${LOOPS} times, done` }), call = page.getByRole("group", { name: "Agent checker" }).getByRole("button", { name: "mock-model, succeeded" });
  await count.waitFor();
  const lastTime = steps.getByRole("listitem", { name: `count, time ${LOOPS} of ${LOOPS}` });
  /** How far below the top of the list something is. */
  const below = async (place: typeof lastTime) => (await place.boundingBox())!.y - (await steps.boundingBox())!.y;
  const seen = async (place: typeof lastTime) => { const at = await below(place); return at >= -1 && at < (await steps.boundingBox())!.height; }, toTop = () => steps.evaluate(list => list.scrollTo(0, 0));
  expect(await seen(lastTime)).toBe(false);
  for (let click = 0; click < 2; click++) {
    await toTop();
    await count.click();
    await expect.poll(() => seen(lastTime)).toBe(true);
  }
  expect(await lastTime.getAttribute("aria-current")).toBe("true");
  // A call opens with what it was given in view, again after a person closed it.
  const work = lastTime.getByRole("button", { name: /^mock-model/ }), given = lastTime.getByRole("group", { name: "Prompt" });
  await call.click();
  await given.waitFor();
  await expect.poll(() => seen(given)).toBe(true);
  await work.click();
  await toTop();
  await call.click();
  await expect.poll(() => seen(given)).toBe(true);
  // The place stays while the trace is looked at.
  await details.getByRole("tab", { name: "Trace" }).click();
  await details.getByRole("tabpanel", { name: "Trace" }).waitFor();
  // The steps and one of them share the column as the reader likes.
  const tree = details.getByRole("navigation", { name: "Steps" }), wide = (await tree.boundingBox())!.width;
  await details.getByRole("separator", { name: "Size of the steps" }).press("ArrowRight");
  await expect.poll(async () => (await tree.boundingBox())!.width).toBeGreaterThan(wide + 5);
  await details.getByRole("tab", { name: "Steps" }).click();
  expect(await seen(given)).toBe(true);
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.getByRole("button", { name: "report, done" }).click();
  await expect.poll(() => seen(steps.getByRole("listitem", { name: "report" }))).toBe(true);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a model call in the trace opens what the model was given", async context => {
  const folder = await directory();
  const server = await start(SERVER, [], { BEAVORY_FIXTURE_DB: join(folder, "db"), BEAVORY_FIXTURE_EFFECT: join(folder, "effect"), BEAVORY_FIXTURE_SUSPEND: "tool" });
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await send(page, "Do the work");
  await page.getByRole("button", { name: "Approve" }).waitFor();
  await page.getByRole("button", { name: "Traces", exact: true }).click();
  await page.getByRole("row").nth(1).getByRole("button").first().click();
  const trace = page.getByRole("complementary", { name: "Trace" });
  await page.getByRole("cell", { name: "Do the work" }).waitFor();
  // The agent, then its model call.
  await trace.getByRole("navigation", { name: "Steps" }).getByRole("button", { name: /succeeded$/ }).first().click();
  const prompt = trace.getByRole("group", { name: "Prompt" });
  await prompt.getByRole("button", { name: /^Tools.*work/ }).waitFor();
  await prompt.getByRole("button", { name: /^User.*Do the work/ }).click();
  await prompt.getByRole("group", { name: "User" }).getByText("Do the work").waitFor();
  // One switch for the step: all that is stored.
  await trace.getByRole("group", { name: "View of the step" }).getByRole("button", { name: "JSON" }).click();
  await trace.getByText('"registry').or(trace.getByText('"schemaVersion"')).first().waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("the plugins page tells what a plugin adds before the agent ran, and a chosen theme stays", async context => {
  const folder = await directory();
  const server = await start(SERVER, [], { BEAVORY_FIXTURE_DB: join(folder, "db"), BEAVORY_FIXTURE_EFFECT: join(folder, "effect"), BEAVORY_FIXTURE_SUSPEND: "tool" });
  const opened = await openPage(server.url);
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await page.getByRole("button", { name: "approval", exact: true }).click();
  await page.getByRole("dialog", { name: "approval" }).getByText("tool.before").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("row", { name: "work Persist one effect Added by the plugin approval" }).waitFor();
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor), light = await background();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const choose = async (name: string) => { await page.getByRole("combobox", { name: "Theme" }).click(); await page.getByRole("option", { name }).click(); };
  await choose("Dark");
  const dark = await background();
  expect(dark).not.toBe(light);
  await page.reload();
  await page.getByRole("combobox", { name: "Theme" }).getByText("Dark").waitFor();
  expect(await background()).toBe(dark);
  await choose("System");
  expect(await background()).toBe(light);
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await background()).toBe(dark);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a chat of two messages is one trace, to read whole, by run or by model, with the thoughts apart from the answer", async context => {
  const reply = (id: string, thought: string, text: string) => ({ id, output: [{ type: "reasoning", id: "r" + id, summary: [], content: [{ type: "reasoning_text", text: thought }] }, { type: "message", id: "m" + id, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 5, output_tokens: 7, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 12 } });
  const replies = [reply("one", "Think of LoRA", "LoRA is small"), reply("two", "Think of QLoRA", "QLoRA is smaller")];
  const fetch = async () => { const response = replies.shift(); return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "content-type": "text/event-stream" } }); };
  const agent = new Agent({ id: "tutor", instructions: "Be a tutor", model: new OpenAIChat({ model: "gpt-5", apiKey: "test", fetch }) });
  const host = await new Beavory({ controllers: [new Controller({ id: "tutor", agent })] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/tutor");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened;
  await send(page, "What is LoRA?");
  await page.getByText("LoRA is small", { exact: true }).waitFor();
  await send(page, "And QLoRA?");
  await page.getByText("QLoRA is smaller").waitFor();
  await page.getByRole("tab", { name: "Trace" }).click();
  const own = page.getByRole("tabpanel", { name: "Trace" });
  await own.getByRole("navigation", { name: "Steps" }).getByRole("button", { name: "What is LoRA?" }).first().waitFor();
  // It opens at the latest run.
  await own.locator("[aria-current]").getByText("And QLoRA?").waitFor();
  await page.getByRole("button", { name: "Traces", exact: true }).click();
  const row = page.getByRole("row", { name: /What is LoRA\?.*QLoRA is smaller.* 2 .* 24/ });
  await row.click();
  const trace = page.getByRole("complementary", { name: "Trace" }), steps = trace.getByRole("navigation", { name: "Steps" });
  // The system message comes first; an agent without tools shows none.
  const read = trace.getByRole("region", { name: "Messages" });
  await read.getByRole("button", { name: /^System Be a tutor/ }).waitFor();
  expect(await read.getByRole("group").evaluateAll(all => all.map(one => one.getAttribute("aria-label")))).toEqual(["System", "User", "Assistant", "User", "Assistant"]);
  await read.getByRole("button", { name: "Assistant 7 tokens QLoRA is smaller" }).waitFor();
  // The whole thread has the sums of its calls.
  const fact = (name: string) => trace.locator("dl > div").filter({ hasText: name }).locator("dd").textContent();
  expect([await fact("Total tokens"), await fact("Tokens in"), await fact("Tokens out"), await fact("For reasoning")]).toEqual(["24", "10", "14", "8"]);
  await steps.getByRole("button", { name: "Steps of And QLoRA?" }).click();
  await steps.getByRole("button", { name: /^gpt-5/ }).last().click();
  await trace.getByRole("button", { name: "Prompt", exact: true }).waitFor();
  await trace.getByRole("group", { name: "Prompt" }).getByRole("button", { name: "Assistant 7 tokens LoRA is small" }).waitFor();
  expect(await trace.getByRole("group", { name: "Tools" }).count()).toBe(0);
  const completion = trace.getByRole("group", { name: "Completion" }).first();
  await completion.getByRole("button", { name: /^Completion 3 tokens .*2\/2$/ }).waitFor();
  expect(await completion.getByRole("time").count()).toBe(1);
  await completion.getByRole("button", { name: /^Reasoning 4 tokens .*1\/2$/ }).click();
  await completion.getByRole("group", { name: "Reasoning" }).getByText("Think of QLoRA").waitFor();
  await completion.getByText("QLoRA is smaller", { exact: true }).waitFor();
  await trace.getByRole("group", { name: "View of the step" }).getByRole("button", { name: "JSON" }).click();
  await trace.getByText('"reasoning_text"').first().waitFor();
  await page.getByRole("combobox", { name: "List" }).click();
  await page.getByRole("option", { name: "Model calls" }).click();
  await page.getByRole("row", { name: /gpt-5.*What is LoRA\?.*LoRA is small/ }).click();
  await steps.locator("[aria-current]").getByText("gpt-5").waitFor();
  await page.getByRole("combobox", { name: "List" }).click();
  await page.getByRole("option", { name: "Turns" }).click();
  await page.getByRole("row", { name: /And QLoRA\?/ }).click();
  // A turn opens alone. Each level above is one click: the call, its turn, all turns of the thread, the threads of the agent.
  await steps.locator("[aria-current]").getByText("And QLoRA?").waitFor();
  expect(await steps.getByRole("button", { name: /What is LoRA/ }).count()).toBe(0);
  const level = (name: string) => trace.getByRole("navigation", { name: "Levels" }).getByRole("button", { name, exact: true });
  await steps.getByRole("button", { name: /^gpt-5/ }).click();
  await level("And QLoRA?").click();
  await steps.locator("[aria-current]").getByText("And QLoRA?").waitFor();
  await level("What is LoRA?").click();
  // The thread has the name it has in the list of chats, which is its first question here.
  await expect.poll(() => steps.getByRole("button", { name: /^What is LoRA/ }).count()).toBe(2);
  await trace.getByRole("button", { name: "Open the chat" }).click();
  await page.getByRole("button", { name: "Options for What is LoRA?" }).first().click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Chat name" }).fill("Tuning");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Options for Tuning" }).first().waitFor();
  await page.getByRole("button", { name: "Traces", exact: true }).click();
  await row.click();
  await steps.getByRole("button", { name: /^Tuning/ }).waitFor();
  await level("tutor").click();
  await trace.waitFor({ state: "hidden" });
  await page.getByRole("combobox", { name: "List" }).getByText("Threads").waitFor();
  await page.getByRole("combobox", { name: "Agent" }).getByText("tutor").waitFor();
  await row.waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a model provider that refuses a call is shown in its own words, or by its status when the server hides them", async context => {
  const fetch = async () => new Response(JSON.stringify({ error: { message: "Insufficient credits of account 7" } }), { status: 402, headers: { "content-type": "application/json" } });
  const agent = new Agent({ id: "tutor", model: new OpenAIChat({ model: "gpt-5", apiKey: "test", fetch }) });
  const hidden = new Agent({ id: "quiet", model: new OpenAIChat({ model: "gpt-5", apiKey: "test", fetch }) });
  const host = await new Beavory({ controllers: [new Controller({ id: "tutor", agent })] }).listen(0);
  const quiet = await new Beavory({ controllers: [new Controller({ id: "quiet", agent: hidden })], server: { exposeErrors: false } }).listen(0);
  cleanup.push(() => host.shutdown(), () => quiet.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/tutor");
  if (!opened) return context.skip("Chrome is not installed");
  await send(opened.page, "Hello");
  await opened.page.getByRole("alert").getByText("402 Insufficient credits of account 7").waitFor();
  const { page, errors } = (await openPage(quiet.url, DESKTOP, "/quiet"))!, told = "The model provider answered 402 for gpt-5: it wants payment, so check the credits of your account there.";
  await send(page, "Hello");
  await page.getByRole("alert").getByText(told).waitFor();
  await page.getByRole("tab", { name: "Trace" }).click();
  await page.getByRole("tabpanel", { name: "Trace" }).getByText(told).waitFor();
  await page.getByRole("button", { name: /^Alerts/ }).click();
  await page.getByText(told).first().waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a tool opens to what it takes and gives, as rows or as JSON", async context => {
  const find = createTool({ name: "find_order", description: "Find an order", inputSchema: z.object({ order: z.string().describe("Number on the receipt"), day: z.string().optional() }), execute: () => null });
  const host = await new Beavory({ controllers: [new Controller({ id: "shop", agent: new Agent({ id: "shop", model: new MockModel([]), tools: { find_order: find } }) })] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/shop");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, drawer = page.getByRole("dialog", { name: "find_order" });
  await page.getByRole("button", { name: "find_order" }).click();
  await drawer.getByText("Find an order", { exact: true }).waitFor();
  expect(await drawer.getByRole("region", { name: "Input" }).locator("dl > div").allInnerTexts()).toEqual([expect.stringMatching(/^order\s+string\s+Number on the receipt$/), expect.stringMatching(/^day\s+optional\s+string$/)]);
  await drawer.getByRole("region", { name: "Output" }).getByText("Not declared").waitFor();
  expect(await drawer.getByRole("region").count()).toBe(2);
  await drawer.getByText("JSON", { exact: true }).click();
  await drawer.getByText('"inputJsonSchema"').waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a tool that is switched off is not given to the model until it is on again", async context => {
  const tool = (name: string) => createTool({ name, description: name, inputSchema: z.object({}), execute: () => null });
  const model = new MockModel([{ text: "First." }, { text: "Second." }]);
  const agent = new Agent({ id: "shop", model, tools: { find_order: tool("find_order"), refund_order: tool("refund_order") } });
  const host = await new Beavory({ controllers: [new Controller({ id: "shop", agent })] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/shop");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, refund = page.getByRole("button", { name: "refund_order" });
  const turn = async (on: boolean) => {
    await refund.click();
    const drawer = page.getByRole("dialog", { name: "refund_order" }), enabled = drawer.getByRole("switch", { name: "Enabled" });
    await enabled.click();
    await expect.poll(() => enabled.getAttribute("aria-checked")).toBe(String(on));
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "hidden" });
    expect(await refund.getAttribute("title")).toBe(on ? null : "Off");
  };
  await turn(false);
  await send(page, "One");
  await page.getByText("First.").waitFor();
  await turn(true);
  await send(page, "Two");
  await page.getByText("Second.").waitFor();
  expect(model.calls.map(({ tools }) => tools.map(({ name }) => name))).toEqual([["find_order"], ["find_order", "refund_order"]]);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("messages behind a running answer are shown, and one is taken back and one sent into the answer", async context => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ text: "First.", gate: gate.promise }, { text: "Second." }]);
  const host = await new Beavory({ controllers: [new Controller({ id: "queue", agent: new Agent({ id: "queue", model }) })] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/queue");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, waiting = page.getByRole("list", { name: "Waiting messages" });
  await send(page, "Plan a trip");
  await page.getByRole("button", { name: "Stop" }).waitFor();
  await send(page, "By train");
  await waiting.getByText("By train").waitFor();
  await send(page, "In March");
  const march = waiting.getByRole("listitem").filter({ hasText: "In March" });
  await march.waitFor();
  await waiting.getByRole("listitem").filter({ hasText: "By train" }).getByRole("button", { name: "Cancel this message" }).click();
  await waiting.getByText("By train").waitFor({ state: "detached" });
  await march.getByRole("button", { name: "Send now" }).click();
  await march.getByText("Read at the next step").waitFor();
  gate.resolve();
  await page.getByText("Second.").waitFor();
  await waiting.waitFor({ state: "detached" });
  expect(model.calls).toHaveLength(2);
  expect(JSON.stringify(model.calls[1])).toContain("In March");
  expect(JSON.stringify(model.calls[1])).not.toContain("By train");
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("a plugin that is turned off no longer acts and takes its tools with it, until it is on again", async context => {
  const work = (name: string) => createTool({ name, description: name, inputSchema: z.object({}), execute: () => null });
  const model = new MockModel([{ text: "First." }, { text: "Second." }]);
  const guard = { id: "guard", setup(plugin: PluginContext) { plugin.tools.register(work("check")); plugin.hook(tool.before, () => { }); } };
  const agent = new Agent({ id: "store", model, tools: { find_order: work("find_order") } });
  const host = await new Beavory({ controllers: [new Controller({ id: "store", agent, plugins: [guard] })] }).listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/store");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, badge = page.getByRole("button", { name: "guard", exact: true }), check = page.getByRole("button", { name: "check", exact: true });
  const close = async (name: string) => { await page.keyboard.press("Escape"); await page.getByRole("dialog", { name }).waitFor({ state: "hidden" }); };
  // Its tool is off for the next messages, which the server would refuse once the tool is gone.
  await check.click();
  await page.getByRole("dialog", { name: "check" }).getByRole("switch", { name: "Enabled" }).click();
  await close("check");
  await badge.click();
  const drawer = page.getByRole("dialog", { name: "guard", exact: true }), enabled = drawer.getByRole("switch", { name: "Enabled" });
  const confirm = page.getByRole("alertdialog", { name: "Turn off guard for everyone?" });
  await enabled.click();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await confirm.waitFor({ state: "hidden" });
  expect(await enabled.getAttribute("aria-checked")).toBe("true");
  await enabled.click();
  await confirm.getByRole("button", { name: "Turn off" }).click();
  await expect.poll(() => enabled.getAttribute("aria-checked")).toBe("false");
  await confirm.waitFor({ state: "hidden" });
  await close("guard");
  await check.waitFor({ state: "detached" });
  expect(await badge.getAttribute("title")).toBe("Off");
  await send(page, "One");
  await page.getByText("First.").waitFor();
  await badge.click();
  await enabled.click();
  await expect.poll(() => enabled.getAttribute("aria-checked")).toBe("true");
  await close("guard");
  await check.waitFor();
  await check.click();
  await page.getByRole("dialog", { name: "check" }).getByRole("switch", { name: "Enabled" }).click();
  await close("check");
  await send(page, "Two");
  await page.getByText("Second.").waitFor();
  expect(model.calls.map(({ tools }) => tools.map(({ name }) => name))).toEqual([["find_order"], ["find_order", "check"]]);
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("datasets: a run becomes a case, an experiment waits for a tool's answer, and two are compared", async context => {
  const find = createTool({ name: "find_order", description: "Find an order", inputSchema: z.object({ order: z.string() }), execute: () => { throw new Error("The tool must not run in an experiment"); } });
  // The run, then an experiment that calls the tool and goes on with its saved answer, then one that says something else.
  const model = new MockModel([{ text: "It is on its way, thank you." }, { toolCalls: [{ name: "find_order", input: { order: "7" } }] }, { text: "It is on its way, thank you." }, { text: "No idea." }]);
  const agent = new Agent({ id: "support", model, instructions: "Be kind.", tools: { find_order: find } });
  const evals = new Evals({ agents: [agent], scorers: [defineScorer({ id: "polite", min: 0.5, score: ({ text }) => ({ score: text.includes("thank") ? 1 : 0, reason: "Looks for thanks" }) })] });
  const beavory = new Beavory({ controllers: [new Controller({ id: "support", agent })], evals }), host = await beavory.listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/support");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, menu = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await send(page, "Where is order 7?");
  await page.getByText("It is on its way").waitFor();
  // What people think of an answer is told under it, and is the same feedback as in the trace.
  const answers = page.getByRole("region", { name: "Agent", exact: true });
  await answers.getByRole("button", { name: "Copy", exact: true }).hover();
  await page.getByText("Copy", { exact: true }).waitFor();
  await answers.getByRole("button", { name: "Bad answer" }).click();
  await page.getByRole("dialog", { name: "Bad answer" }).getByRole("textbox", { name: "Please provide details: (optional)" }).fill("It named no day");
  await page.getByRole("button", { name: "Submit" }).click();
  await answers.locator("[aria-label='Bad answer'][aria-pressed=true]").waitFor();
  await answers.getByRole("button", { name: "Copy", exact: true }).waitFor();
  await answers.getByRole("time").waitFor();
  await menu("Datasets");
  await menu("New dataset");
  const form = page.getByRole("form", { name: "New dataset" });
  await form.getByRole("textbox", { name: "Name" }).fill("orders");
  await form.getByRole("checkbox", { name: /^polite/ }).click();
  await form.getByRole("button", { name: "Create" }).click();
  await page.getByText("No cases yet").waitFor();
  await menu("Traces");
  await page.getByRole("row", { name: /Where is order 7/ }).click();
  await page.locator("[aria-label='Bad answer'][aria-pressed=true]").waitFor();
  await page.getByRole("button", { name: /feedback 0\.00/ }).click();
  await page.getByText("It named no day").waitFor();
  await page.getByRole("button", { name: "Good answer" }).click();
  await page.getByRole("textbox", { name: "Please provide details: (optional)" }).fill("");
  await page.getByRole("button", { name: "Submit" }).click();
  await page.locator("[aria-label='Good answer'][aria-pressed=true]").waitFor();
  await menu("Agents");
  await page.getByRole("row", { name: "support" }).click();
  await answers.locator("[aria-label='Good answer'][aria-pressed=true]").waitFor();
  await menu("Traces");
  await page.getByRole("row", { name: /Where is order 7/ }).click();
  await menu("Add to dataset");
  await page.getByRole("menuitem", { name: "orders" }).click();
  await menu("Added to orders");
  await page.getByRole("button", { name: "Where is order 7?" }).click();
  await page.getByRole("textbox", { name: "The answer says" }).fill("on its way");
  await menu("Save");
  await page.getByText("1 on the text").waitFor();

  // A dataset only has data: the experiments are a page of their own, here with this dataset chosen.
  await menu("Show experiments");
  await page.getByRole("combobox", { name: "Dataset" }).getByText("orders").waitFor();
  await menu("Run experiment");
  await page.getByRole("form", { name: "Run experiment" }).getByRole("button", { name: "Run", exact: true }).click();
  await page.getByRole("button", { name: "needs an answer" }).waitFor();
  await page.getByRole("button", { name: /^Alerts/ }).click();
  await page.getByRole("button", { name: "Experiment waits" }).click();
  await page.getByRole("complementary", { name: "Experiment waits" }).getByText("1 result needs an answer").waitFor();
  await page.goBack();
  await page.getByRole("button", { name: "needs an answer" }).click();
  await page.getByRole("textbox", { name: "Its result" }).fill("42");
  await menu("Save and continue");
  await page.getByRole("status").getByText("completed").waitFor();
  await page.getByRole("button", { name: "passed", exact: true }).waitFor();
  // Written as a text, so the model gets a text.
  const { items: [answered] } = await evals.cases.list({ datasetId: "orders" });
  expect(answered).toMatchObject({ toolResults: [{ tool: "find_order", arguments: { order: "7" }, output: "42" }] });

  await menu("Experiments of orders");
  await menu("Run experiment");
  await page.getByRole("textbox", { name: "Prompt" }).fill("Be short.");
  await page.getByRole("form", { name: "Run experiment" }).getByRole("button", { name: "Run", exact: true }).click();
  await page.getByRole("button", { name: "failed", exact: true }).click();
  await page.getByText("Looks for thanks").waitFor();
  await menu("Experiments");
  await page.getByRole("combobox", { name: "Dataset" }).getByText("All datasets").waitFor();
  await page.getByRole("row", { name: /orders support another.*0\/1.*0\.00/ }).waitFor();
  await page.getByRole("row", { name: /the agent's.*1\/1.*1\.00/ }).waitFor();
  for (const box of await page.getByRole("checkbox").all()) await box.click();
  await menu("Compare");
  await page.getByRole("row", { name: /^worse Where is order 7\?.*on its way.*No idea/ }).waitFor();
  const address = new URL(page.url());
  expect(address.pathname + address.search).toMatch(/^\/experiments\/[^/]+\?baseline=./);
  // Back finds the ticks' list with its filter, which is in the address.
  await menu("Experiments");
  await page.getByRole("combobox", { name: "Agent" }).click();
  await page.getByRole("option", { name: "support" }).click();
  await page.getByRole("row", { name: /another/ }).click();
  await page.getByText("Looks for thanks").or(page.getByRole("button", { name: "failed", exact: true })).first().waitFor();
  await page.goBack();
  await page.getByRole("combobox", { name: "Agent" }).getByText("support").waitFor();

  await page.goto(address.href);
  await page.getByRole("button", { name: "worse" }).click();
  await page.getByText("Looks for thanks").first().waitFor();
  // Both ended, which Alerts tells once.
  await menu("Alerts, 2 to look at");
  const ended = page.getByRole("main").getByRole("button", { name: /^Experiment ended\s*, new$/ });
  await ended.nth(1).waitFor();
  await ended.first().click();
  await page.getByRole("complementary", { name: "Experiment ended" }).getByText("0 of 1 passed").waitFor();
  await page.getByRole("button", { name: "Open the experiment" }).click();
  await page.getByRole("button", { name: "failed", exact: true }).waitFor();
  await page.getByRole("button", { name: "Alerts", exact: true }).waitFor();

  // Someone adds a saved answer while the form of the case is open: saving the form keeps it.
  await menu("Datasets");
  await page.getByRole("row", { name: /orders/ }).click();
  await page.getByRole("button", { name: "Where is order 7?" }).click();
  await page.getByRole("textbox", { name: "The answer does not say" }).fill("lost");
  const approvals = answered!.approvals, toolResults = [...answered!.toolResults, { tool: "find_order", arguments: { order: "8" }, output: "8" }];
  await evals.cases.update(answered!.id, { toolResults, approvals });
  await page.getByRole("button", { name: "Take off" }).first().click();
  // It asks before it throws the form away.
  for (const leave of [() => menu("New case"), () => menu("Scorers"), () => page.goBack()]) {
    await leave();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  }
  await menu("Save");
  await vi.waitFor(async () => expect(await evals.cases.get(answered!.id)).toMatchObject({ expected: { includes: ["on its way"], excludes: ["lost"] }, toolResults: toolResults.slice(1) }), { timeout: 10_000 });

  await menu("Scorers");
  await page.getByRole("row", { name: "polite Code 0.5" }).getByRole("button", { name: "orders" }).waitFor();
  expect(await evals.monitor.run({ agentId: "support", scorers: ["polite"], since: "2020-01-01" })).toMatchObject({ scored: 1 });
  await menu("Monitor");
  // Nothing is picked yet, so the scores have the whole page.
  await page.getByRole("heading", { name: "Latest scores" }).waitFor();
  expect(await page.getByRole("main").getByRole("complementary").count()).toBe(0);
  await page.getByRole("row", { name: /^polite 1\.00 0 1 0/ }).waitFor();
  await page.getByRole("row", { name: /^Users' feedback 1\.00 0 1 0/ }).waitFor();
  await page.getByRole("combobox", { name: "Scorer" }).click();
  await page.getByRole("option", { name: "polite" }).click();
  await page.getByRole("row", { name: /polite passed\s*1\.00 Looks for thanks/ }).click();
  await menu("Open the chat");
  await page.getByText("It is on its way").waitFor();
  await page.goBack();
  await page.getByRole("combobox", { name: "Scorer" }).getByText("polite").waitFor();
  await page.goto(new URL("/monitor?scorer=by+gone", page.url()).href);
  await page.getByRole("combobox", { name: "Scorer" }).getByText("gone", { exact: true }).waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);

test("says how to add evals to a server without them, and shows no scores in its traces", async context => {
  const beavory = new Beavory({ controllers: [new Controller({ id: "alone", agent: new Agent({ id: "alone", model: new MockModel([{ text: "Hello" }]) }) })] }), host = await beavory.listen(0);
  cleanup.push(() => host.shutdown());
  const opened = await openPage(host.url, DESKTOP, "/alone");
  if (!opened) return context.skip("Chrome is not installed");
  const { page } = opened;
  await send(page, "Hi");
  await page.getByText("Hello").waitFor();
  for (const name of ["Datasets", "Experiments", "Scorers", "Monitor"]) {
    await page.getByRole("group", { name: "Evals" }).getByRole("button", { name }).click();
    await page.getByRole("heading", { name }).waitFor();
    await page.getByText("This server has no evals").waitFor();
  }
  await page.getByRole("button", { name: "Traces", exact: true }).click();
  await page.getByRole("row", { name: /Hi/ }).click();
  await page.getByRole("button", { name: "Open the chat" }).waitFor();
  expect(await page.getByRole("button", { name: "Add to dataset" }).count()).toBe(0);
}, TEST_TIMEOUT_MS);

test("a long experiment shows all its results, each question gets its own answer, and one that was cut off goes on", async context => {
  const CASES = 25, find = createTool({ name: "find_order", description: "Find an order", inputSchema: z.object({ order: z.string() }), execute: () => null });
  const call = (order: string) => ({ toolCalls: [{ name: "find_order", input: { order } }] });
  const model = new MockModel([{ text: "Hello" }, ...Array.from({ length: CASES }, (_, index) => ({ text: `Answer ${index}` })), call("7"), call("8"), { text: "Both are lost" }]);
  const agent = new Agent({ id: "long", model, tools: { find_order: find } }), quick = new Agent({ id: "quick", model: new MockModel(Array.from({ length: 21 }, () => ({ text: "Hi" }))) }), storage = new MemoryStorage();
  const evals = new Evals({ agents: [agent, quick], storage }), beavory = new Beavory({ controllers: [new Controller({ id: "long", agent })], agents: [quick], evals }), host = await beavory.listen(0);
  cleanup.push(() => host.shutdown());
  // More experiments than one page of the list has.
  await evals.datasets.create({ id: "words", agentId: "quick" });
  await evals.cases.create({ datasetId: "words", input: "Hi" });
  for (let index = 0; index < 21; index++) await evals.experiments.run({ datasetId: "words" });
  const { id: datasetId } = await evals.datasets.create({ id: "many", agentId: "long" }), { id: other } = await evals.datasets.create({ id: "two", agentId: "long" });
  for (let index = 0; index < CASES; index++) await evals.cases.create({ datasetId, input: `Question ${index}` });
  await evals.cases.create({ datasetId: other, input: "Where are my orders?" });
  const opened = await openPage(host.url, DESKTOP, "/long");
  if (!opened) return context.skip("Chrome is not installed");
  const { page, errors } = opened, menu = (name: string) => page.getByRole("button", { name, exact: true }).click();
  // Somebody's own words are there to keep when a thumb replaces their score.
  await send(page, "Hi");
  await page.getByText("Hello").waitFor();
  await menu("Traces");
  const asked = page.waitForRequest(/\/evals\/scores\?/);
  await page.getByRole("row", { name: /Hi/ }).click();
  const streamId = new URL((await asked).url()).searchParams.get("streamId")!;
  await evals.feedback.create({ streamId, score: 0.4, comment: "It named the wrong order" });
  await page.reload();
  await page.getByRole("row", { name: /Hi/ }).click();
  await page.getByRole("button", { name: /feedback 0\.40/ }).click();
  await page.getByText("It named the wrong order").waitFor();
  await menu("Good answer");
  const details = page.getByRole("dialog", { name: "Good answer" });
  await details.getByText("Replaces the score 0.40.").waitFor();
  expect(await details.getByRole("textbox").inputValue()).toBe("It named the wrong order");
  await details.getByRole("button", { name: "Cancel" }).click();
  expect((await evals.monitor.scores({ agentId: "long", streamId })).items[0]).toMatchObject({ score: 0.4, reason: "It named the wrong order" });

  await menu("Experiments");
  await menu("Run experiment");
  await page.getByRole("complementary", { name: "Run experiment" }).getByRole("combobox", { name: "Dataset" }).click();
  await page.getByRole("option", { name: "many (long)" }).click();
  await page.getByRole("form", { name: "Run experiment" }).getByRole("button", { name: "Run", exact: true }).click();
  await page.getByRole("status").getByText("completed").waitFor();
  await vi.waitFor(async () => expect(await page.getByRole("row", { name: /Question \d/ }).count()).toBe(CASES), { timeout: 10_000 });
  // An open panel does not hide the experiment that is clicked.
  await menu("Experiments");
  await menu("Run experiment");
  await page.getByRole("row", { name: /many long/ }).click();
  await page.getByRole("row", { name: /Question 3/ }).waitFor();

  await menu("Experiments");
  await page.getByRole("combobox", { name: "Dataset" }).click();
  await page.getByRole("option", { name: "words" }).click();
  await page.getByRole("checkbox", { name: /of words/ }).first().click();
  await menu("Show more");
  await vi.waitFor(async () => expect(await page.getByRole("checkbox").count()).toBe(21), { timeout: 10_000 });
  expect(await page.getByRole("checkbox", { checked: true }).count()).toBe(1);
  await menu("Run experiment");
  await page.getByRole("complementary", { name: "Run experiment" }).getByRole("combobox", { name: "Dataset" }).click();
  await page.getByRole("option", { name: "two (long)" }).click();
  await page.getByRole("form", { name: "Run experiment" }).getByRole("button", { name: "Run", exact: true }).click();
  await page.waitForURL(/\/experiments\/[^/?]+\?dataset=two$/);
  await page.getByRole("button", { name: "needs an answer" }).click();
  await page.getByRole("textbox", { name: "Its result" }).fill("Order 7 was lost");
  await menu("Save and continue");
  // To read at first, and as JSON for who wants it.
  const answer = page.getByRole("form", { name: "Answer" });
  await answer.getByText("8", { exact: true }).waitFor();
  await answer.getByRole("button", { name: "JSON" }).click();
  await answer.getByText('"8"').waitFor();
  expect(await page.getByRole("textbox", { name: "Its result" }).inputValue()).toBe("");
  // What the page of a killed server looks like: running, and nobody holds it.
  await page.route(/\/evals\/experiments\/[^/]+$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), status: "running", leaseExpiresAt: "2020-01-01T00:00:00.000Z" } });
  });
  await page.getByRole("status").getByText("cut off").waitFor();
  await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
  expect(errors).toEqual([]);
}, TEST_TIMEOUT_MS);
