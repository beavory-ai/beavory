import { createHash } from "node:crypto";
import type { Engine } from "./engine.js";
import { DEFAULT_IMAGE } from "./network.js";

/** Commands run as this user in this directory. */
export const USER = "1000:1000";
export const HOME = "/home/user";
/** The PATH of the image. */
export const IMAGE_PATH = `${HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
const REPOSITORY = "beavory-sandbox";
// What agents need for most tasks and to install the rest: Python and Node.js with their package managers, git, and a
// compiler for packages without a ready build. Packages install into the home directory, since commands are not root.
const DOCKERFILE = `FROM ${DEFAULT_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl git python3 python3-dev python3-pip python3-venv unzip && rm -rf /var/lib/apt/lists/* && ln -s python3 /usr/bin/python
ENV PATH=${IMAGE_PATH} NPM_CONFIG_PREFIX=${HOME}/.local NPM_CONFIG_UPDATE_NOTIFIER=false PIP_BREAK_SYSTEM_PACKAGES=1 PIP_DISABLE_PIP_VERSION_CHECK=1 NODE_USE_ENV_PROXY=1
`;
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

/** Builds an image on the engine unless it is there. The tag follows the Dockerfile, so a changed one is built anew. */
async function build(engine: Engine, dockerfile: string): Promise<string> {
  const image = `${REPOSITORY}:${createHash("sha256").update(dockerfile).digest("hex").slice(0, 12)}`;
  await engine.build(image, tar("Dockerfile", dockerfile));
  return image;
}

/** Under way now, by engine and setup, so sandboxes that start together build once. */
const preparing = new Map<string, Promise<string>>();

/** Makes the image of new sandboxes ready on the engine: the one above, with `setup` run in it as root. */
export function prepareImage(engine: Engine, setup?: string): Promise<string> {
  const key = JSON.stringify([engine.address, setup]);
  let image = preparing.get(key);
  // Checked again next time, since someone may delete the image.
  if (!image) preparing.set(key, image = buildImage(engine, setup).finally(() => preparing.delete(key)));
  return image;
}

async function buildImage(engine: Engine, setup?: string): Promise<string> {
  const base = await build(engine, DOCKERFILE);
  if (setup === undefined) return base;
  // As JSON the script reaches the shell unchanged. What it leaves in the home directory belongs to the commands' user.
  return build(engine, `FROM ${base}
RUN ${JSON.stringify(["sh", "-ec", setup])}
RUN [ ! -d ${HOME} ] || chown -R ${USER} ${HOME}
`);
}
