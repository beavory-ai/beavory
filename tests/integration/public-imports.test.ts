import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";

const RAG_CHILD_TIMEOUT_MS = 15000;
it("reads, splits and embeds standalone content and cancels HTTP loading through built exports", () => {
  const result = spawnSync(process.execPath, ["tests/fixtures/rag-consumer.ts"], {
    encoding: "utf8",
    timeout: RAG_CHILD_TIMEOUT_MS,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});
it("loads the built RAG test doubles without vitest and keeps the conformance suite on its own entry", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
  import { registerHooks } from 'node:module';
  import assert from 'node:assert/strict';
  // Make vitest unresolvable, as for an application on another test runner.
  registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'vitest' || specifier.startsWith('vitest/'))
      throw Object.assign(new Error('Cannot find package vitest'), { code: 'ERR_MODULE_NOT_FOUND' });
    return next(specifier, context);
  } });
  const testing = await import('@beavory/rag/testing');
  assert.deepEqual(Object.keys(testing).sort(), ['MockEmbedding', 'MockReranker']);
  assert.equal((await new testing.MockEmbedding().embedQuery('a')).length, 64);
  await assert.rejects(import('@beavory/rag/testing/vector-store-conformance'), { code: 'ERR_MODULE_NOT_FOUND', message: /vitest/ });
  `], { encoding: "utf8", timeout: RAG_CHILD_TIMEOUT_MS });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});
it("calls TypeSafe through built public exports and persists standalone decisions in SQLite", () => {
  const result = spawnSync(process.execPath, ["tests/fixtures/typesafe-consumer.ts"], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});
it("loads built core without product startup I/O and runs the public APIs", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
  import assert from 'node:assert/strict';
  globalThis.fetch=()=>{throw Error('Unexpected startup network');};
  const {Agent,Controller,Session,HumanMessage,tool:toolHooks,stream:streamHooks}=await import('@beavory/core');
  assert.equal(toolHooks.before,'tool.before');assert.equal(typeof Session,'function');
  const {createTool,Tool}=await import('@beavory/core/tool');
  const {z}=await import('zod');
  const core=await import('@beavory/core');
  assert.equal(createTool,core.createTool);assert.equal(Tool,core.Tool);
  const tool=createTool({name:'echo',description:'Echo input',inputSchema:z.string(),execute:value=>value});
  assert.ok(tool instanceof core.Tool);
  assert.ok((await tool.execute('subpath works',{})).message instanceof core.ToolMessage);
  assert.deepEqual((await tool.execute('subpath works',{})).message.content,[{type:'text',text:'subpath works'}]);
  const testing=await import('@beavory/core/testing');assert.equal(typeof testing.MockModel,'function');assert.equal(testing.ScriptedProvider,undefined);assert.deepEqual(Object.keys(testing).sort(),['MockModel']);
  const provider=new testing.MockModel([{text:'built answer'}]);
  assert.equal(core.PluginManager,undefined);
  const {PluginManager}=await import('@beavory/core/plugin');
  const manager=new PluginManager({directory:process.cwd(),hostUrl:import.meta.url});
  try{const [logger]=await manager.load(['@beavory/logger']);assert.equal(logger.id,'logger');assert.equal(typeof logger.setup,'function');}finally{manager.dispose();}
  const {LoggerPlugin,FileTransport,ConsoleTransport,logGroup}=await import('@beavory/logger');const logs=[];
  assert.equal(typeof FileTransport,'function');assert.equal(typeof ConsoleTransport,'function');assert.equal(logGroup.thread,'thread');
  const telemetry=await import('@beavory/opentelemetry');assert.deepEqual(Object.keys(telemetry).sort(),['LaminarAdapter','LangfuseAdapter','OTLPAdapter','OpenTelemetryPlugin','TRACE_ATTRIBUTE']);assert.equal(telemetry.TRACE_ATTRIBUTE.INPUT,'beavory.input');assert.equal(new telemetry.OpenTelemetryPlugin({adapters:[new telemetry.OTLPAdapter()]}).id,'opentelemetry');
  const logger=new LoggerPlugin({transports:[{write:entry=>{logs.push(entry);}}]});assert.ok(logger instanceof LoggerPlugin);assert.ok(!('write' in logger));
  const agent=new Agent({id:'consumer',model:{providerId:'mock',modelId:'mock-model'}});
  const controller=new Controller({id:'consumer-runtime',agent,plugins:[logger,{id:'fixture',setup(beavory){beavory.models.register({id:'mock',create:()=>provider});}}]});
  await controller.initialize();
  try{const result=await agent.generate(new HumanMessage('hello'));assert.equal(result.status,'completed');assert.equal(result.messages[0].content[0].text,'built answer');assert.ok(logs.some(entry=>entry.type===streamHooks.end));}finally{await controller.dispose();}
 `,
    ],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});

it("composes independent agents through a plugin using built public APIs", () => {
  const result = spawnSync(
    process.execPath,
    ["tests/fixtures/agent-composition.ts"],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});

it("delivers signals through built public Stream and Session APIs", () => {
  const result = spawnSync(
    process.execPath,
    ["tests/fixtures/signal-consumer.ts"],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});

it("exports traces through the built OpenTelemetry package using a local OTLP collector", () => {
  const result = spawnSync(
    process.execPath,
    ["tests/fixtures/opentelemetry-consumer.ts"],
    { encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
});
it("emits declarations that type-check without skipLibCheck", () => {
  const result = spawnSync(process.execPath, [
    "node_modules/typescript/bin/tsc", "--ignoreConfig", "--noEmit", "--strict", "--target", "ES2023",
    "--module", "NodeNext", "--types", "node", "tests/fixtures/declarations/consumer.ts",
  ], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
it("types the built client from a registered Beavory, and falls back to JSON types for one with nothing registered", () => {
  // One program per file: a Register augmentation applies to every client in its program.
  for (const file of ["registered.ts", "empty-beavory.ts", "string-id.ts", "agents-only.ts"]) {
    const result = spawnSync(process.execPath, [
      "node_modules/typescript/bin/tsc", "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2023",
      "--module", "NodeNext", "--types", "node", "tests/fixtures/client-register/" + file,
    ], { encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status, file + ": " + result.stdout + result.stderr).toBe(0);
  }
});
