#!/usr/bin/env bun
// Merge agent-tool ci timings exports of a2f0/tearleads' workflows into a private run store
// and write the closed-schema ci-timings.json summary outside Git for the metrics site.
import { run } from "./ci/report";

process.exitCode = await run(process.argv.slice(2));
