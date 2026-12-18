#!/usr/bin/env bun
// Aggregate immutable v1 agent-tool review ledger events across the matrix
// public-repo allowlist and write summary.json outside Git for static bundling.
import { run } from "./reviews/report";

process.exitCode = await run(process.argv.slice(2));
