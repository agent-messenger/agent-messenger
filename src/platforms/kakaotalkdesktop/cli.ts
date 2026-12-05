#!/usr/bin/env bun

import { Command } from 'commander'

import pkg from '../../../package.json' with { type: 'json' }
import {
  chatCommand,
  doctorCommand,
  messageCommand,
  screenshotCommand,
  serveCommand,
  watchCommand,
} from './commands/index'

const program = new Command()

program
  .name('agent-kakaotalk-desktop')
  .description('KakaoTalk through the official desktop app on an X11 display, driven by Claude computer use')
  .version(pkg.version)

program.addCommand(doctorCommand)
program.addCommand(screenshotCommand)
program.addCommand(chatCommand)
program.addCommand(messageCommand)
program.addCommand(watchCommand)
program.addCommand(serveCommand)

program.parse(process.argv)

export default program
