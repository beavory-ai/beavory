import { expect, it } from "vitest";
import { splitAnswer, stepsTitle, type AnswerPart, type ToolPart } from "../src/lib/transcript";

const text = (value: string): AnswerPart => ({ type: "text", text: value });
const thought = (value: string): AnswerPart => ({ type: "reasoning", text: value });
const tool = (name: string, status: ToolPart["status"] = "finished"): ToolPart => ({ type: "tool", id: name, name, arguments: {}, status, result: null, error: null });

it("puts all the work above the last thing the agent said", () => {
  const think = thought("hm"), find = tool("find"), refund = tool("refund");
  expect(splitAnswer([think, text("I look"), find, text("Done"), text("Bye")])).toEqual({ steps: [think, text("I look"), find], answer: [text("Done"), text("Bye")] });
  // What it said before a question to a person stays to be read.
  expect(splitAnswer([think, text("I refund it"), refund])).toEqual({ steps: [think, refund], answer: [text("I refund it")] });
  expect(splitAnswer([find, text("")])).toEqual({ steps: [find], answer: [] });
  expect(splitAnswer([text("Hello")])).toEqual({ steps: [], answer: [text("Hello")] });
});

it("says in one line what was done, or what happens now", () => {
  expect(stepsTitle([thought("hm")], false)).toBe("Thought");
  expect(stepsTitle([thought("hm"), tool("a"), tool("b", "succeeded")], false)).toBe("Thought and used 2 tools");
  expect(stepsTitle([tool("a", "failed")], false)).toBe("Used 1 tool, 1 failed");
  expect(stepsTitle([tool("a", "denied")], false)).toBe("Used 1 tool, 1 denied");
  expect(stepsTitle([thought("hm")], true)).toBe("Thinking");
  expect(stepsTitle([tool("a", "running"), tool("b", "succeeded")], true)).toBe("Running a");
  expect(stepsTitle([tool("a", "running"), tool("b", "running")], true)).toBe("Running 2 tools");
  expect(stepsTitle([thought("hm"), tool("a")], true)).toBe("Working");
  expect(stepsTitle([tool("a", "suspended")], false)).toBe("a needs an answer");
});
