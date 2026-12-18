#!/usr/bin/env bun
// Backfill historical review-receipt records from local Claude transcripts into
// the immutable v1 agent-tool review ledger.
import { run } from "./reviews/backfill";

process.exitCode = run(process.argv.slice(2));
