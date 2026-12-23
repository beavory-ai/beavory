  const result = await agent.generate(process.argv.slice(2).join(" ") || "Say hello.");
  if (result.status !== "completed") throw new Error(result.error?.message ?? `Execution ${result.status}`);
  for (const message of result.messages) {
    for (const part of message.content) {
      if (part.type === "text") console.log(part.text);
    }
  }
