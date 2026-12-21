#!/usr/bin/env bun
// Run and mirror a2f0/tearleads' fixed-hardware nightly performance and drift probes
// into the closed-schema nightly-probes.json history outside Git for the metrics site.
import { run } from "./probes/report";

process.exitCode = await run(process.argv.slice(2));
