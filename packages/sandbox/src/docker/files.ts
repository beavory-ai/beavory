import { BeavorySandboxError } from "../errors.js";
import type { SandboxFiles } from "../types.js";
import type { CommandResult } from "./commands.js";

// Exit codes the scripts report known failures with, away from those of shells and common tools.
const FAILURES: Readonly<Record<number, readonly [code: string, message: string]>> = {
  70: ["ENOENT", "No such file or directory"],
  71: ["EEXIST", "File already exists"],
  72: ["EISDIR", "Is a directory"],
  73: ["EACCES", "Permission denied"],
};
const IO_ERROR = "EIO";
const OTHER = "other";
// The scripts use only what POSIX shells, GNU coreutils and BusyBox share.
// Prints type, size, modification time and the path with links resolved; prints nothing when nothing is there.
const STAT = `p=$1
[ -e "$p" ] || { [ -L "$p" ] && printf 'other 0 0 %s' "$p"; exit 0; }
t=other; [ -f "$p" ] && t=file; [ -d "$p" ] && t=directory
printf '%s %s ' "$t" "$(stat -L -c '%s %Y' -- "$p")" && readlink -f -- "$p" | tr -d '\\n'`;
// $2 is the offset and $3 the length; without them it prints the whole file.
const READ = `p=$1
[ -e "$p" ] || exit 70; [ -d "$p" ] && exit 72; [ -r "$p" ] || exit 73
if [ $# -eq 1 ]; then exec cat -- "$p"; fi
tail -c +$(($2 + 1)) -- "$p" 2>/dev/null | head -c "$3"`;
// $2 is the byte count, so a connection lost halfway never publishes part of a file; $3 is 1 to refuse an existing file.
// The temporary file is beside the target, so the last step replaces it at once.
const WRITE = `p=$1; stop() { cat > /dev/null; exit "$1"; }
[ "$3" = 1 ] && { [ -e "$p" ] || [ -L "$p" ]; } && stop 71
[ -d "$p" ] && stop 72
[ -e "$p" ] && p=$(readlink -f -- "$p")
d=$(dirname -- "$p"); mkdir -p -- "$d" || stop 74
[ -w "$d" ] || stop 73
t=$(mktemp "$d/.beavory-XXXXXX") || stop 74
trap 'rm -f -- "$t"' EXIT
cat > "$t" || stop 74
[ "$(wc -c < "$t")" -eq "$2" ] || { echo "Only part of the data arrived" >&2; exit 74; }
if [ -e "$p" ]; then chmod "$(stat -c %a -- "$p")" "$t"; else chmod "$(printf %o $((0666 & ~$(umask))))" "$t"; fi || exit 74
if [ "$3" = 1 ]; then ln -- "$t" "$p" 2>/dev/null || { [ -e "$p" ] && exit 71; exit 74; }; else mv -f -- "$t" "$p" || exit 74; fi`;

/** Files inside a container, through short commands `run` there as the sandbox's user. */
export function containerFiles(run: (command: string[], input?: Uint8Array) => Promise<CommandResult>): SandboxFiles {
  const script = async (path: string, text: string, args: string[], input?: Uint8Array): Promise<Buffer> => {
    if (typeof path !== "string" || !path || path.includes("\0")) throw new BeavorySandboxError("InvalidPath", "A file path must be a non-empty string without NUL");
    // A leading - would read as an option in test expressions.
    const { stdout, stderr, exitCode } = await run(["sh", "-c", text, "sh", path.startsWith("-") ? `./${path}` : path, ...args], input);
    if (exitCode === 0) return stdout;
    const [code, message] = FAILURES[exitCode ?? -1] ?? [IO_ERROR, stderr.toString().trim() || "The sandbox could not finish the file operation"];
    throw new BeavorySandboxError(code, `${message}: ${path}`);
  };
  return {
    async stat(path) {
      const text = (await script(path, STAT, [])).toString();
      if (!text) return undefined;
      const [type, size, modified] = text.split(" ", 3);
      return {
        path: text.slice(`${type} ${size} ${modified} `.length), type: type === "file" || type === "directory" ? type : OTHER,
        size: Number(size), modified: new Date(Number(modified) * 1000).toISOString(),
      };
    },
    async read(path, range) {
      if (range && ![range.offset, range.length].every((value) => Number.isSafeInteger(value) && value >= 0))
        throw new BeavorySandboxError("InvalidConfiguration", "A read range needs an offset and a length that are whole numbers from 0");
      return new Uint8Array(await script(path, READ, range ? [String(range.offset), String(range.length)] : []));
    },
    async write(path, data, options) {
      await script(path, WRITE, [String(data.byteLength), options?.create ? "1" : "0"], data);
    },
  };
}
