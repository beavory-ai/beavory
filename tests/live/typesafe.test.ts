import { crc32, deflateSync } from "node:zlib";
import Database from "libsql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRecords, type Records } from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";
import { TypeSafe, typesafeCalls } from "@beavory/typesafe";

const TYPESAFE_API_KEY = process.env.TYPESAFE_API_KEY;
const MODEL = "jev-latest";
const HTTP_UNAUTHORIZED = 401;
const LIVE_TEST_TIMEOUT_MS = 60_000;
const IMAGES_HEADER = { "TypeSafe-Danger-Zone-Images": "true" };
// TypeSafe answers "Invalid image dimensions." for 256 px and smaller (seen 2026-12-22).
const IMAGE_SIZE = 512;
// The black square sits in the top-left quarter of a white image.
const SQUARE = { from: 64, to: 192 };

// A minimal RGB PNG, so the box question has a known answer without a fixture file.
function squarePng(): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(IMAGE_SIZE, 0);
  header.writeUInt32BE(IMAGE_SIZE, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB, no interlace
  const rows: Buffer[] = [];
  for (let y = 0; y < IMAGE_SIZE; y++) {
    const row = Buffer.alloc(1 + IMAGE_SIZE * 3, 255);
    row[0] = 0; // filter: none
    if (y >= SQUARE.from && y < SQUARE.to) row.fill(0, 1 + SQUARE.from * 3, 1 + SQUARE.to * 3);
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

describe.skipIf(!TYPESAFE_API_KEY)("TypeSafe (live)", () => {
  // Built in beforeAll: a skipped suite still runs this callback, and the client rejects an empty key.
  let typesafe: TypeSafe;
  beforeAll(() => {
    typesafe = new TypeSafe({ apiKey: TYPESAFE_API_KEY!, model: MODEL });
  });

  it("answers a choice question with the native shape", async () => {
    const result = await typesafe.generate({
      state: { userMessage: "I was charged twice. Please refund me." },
      questions: {
        destination: {
          type: "choice",
          instructions: "Choose the team responsible for this request.",
          criteria: { billing: "Payments and refunds", engineering: "Technical errors" },
        },
      },
    });
    expect(result.model).toEqual(expect.any(String));
    expect(result.answers.destination.choice).toBe("billing");
    expect(result.usage).toMatchObject({ input_tokens: expect.any(Number), output_tokens: expect.any(Number) });
  }, LIVE_TEST_TIMEOUT_MS);

  it("answers a noul question with a probability", async () => {
    const result = await typesafe.generate({
      state: { bash: "rm config.json", policy: "Do not delete configuration files." },
      questions: { allowed: { type: "noul", instructions: "Does the command comply with the policy?" } },
    });
    expect(result.answers.allowed.noul).toBeGreaterThanOrEqual(0);
    expect(result.answers.allowed.noul).toBeLessThan(0.5);
  }, LIVE_TEST_TIMEOUT_MS);

  it("answers a score question on the given scale", async () => {
    const result = await typesafe.generate({
      state: { userMessage: "Production is down and no customer can pay." },
      questions: {
        urgency: { type: "score", instructions: "How urgent is this request?", criteria: ["Not urgent", "Somewhat urgent", "Very urgent"] },
      },
    });
    expect(result.answers.urgency.score).toBeGreaterThan(1);
    expect(Object.keys(result.answers.urgency.legend)).toEqual(["0", "1", "2"]);
  }, LIVE_TEST_TIMEOUT_MS);

  it("answers a box question about an inline image", async () => {
    const images = new TypeSafe({ apiKey: TYPESAFE_API_KEY!, model: MODEL, headers: IMAGES_HEADER });
    const result = await images.generate({
      state: "photo",
      questions: { square: { type: "box", instructions: "Locate the black square." } },
      assets: { photo: { type: "image", format: "png", data_base64: squarePng() } },
    });
    const { box } = result.answers.square;
    expect(box.left).toBeLessThan(box.right);
    expect(box.top).toBeLessThan(box.bottom);
    expect(box.right).toBeLessThan(0.6);
    expect(box.bottom).toBeLessThan(0.6);
  }, LIVE_TEST_TIMEOUT_MS);

  it("rejects a wrong key with HTTP 401", async () => {
    const wrong = new TypeSafe({ apiKey: "apikey_wrong", model: MODEL });
    await expect(wrong.generate({
      state: "x",
      questions: { a: { type: "noul", instructions: "Is this a test?" } },
    })).rejects.toMatchObject({ name: "TypeSafeAPIError", status: HTTP_UNAUTHORIZED });
  }, LIVE_TEST_TIMEOUT_MS);

  describe("with records on libSQL", () => {
    let database: Database.Database;
    let backend: Awaited<ReturnType<typeof createLibsqlBackend>>;
    let records: Records;
    beforeAll(async () => {
      database = new Database(":memory:");
      backend = await createLibsqlBackend({ database });
      records = createRecords(backend.records);
    });
    afterAll(async () => {
      await backend?.close();
      database?.close();
    });

    it("stores one record per call without the API key", async () => {
      const recorded = new TypeSafe({ apiKey: TYPESAFE_API_KEY!, model: MODEL, records });
      const scope = { userId: "user-1" };
      const id = crypto.randomUUID();
      await recorded.generate({
        state: { userMessage: "I was charged twice." },
        questions: { billing: { type: "noul", instructions: "Is this about billing?" } },
      }, { id, scope, metadata: { channel: "support" } });
      const record = await records.get(typesafeCalls, id, { scope });
      expect(record?.data).toMatchObject({ status: "completed", metadata: { channel: "support" } });
      expect(JSON.stringify(record)).not.toContain(TYPESAFE_API_KEY!);
    }, LIVE_TEST_TIMEOUT_MS);
  });
});
