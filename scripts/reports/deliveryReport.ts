#!/usr/bin/env bun
// Aggregate a2f0/tearleads' merged pull requests and page-view trend into the
// closed-schema delivery.json summary outside Git for the metrics site.
import { run } from "./delivery/report";

process.exitCode = run(process.argv.slice(2));
