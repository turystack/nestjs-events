#!/usr/bin/env node
import 'reflect-metadata'

import { runCli } from '@/infra/infra.cli.js'

process.exitCode = await runCli(process.argv.slice(2), process.cwd())
