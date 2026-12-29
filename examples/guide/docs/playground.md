---
title: Playground
description: "Chat with your own agents in the browser, answer their approvals and see every step of a run."
---

# Playground

The playground is a web page for the agents on your Beavory server. Chat with an agent, answer it when it asks for approval, and open any run to see its model calls with their time and tokens, and its tool calls with their input and output.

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

Your browser opens the page. Choose an agent at the top left and send a message.

`beavory dev` does not start, build or restart your server. When the server stops, the page says so and tries again every two seconds. Restart it after a code change and continue in the same page.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `--url` | `http://127.0.0.1:4117` | The address of your Beavory server. |
| `--port` | `4118` | The port of the playground. Without the option, another free port is used when 4118 is taken. |
| `--host` | `127.0.0.1` | The address the playground listens on. See [Host it for your team](#host-it-for-your-team). |

Set the environment variable `BROWSER=none` to keep it from opening a browser.

## Chat

- **Answers** appear while the model writes them, with its reasoning and each tool call. Click a tool to see its arguments and result.
- **Files**: attach them with the paper clip, or paste them.
- **While the agent works**, a new message waits in the queue and is sent when the agent is free. **Stop** cancels the run.
- **Edit** one of your messages to try another wording. The playground continues from that point in a copy of the chat, and the original stays in the list.
- **Context**: an agent with a `contextSchema` shows its fields above the message box.

Tools run for real: an agent that sends email in your application sends it from here too.

The agent needs a [Controller](controller.md) to keep chats. Without one you can still talk to it, but the chat ends when you close the tab, and its runs are not stored.

## Answer an approval

When a run [suspends](agents/suspend-and-resume.md), the chat shows what it waits for: the tool, its arguments and the details your code passed. For a yes or no, click **Approve** or **Reject**. When your code asks for more, the page builds a form from the `responseSchema`.

With a [database](storage.md), a waiting approval survives a restart of the server. Approve it afterwards and the run continues from where it stopped.

## Look inside a run

The button at the top right opens a panel with two tabs:

- **Runs** lists the runs of this chat, newest first. A run shows its status, time and tokens, and its turns. Open a tool call for its arguments and output, or a model call for its time, tokens and why it ended. The exact request a model received is not shown yet.
- **Agent** shows the model, the tools with their input schemas, the instructions and the limits of a run. Tools that [plugins](../plugins/plugins-and-hooks/index.md) add are not listed yet.

## What is stored

The playground stores nothing itself. Chats and runs are Threads and records in your server's own [storage](storage.md), and `MemoryStorage` loses them when the server stops. The list shows every chat the server lets you read, including those your application created. The server does not tell which agent wrote a chat, so a chat you open continues with the agent selected at the top left.

To talk to your server, the page creates Sessions: one for its lists and one for each chat a browser tab opens. They stay in your database like those of your application.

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
| Ask for approval before a tool runs | [Suspend and resume](agents/suspend-and-resume.md) |
| Keep chats and runs in a database | [Storage](storage.md) |
| Build your own interface | [Client](client/index.md) |
