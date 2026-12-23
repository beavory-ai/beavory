// Formats tracked TypeScript files the way VS Code's built-in formatter does
// (Alt+Shift+F), the same as the workspace's format-on-save.
// Usage: pnpm format          rewrite files
//        pnpm format --check  list unformatted files and exit 1, write nothing
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript5";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
// VS Code's typescript.format.* defaults with a two-space indent.
const FORMAT_SETTINGS = {
  ...ts.getDefaultFormatCodeSettings(),
  indentSize: 2,
  tabSize: 2,
  convertTabsToSpaces: true,
  indentStyle: ts.IndentStyle.Smart,
  insertSpaceAfterCommaDelimiter: true,
  insertSpaceAfterSemicolonInForStatements: true,
  insertSpaceBeforeAndAfterBinaryOperators: true,
  insertSpaceAfterConstructor: false,
  insertSpaceAfterKeywordsInControlFlowStatements: true,
  insertSpaceAfterFunctionKeywordForAnonymousFunctions: true,
  insertSpaceBeforeFunctionParenthesis: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
  insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
  insertSpaceAfterOpeningAndBeforeClosingEmptyBraces: true,
  insertSpaceAfterOpeningAndBeforeClosingTemplateStringBraces: false,
  insertSpaceAfterOpeningAndBeforeClosingJsxExpressionBraces: false,
  insertSpaceAfterTypeAssertion: false,
  placeOpenBraceOnNewLineForFunctions: false,
  placeOpenBraceOnNewLineForControlBlocks: false,
  semicolons: ts.SemicolonPreference.Ignore,
  indentSwitchCase: true,
};

const check = process.argv.includes("--check");
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\0")
  .filter((file) => EXTENSIONS.some((extension) => file.endsWith(extension)));

const texts = new Map(files.map((file) => [file, readFileSync(file, "utf8")]));
// Formatting reads one file at a time, so the service needs no program settings.
const service = ts.createLanguageService({
  getCompilationSettings: () => ({}),
  getScriptFileNames: () => files,
  getScriptVersion: () => "0",
  getScriptSnapshot: (file) => {
    const text = texts.get(file) ?? ts.sys.readFile(file);
    return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
  },
  getCurrentDirectory: () => process.cwd(),
  getDefaultLibFileName: ts.getDefaultLibFilePath,
  fileExists: (file) => texts.has(file) || ts.sys.fileExists(file),
  readFile: (file) => texts.get(file) ?? ts.sys.readFile(file),
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
});

function apply(text, changes) {
  for (const change of [...changes].sort((a, b) => b.span.start - a.span.start)) {
    text = text.slice(0, change.span.start) + change.newText + text.slice(change.span.start + change.span.length);
  }
  return text;
}

const changed = [];
for (const file of files) {
  const original = texts.get(file);
  const settings = { ...FORMAT_SETTINGS, newLineCharacter: original.includes("\r\n") ? "\r\n" : "\n" };
  const formatted = apply(original, service.getFormattingEditsForDocument(file, settings));
  if (formatted === original) continue;
  changed.push(file);
  if (!check) writeFileSync(file, formatted);
}

if (check && changed.length > 0) {
  console.error("Not formatted (run pnpm format):\n" + changed.map((file) => "  " + file).join("\n"));
  process.exit(1);
}
console.log(check ? "All files formatted." : `Formatted ${changed.length} of ${files.length} files.`);
