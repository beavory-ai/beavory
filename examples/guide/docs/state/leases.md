---
title: Several processes
description: "How one writer per conversation is kept, and what each storage backend guarantees."
---

# Several processes

When several processes share a database, two of them could write the same conversation. Beavory allows only one at a time.

## Ownership and leases

Only one process may write a Thread at a time. Before an answer starts, resumes or recovers, the process takes a **lease** on the Thread: a lock with an owner and an expiry time. While the answer runs, the process renews the lease every 10 seconds; each lease lasts 30 seconds. When the answer ends or pauses, the lease is released.

This has consequences you will see:

- **`OwnerActive`.** Another process holds a live lease on the Thread. After a crash, the dead process's lease lives up to 30 seconds, so a `recover()` right after a restart can reject with `OwnerActive`. Wait and try again. Two processes that start answers on the same Thread at the same moment get the same error, and only one answer runs.
- **`ThreadBusy`.** A new answer on a Thread that already has an active answer (running, paused or unfinished) fails with `ThreadBusy`, from any process. A Session's queue prevents this for its own input; it happens when two Sessions, or a Session and another caller, write one Thread.
- **A renewal that fails.** When a renewal fails because the lease expired or another process took the Thread, the answer stops at once with `OwnershipLost`. Any other failure, such as a storage timeout or a database failover, does not stop it: Beavory retries the renewal every 2 seconds, one at a time, and stops the answer with `OwnershipLost` only when no renewal succeeded by 5 seconds before its lease expires, counted from when the lease was taken or last renewed, so another process that takes the Thread over never runs beside it.
- **`OwnershipLost`.** A process that stalls longer than the lease, for example during a long garbage collection pause, can lose its lease to another process. Its next checkpoint is then refused, and its answer fails with `OwnershipLost` instead of overwriting the other process's work. Each new lease gets a higher **fencing token**, and backends check it on every commit, so a stale owner can never write again, even if it reuses its old owner name.

Paused answers hold no lease, so a person's answer can be handled by whichever process receives it. With several processes, keep one live Session handle per conversation, and route requests for that conversation to the process that holds it when you can; the lease protects your data when you cannot.

## What each backend guarantees

Every backend stores the same data and passes the same conformance suite: atomic checkpoint commits, compare-and-set on Sessions and owned plugin state, leases with fencing tokens, scope filtering, Thread paging in creation order, duplicate Thread IDs and batch records, forks and their lineage, the purge rules and `Disposed` after `close()`. They differ in durability and in how they coordinate processes:

| Backend | Survives a restart | Several processes | How writes are coordinated | Limits to know |
| --- | --- | --- | --- | --- |
| In memory | No | No | Inside the process | Everything is dropped on `dispose()`. |
| libSQL / SQLite | Yes | Yes, on one database file or libSQL server | Transactions; the lease is checked again inside the committing transaction | SQLite calls are synchronous, so large writes block the event loop. |
| PostgreSQL | Yes | Yes | Transactions with advisory locks; lease expiry uses the database clock | Every instance must use the same database and `schema`. |
| MongoDB | Yes | Yes | Snapshot transactions with majority acknowledgement; lease expiry uses the server clock | Needs a replica set or sharded cluster. Each message, record or plugin state must fit MongoDB's 16 MiB document limit. |

Deleting a Thread is a soft delete in every backend; `purge()` removes it for good, but only after a soft delete, while it has no active answer or live lease, and once no fork points at it. None of the backends removes tables that plugins own.

To use another database, implement `StorageBackend` and run `storageConformance` against it; see the [Storage reference](../../reference/storage.md).
