---
title: Sandbox errors
description: "What a sandbox throws, and what to do."
---

# Sandbox errors

A command that fails is a normal result. A sandbox that fails is an error, and your code should know the difference.

## Handle sandbox failures

Sandbox errors are `BeavorySandboxError`, a `BeavoryError` with a `code`:

- `InvalidConfiguration`: bad options, or a platform the sandbox cannot run on, such as `LocalSandbox` on Windows or Linux without working bubblewrap. Thrown by the constructor. Fix the setup; there is no weaker fallback. `spawn()` also rejects with it, before starting the command, when `cwd` is not a string, leads outside the root (also through a link, resolved the way commands see it) or is not an existing directory that commands can enter, and when the program name is empty or starts with `-`. `LocalSandbox` checks all of this before starting anything. `DockerSandbox` rejects a `cwd` that is not a string or that leaves the root as written, such as `..`, before contacting Docker; it resolves links and checks the directory inside the container, so it may start the container and runs one short check first.
- `SandboxUnavailable`: `start()` failed. Docker is not running or not ready, the image could not be pulled, or the proxy container did not start. Through a plugin this fails `controller.initialize()`.
- `SandboxEngineFailed`: a Docker Engine call failed after the sandbox started, or `kill()` could not end the command. Close the sandbox and create a new one.
- `SandboxRestartRequired`: `DockerSandbox` only, see [Start, use and close](lifecycle.md).
- `SandboxClosed`: `start()` or `spawn()` after `close()`.

When the failing call is a tool call, such as `exec_command`, the model receives the error message as the tool result and the run continues. A failed command is not an error: it returns its exit code. A program that is not on the sandbox's `PATH` exits with 127, as in a shell. A command killed by a signal reports exit code 128 plus the signal number (137 for `SIGKILL`) and `signal: null`, as shells do.
