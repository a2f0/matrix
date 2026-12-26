#!/usr/bin/env bun
// Record each matrix repository's daily views and unique visitors from GitHub's 14-day traffic window
// into the profile repository's traffic history, keeping older days, for its web page to chart.
import { run } from "./traffic/update";

process.exitCode = await run(process.argv.slice(2));
