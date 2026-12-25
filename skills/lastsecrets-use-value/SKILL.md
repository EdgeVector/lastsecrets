---
name: lastsecrets-use-value
description: "Use a stored LastSecrets credential at the point of use without exposing plaintext in chat, logs, files, or command arguments."
---

# Use value

Resolve the exact lastsecrets slug from the authorized task. Prefer the consuming tool's stdin or supported environment-variable mechanism. When the consumer reads an environment variable, use `lastsecrets exec --env VAR="$slug" -- command args` instead of `VAR=$(lastsecrets get ...)`. The command and its children can read that variable, so run only the approved consumer, never a shell or tool that prints its environment.

When the consumer accepts the value on stdin, pipe `lastsecrets get "$slug"` directly to that consumer. Check the consumer's stdin contract because get can add a final newline. Keep shell tracing off for the invocation.

Use the credential only for the approved destination and operation. Check the consumer's result by its exit status or redacted response. Never print the retrieved value as a standalone step, persist it, or copy it into an argument. If LastSecrets is unavailable, stop the credential operation before handling plaintext.
