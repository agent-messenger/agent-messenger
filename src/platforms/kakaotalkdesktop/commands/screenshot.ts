import { writeFileSync } from 'node:fs'

import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'

import { scaleScreenshot } from '../image'
import { createDesktop, type CommonOptions } from './shared'

async function screenshotAction(path: string, options: CommonOptions & { scaled?: boolean }): Promise<void> {
  try {
    const raw = await createDesktop(options).screenshot()
    const shot = scaleScreenshot(raw)
    writeFileSync(path, options.scaled ? shot.png : raw)
    console.log(
      formatOutput(
        {
          path,
          screen: [shot.screenWidth, shot.screenHeight],
          model_frame: [shot.width, shot.height],
          scale: shot.scale,
        },
        options.pretty,
      ),
    )
    process.exit(0)
  } catch (error) {
    handleError(error as Error)
  }
}

export const screenshotCommand = new Command('screenshot')
  .description('Save a screenshot of the display (no model call)')
  .argument('<path>', 'output PNG path')
  .option('--scaled', 'save the downscaled frame the model sees')
  .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
  .option('--pretty', 'pretty-print JSON')
  .action(screenshotAction)
