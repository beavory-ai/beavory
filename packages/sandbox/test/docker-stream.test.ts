import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { demux } from "../src/docker/stream.js";

const HEADER_BYTES = 8;
const STDOUT = 1;
const STDERR = 2;

function frame(stream: number, text: string): Buffer {
  const data = Buffer.from(text);
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = stream;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

it("splits multiplexed frames into stdout and stderr at any chunk boundary", async () => {
  // Larger than a stream's buffer, so the reader's pace matters.
  const large = "x".repeat(100_000);
  const bytes = Buffer.concat([frame(STDOUT, "hello "), frame(STDERR, "oops"), frame(STDOUT, ""), frame(STDOUT, "world"), frame(STDERR, "!"), frame(STDOUT, large)]);
  for (const size of [1, 3, 7, 8, 9, 4096, bytes.length]) {
    const source = new PassThrough();
    const { stdout, stderr } = demux(source);
    const reading = Promise.all([new Response(stdout).text(), new Response(stderr).text()]);
    for (let offset = 0; offset < bytes.length; offset += size) source.write(bytes.subarray(offset, offset + size));
    source.end();
    expect(await reading).toEqual([`hello world${large}`, "oops!"]);
  }
});

it("keeps delivering stdout when stderr is cancelled", async () => {
  const source = new PassThrough();
  const { stdout, stderr } = demux(source);
  await stderr.cancel();
  source.end(Buffer.concat([frame(STDERR, "ignored"), frame(STDOUT, "kept")]));
  expect(await new Response(stdout).text()).toBe("kept");
});
