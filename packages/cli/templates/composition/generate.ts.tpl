  const result = await agent.generate(process.argv.slice(2).join(" ") || "Say hello.");
  if (result.status !== "completed") throw new Error(result.error?.message ?? `Execution ${result.status}`);
  console.log(result.text);
