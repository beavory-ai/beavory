/** Base64 adds a third, and the server refuses a request body over 16 MiB. */
export const MAX_ATTACHMENT_BYTES = 11 * 1024 * 1024;
const MIB = 1024 * 1024;
const UNKNOWN_TYPE = "application/octet-stream";
/** `btoa` takes a string: built in parts, because a call takes a limited number of arguments. */
const CHUNK_BYTES = 0x8000;

export interface Attachment { name: string; bytes: number; mediaType: string; data: string }

/** `keyCode` of a key an input method handled: Safari reports the Enter that confirms a word only by it. */
const INPUT_METHOD_KEY = 229;

export function shouldSend({ key, shiftKey, isComposing, keyCode }: { key: string; shiftKey: boolean; isComposing: boolean; keyCode?: number }): boolean {
  return key === "Enter" && !shiftKey && !isComposing && keyCode !== INPUT_METHOD_KEY;
}

/** `usedBytes` is what the message already holds. */
export async function readFiles(files: readonly File[], usedBytes: number): Promise<Attachment[]> {
  if (files.reduce((total, file) => total + file.size, usedBytes) > MAX_ATTACHMENT_BYTES)
    throw new Error(`A message takes up to ${MAX_ATTACHMENT_BYTES / MIB} MB of files`);
  return Promise.all(files.map(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let start = 0; start < bytes.length; start += CHUNK_BYTES) binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK_BYTES));
    return { name: file.name, bytes: file.size, mediaType: file.type || UNKNOWN_TYPE, data: btoa(binary) };
  }));
}
