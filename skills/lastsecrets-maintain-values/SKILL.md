---
name: lastsecrets-maintain-values
description: "Store, rotate, or retire explicitly authorized LastSecrets entries while preserving value-free verification and receipts."
---

# Maintain values

Choose the exact slug and intended environment after checking metadata with `lastsecrets search "$term"`. For a create or rotate operation, feed the trusted input from its approved producer to `lastsecrets put "$slug" --env "$environment" --value-stdin`. Set label, provider and purpose with the supported metadata flags. Keep raw values out of arguments and logs. Empty or whitespace-only input is refused, which usually means the producer gave nothing.

A put error can follow a committed value change. Review metadata and, when authorized, verify the new credential with its intended consumer before retrying. Use `lastsecrets delete "$slug"` only for an authorized exact retirement. Read its value-free receipt. Removing a local entry does not revoke the credential at its provider.

Return the locator or receipt outcome. Use `lastsecrets guard` on files when validating that documentation or configuration contains references only.
