import type { Readable } from "node:stream";

// Docker's multiplexed attach stream: an 8-byte header (byte 0 the stream, bytes 4-7 the big-endian length), then the payload.
const HEADER_BYTES = 8;
const LENGTH_OFFSET = 4;
const STDERR = 2;
// Like an operating-system pipe: a command that writes more than this to an unread stream waits.
const BUFFER_BYTES = 64 * 1024;

/** Splits a Docker attach stream (no TTY) into stdout and stderr; pauses `source` while either reader is behind. */
export function demux(source: Readable): { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> } {
  const outputs: { controller?: ReadableStreamDefaultController<Uint8Array>; cancelled: boolean }[] = [];
  const resume = () => {
    if (outputs.every(({ controller, cancelled }) => cancelled || (controller?.desiredSize ?? 1) > 0)) source.resume();
  };
  const open = () => {
    const output: (typeof outputs)[number] = { cancelled: false };
    outputs.push(output);
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        output.controller = controller;
      },
      pull: resume,
      cancel: () => {
        output.cancelled = true;
        resume();
      },
    }, new ByteLengthQueuingStrategy({ highWaterMark: BUFFER_BYTES }));
  };
  const stdout = open();
  const stderr = open();
  let pending: Buffer = Buffer.alloc(0);
  source.on("data", (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= HEADER_BYTES) {
      const end = HEADER_BYTES + pending.readUInt32BE(LENGTH_OFFSET);
      if (pending.length < end) break;
      // Stream 0 (stdin echoed back) goes to stdout, as Docker documents.
      const output = outputs[pending[0] === STDERR ? 1 : 0]!;
      if (!output.cancelled && end > HEADER_BYTES) output.controller!.enqueue(new Uint8Array(pending.subarray(HEADER_BYTES, end)));
      pending = pending.subarray(end);
    }
    if (outputs.some(({ controller, cancelled }) => !cancelled && controller!.desiredSize! <= 0)) source.pause();
  });
  let finished = false;
  const finish = (error?: Error) => {
    if (finished) return;
    finished = true;
    for (const { controller, cancelled } of outputs) {
      if (cancelled) continue;
      if (error) controller!.error(error);
      else controller!.close();
    }
  };
  source.on("end", () => finish());
  source.on("error", (error) => finish(error));
  // A socket destroyed without an error ends without "end".
  source.on("close", () => finish());
  return { stdout, stderr };
}
