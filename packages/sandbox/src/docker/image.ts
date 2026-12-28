import { createHash } from "node:crypto";
import type { Engine } from "./engine.js";
import { DEFAULT_IMAGE } from "./network.js";

const REPOSITORY = "beavory-sandbox";
// What agents need for most tasks and to install the rest: Python and Node.js with their package managers, git, and a
// compiler for packages without a ready build. Packages install into the home directory, since commands are not root.
const DOCKERFILE = `FROM ${DEFAULT_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl git python3 python3-dev python3-pip python3-venv unzip && rm -rf /var/lib/apt/lists/* && ln -s python3 /usr/bin/python
ENV PATH=/home/user/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin NPM_CONFIG_PREFIX=/home/user/.local NPM_CONFIG_UPDATE_NOTIFIER=false PIP_BREAK_SYSTEM_PACKAGES=1 PIP_DISABLE_PIP_VERSION_CHECK=1 NODE_USE_ENV_PROXY=1
`;
// Changing the Dockerfile changes the tag, so an engine that has an older image builds the new one.
const IMAGE = `${REPOSITORY}:${createHash("sha256").update(DOCKERFILE).digest("hex").slice(0, 12)}`;
const TAR_BLOCK = 512;

/** A tar archive with one file, the form in which Docker takes a build. */
function tar(name: string, text: string): Buffer {
  const body = Buffer.from(text);
  const header = Buffer.alloc(TAR_BLOCK);
  // Offsets of the ustar format: name, mode, owner, group, size, time, checksum (spaces while summing), type, magic.
  for (const [offset, value] of [[0, name], [100, "0000644\0"], [108, "0000000\0"], [116, "0000000\0"], [124, `${body.length.toString(8).padStart(11, "0")}\0`], [136, "00000000000\0"], [148, " ".repeat(8)], [156, "0"], [257, "ustar\x0000"]] as const)
    header.write(value, offset);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
  // Padding to a full block, then two empty blocks that end the archive.
  return Buffer.concat([header, body, Buffer.alloc((TAR_BLOCK - body.length % TAR_BLOCK) % TAR_BLOCK + 2 * TAR_BLOCK)]);
}

/** The image sandboxes use unless the developer names one, built on the engine the first time it is needed there. */
export async function readyImage(engine: Engine): Promise<string> {
  await engine.build(IMAGE, tar("Dockerfile", DOCKERFILE));
  return IMAGE;
}
