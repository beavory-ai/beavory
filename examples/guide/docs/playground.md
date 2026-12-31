---
title: Playground
description: "Run your own agents and graphs in the browser, change their model and context, answer approvals, test them on a dataset, and see every run on your server."
---

# Playground

The playground is a web page for the agents and graphs on your Beavory server. Run one, answer it when it asks for approval, and open any run to see its model calls with their time and tokens, and its tool calls with their input and output. Data is shown as names and values to read; click **JSON** on it for the exact JSON.

It comes with the CLI. Nothing is added to your project, and you need no account.

## Quickstart

Start your [server](server/index.md) as you always do, so that it listens on `http://127.0.0.1:4117`. In a second terminal, run:

```sh
npx @beavory/cli dev
```

```text
Beavory playground: http://127.0.0.1:4118
Server: http://127.0.0.1:4117
Press Ctrl+C to stop.
```

Your browser opens the **Dashboard**: how many runs there were in the last 24 hours, 7 days or 30 days, how many failed, how long they took and the tokens they used, for the server and for each agent and graph. Click an agent to send it an input, or a [graph](#run-a-graph) to run it. It counts the newest 500 runs of agents and of graphs, and says so when there are more.

`beavory dev` does not start, build or restart your server. When the server stops, the page says so and tries again every two seconds. Restart it after a code change and continue in the same page.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `--url` | `http://127.0.0.1:4117` | The address of your Beavory server. |
| `--port` | `4118` | The port of the playground. Without the option, another free port is used when 4118 is taken. |
| `--host` | `127.0.0.1` | The address the playground listens on. See [Host it for your team](#host-it-for-your-team). |

Set the environment variable `BROWSER=none` to keep it from opening a browser.

## Configuration

The **Agents** page lists the agents of your server with their model, instructions and last run. Click one to work with it, and **All agents** to come back. An agent has two areas. **Chat** has the run, with the list of chats inside it, and **New** starts another. **Configuration** has two tabs: **Agent** and **Trace**, the trace of the run. Drag the line between two columns to make one wider, here and on the other pages; your browser keeps the sizes. The arrow keys move a line too. On a narrow screen the page shows the chat alone, and two buttons at the top open the chats and the configuration above it.

The tab **Agent** holds what the next run uses:

- **Agent**: choose another one here.
- **Context**: the fields of the agent's `contextSchema`.
- **Tools**: click one to read it, or to turn it off for the messages you send. An off tool is yellow.
- **Plugins**: click one to see what it does, or to turn it off for everyone.
- **Instructions** and **limits** of the agent, to read. Change them in your code.

The **Tools** page in the menu is a table of the tools of every agent: what each does, the fields it takes and the fields it returns. Click a tool, there or in the configuration, to read all of it with its JSON Schemas. A tool without an `outputSchema` shows "Not declared". Tools that plugins add name their plugin.

The **Plugins** page shows what each [plugin](../plugins/plugins-and-hooks/index.md) adds to an agent: its tools and the events it hooks into. Click a plugin to see which hooks can change or stop a run, which only watch, and what the plugin can ask a person. Add or remove plugins in your code.

The switch **Enabled** in a plugin takes it off the running agent and puts it back. Unlike a tool, it changes the agent for everyone who uses it, so the page asks first: with an approval plugin off, refunds run without a question. New runs go without the plugin, and a run that waits for an answer may not go on until the plugin is back. A restart of the server turns every plugin on again. A server with sign-in refuses the switch unless you [allow it](server/auth.md#who-may-turn-plugins-off).

**Settings** has the theme of the page: the one of your device, light or dark.

## Run an agent

- **Answers** appear while the model writes them. One line above each answer says what the agent did for it, such as "Thought and used 2 tools". Click it to read the reasoning and the steps, and a tool in it to see its input and output.
- **Model and effort** are in one menu beside the send button, with a search, and apply to the next messages. The efforts are those in the [profile](../reference/model-provider.md#model-and-modelprofile) of the model; one without them shows no effort. **Default** leaves the effort to the agent. An agent without Sessions always uses its own model.
- **Files**: attach them with the plus button, or paste them.
- **While the agent works**, a new message waits in the queue and is sent when the agent is free. **Stop** cancels the run.
- **Edit** one of your messages to try another input. The playground continues from that point in a copy of the chat, and the original stays in the list.
- **Under each answer** are buttons to copy it, to run the same message again in a copy of the chat, and to see its trace. With [evals](evals/index.md) on your server, two thumbs save [feedback](evals/monitor.md#take-feedback) for the run, with a comment if you write one. **Traces** and **Monitor** show it.
- **Restore**, after each earlier answer, is a checkpoint: it continues from that point in a copy of the chat, and the original stays.
- **Waiting messages**: what you send while the agent answers waits above the message box, and starts when the answer is done. **Cancel this message** takes one back. **Send now** puts it into the running answer as a [signal](sessions/signals.md): the model reads it at its next step, with the model and settings of that answer. **Stop** ends the answer and drops the messages that wait.
- **Continue** appears when a run failed or was cut off, for example because the server crashed. The run goes on from its last saved step, and finished tools do not run again. After a crash this works once the lost process no longer owns the run, up to 30 seconds later. A run cut off during a model call needs a [`model.recover` hook](../plugins/plugins-and-hooks/hooks.md#retry-failed-model-calls-with-modelrecover).
- **Current chats** keeps the earlier chats. A green dot marks each one with a run going on. The icon beside the title orders them by when they were last active or created. The menu of a chat, in the list and beside its name above the chat, pins it to the top, renames, forks or deletes it. Your browser keeps the pins. A fork is a copy of the whole chat to try something else in.
- **Commands**: open a tool that ran a command, such as `exec_command`, to see it in a terminal.

Tools run for real: an agent that sends email in your application sends it from here too.

The agent needs a [Controller](controller.md) to keep chats. Without one you can still talk to it, but the chat ends when you close the tab, and its runs are not stored.

## Answer an approval

When a run [suspends](agents/suspend-and-resume.md), the chat shows what it waits for: the tool, its arguments and the details your code passed. For a yes or no, click **Approve** or **Reject**. When your code asks for more, the page builds a form from the `responseSchema`.

With a [database](storage.md), a waiting approval survives a restart of the server. Approve it afterwards and the run continues from where it stopped.

## Run a graph

The **Graphs** page draws a [graph](graph/index.md) from top to bottom. At a diamond your code decides which of the dashed lines the run takes, and a small circle waits for all the nodes that lead to it. Drag a node to move it, or the background to move the whole drawing.

Fill in **Input** on the left and click **Run**. It stays there for the next run, and **Run details** on the right shows the run. On a narrow screen two buttons at the top open them. The run happens on the drawing: each node shows whether it is running, done, waiting for a person or failed, and how often it ran. When a node calls an agent with [`ctx.signal`](graph/state-and-nodes.md#agents-in-a-graph), the agent appears inside the node, with its tokens, its time, and its model and tool calls one after the other while they happen.

**Steps** in the run details is the run to read from top to bottom: its input, then each node in the order it ran, with its agents, their model and tool calls, and the update it returned. Click a call to open all of it, such as what the model saw. **Trace** has the same run as a tree, with the state that each node was given. A click in the drawing goes to that step in either one. A node that waits for a person asks in the drawing, with **Approve** and **Reject** or a form. When several nodes wait, the graph goes on after the last answer.

Choose an earlier run at the top to see it on the same drawing. **Stop** cancels a run. **Continue** goes on with one that failed or was cut off, from its last finished step. When a run fails while you watch, the page marks the node if only one was at work. The server does not store which node failed, so an older run shows only that it failed.

The runs are kept in the [storage](graph/storage.md) of the graph.

## Look inside a run

**Trace**, in the configuration, shows this chat while it runs: a tree with each message you sent, and the model and tool calls it took, each with its time and status. The name of the chat, on top, has the whole conversation, its time and its tokens. The bar below a call shows when it ran and for how long. Click a step to see all of it: a tool call has its input and output, a model call its tokens, why it ended and its answer. **Show trace** beside an answer opens it there.

The levels above the tree lead back up: from a call to its turn, to all turns of the thread, and on the Traces page to all threads of the agent. When a thread used several models, a list beside them leaves only the calls of one.

A model call has a **Prompt**, with the system message, every message, the tools, the model options and the required output, and a **Completion**. Each opens to its parts, such as **Reasoning** and the answer; an answer shows its tokens when the provider counts them. A call, a turn and a whole thread each show their total tokens, those in, from the cache, out and for reasoning. A question has the time its run started, an answer or a tool result the time its call ended. **Pretty** has what matters to read. **JSON** has all that your database stores for the step, with the output as the provider sent it.

The prompt is read from the step stored before the call. When a plugin has a hook that may change the request after that, the page names the plugin; the change itself is not stored. Calls that a tool makes to a model itself are not stored either.

## See every run

The **Traces** page in the menu shows everything that ran, what your application started too, newest first. The first filter chooses what a row is:

- **Threads**: a whole chat, with its first question, its latest answer, and its turns, time and tokens. Click it to read all of it.
- **Turns**: one message with its answer, from every thread.
- **Model calls**: one call to a model, from every thread, which you can filter by model.
- **Graphs**: a run of one of your [graphs](graph/index.md), with every node, agent and call as one tree. It opens on its drawing.

The other filters are the agent, the status and the time.

A run is **running** while a live server holds it. After a crash it shows as **cut off** once the lost server no longer owns it, up to 30 seconds later. Click it, then **Continue**:

| The server stopped | What Continue does |
| --- | --- |
| Between two steps | The run goes on. Finished steps do not run again. |
| Inside a tool with [`recovery`](agents/tools.md#recover-a-tool-call) | The tool recovers as your code says, and the run goes on. |
| Inside another tool | The run closes. The tool may or may not have done its work, so it does not run again. |
| During a model call | The page says that the agent needs a [`model.recover` hook](../plugins/plugins-and-hooks/hooks.md#retry-failed-model-calls-with-modelrecover). |

With [evals](evals/index.md) on your server, an agent's run also shows its scores and two buttons for a good and a bad answer, which save [feedback](evals/monitor.md). A run has one feedback, so the page asks before it replaces one that a user wrote. **Add to dataset** makes a case of it.

## Test an agent on a dataset

The group **Evals** in the menu has four pages. They are empty until your server has [evals](evals/index.md).

| Page | What it has |
| --- | --- |
| **Datasets** | The data: questions for one agent, and what a good answer has |
| **Experiments** | Every time an agent was asked a [dataset](evals/datasets.md), with its answers and scores |
| **Scorers** | What your code scores answers with, and the datasets that use it |
| **Monitor** | The scores of real runs, and what users thought of them |

1. In **Datasets**, click **New dataset**, choose the agent and tick the scorers.
2. Add cases with **New case**, or with **Add to dataset** in Traces. A case holds the question and what you expect: words the answer says or does not say, tools it calls or does not call, or a model answer for a judge.
3. In **Experiments**, click **Run experiment** and choose the dataset. Change the model or the prompt to try another one: the change is only for this experiment, and your agent keeps its own.
4. Click an experiment to see each answer with its checks, scores and reasons.
5. Tick two experiments of the same dataset and click **Compare**. The older one is the baseline, and the cases that got worse come first.

An experiment asks the model for real, but does not run your tools, except those you list in [`realTools`](evals/index.md#tools-that-run-for-real). When a case calls a tool without a saved result, it **needs an answer**: click it, enter what the tool gives, and click **Save and continue**. The answer is saved on the case, so the next experiment does not ask again. An approval is answered the same way.

**Continue** runs what broke, is missing or still waits, and keeps the finished answers. An experiment whose server crashed shows as **cut off** once that server no longer holds it, up to 5 minutes later, and goes on the same way.

## See the scores of real users

**Monitor** shows the average score of each day, from your scorers and from users' [feedback](evals/monitor.md#take-feedback), and the latest scores with their reasons. Click one for its details, and **Open the chat** for the whole conversation. Your code decides when real runs are scored, with [`evals.monitor.run()`](evals/monitor.md#score-real-runs); the playground never starts it, because a judge costs money.

## See everything in Alerts

The page **Alerts** lists what needs you and what happened on the whole server. Click one to read all of it and answer beside the list. The menu shows how many there are to look at. A **!** means that something could not be read:

- **Approval** or **Question**: from every agent and graph, the longest waiting first, up to 50 runs of each at a time. Answer beside the list, or open the run and answer in its place.
- **Run cut off**: a run that started in the last 7 days and whose server stopped. Click **Continue** to go on with it.
- **Experiment waits** or **Experiment cut off**, from the last 7 days: a case waits for an answer, or the server stopped.
- **Last 24 hours**: runs that failed, experiments that ended and answers that users disliked. They no longer count once you leave the page, in this browser. A failed run that started more than 7 days ago is only in Traces.

Approving runs the tool for real. Two people can look at the same approval: the first answer counts, the second person reads that it is answered, and the tool runs once. A graph that asks several questions at once goes on when all are answered.

With [`server.auth`](server/auth.md), people see and answer only the runs of their own scope. Agents without a Controller store no runs, so Alerts, the Dashboard and Traces leave them out.

## What is stored

The playground stores nothing itself. Chats and runs are Threads and records in your server's own [storage](storage.md), and `MemoryStorage` loses them when the server stops. The list shows every chat the server lets you read, including those your application created. The server does not tell which agent wrote a chat, so a chat you open continues with the agent selected in the configuration.

To talk to your server, the page creates Sessions: one for its lists, one for each chat a browser tab opens, and one for each answer or **Continue** given to an agent from Alerts or the Traces page. They stay in your database like those of your application.

Deleting a chat hides it from the lists; the data stays in your database.

## Host it for your team

The same command serves the playground to other people. Run it where it can reach your Beavory server:

```sh
npx @beavory/cli dev --url http://127.0.0.1:4117 --host 0.0.0.0
```

Everyone who opens the page could use your agents, so your server must ask who they are. Set [`server.auth`](server/auth.md) first: with any `--host` other than your own machine, the command does not start unless the server answers a request without credentials with 401. It keeps checking while it runs, and passes nothing on if the server comes back without sign-in. People then sign in on the page with an API key or token your server accepts. The browser tab keeps it in memory only, so a reload asks again. What each person may see and do is decided by your server, as for any other client.

The playground speaks plain HTTP. Put a reverse proxy with HTTPS in front of it, because the key or token travels with every request. The proxy must pass the `Host` header on unchanged. In nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:4118;
  proxy_set_header Host $http_host;
  proxy_buffering off;
}
```

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| `No Beavory server at <address>` | The server is not running, or it listens elsewhere. Start it or set `--url`. |
| `Port <port> is in use` | Another program uses the port you passed. Choose another, or leave `--port` out. |
| `<address> answers without credentials` | You passed a public `--host`, but the server has no `server.auth`. |
| `The playground answers only on this machine` | You opened it under another name, for example through a reverse proxy. Start it with `--host`. |
| `Origin does not match Host` | A reverse proxy changes the `Host` header. Pass it on as shown above. |

## Next

| Goal | Start here |
| --- | --- |
| Serve your agents | [Server](server/index.md) |
| Test your agents from code or CI | [Evals](evals/index.md) |
| Ask for approval before a tool runs | [Suspend and resume](agents/suspend-and-resume.md) |
| Keep chats and runs in a database | [Storage](storage.md) |
| Build your own interface | [Client](client/index.md) |
