#!/usr/bin/env node
import { run } from '../dist/cli/bin.js';
process.exitCode = await run(process.argv.slice(2));
