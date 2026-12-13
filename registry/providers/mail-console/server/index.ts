import { defineModule } from '@morojs/stacks/kit';
import manifest from '../module.json' with { type: 'json' };
import { createConsoleMailer } from './console-mailer.js';

export default defineModule({
  manifest,
  setup(ctx) {
    ctx.provide('mailer', createConsoleMailer({ log: ctx.log }));
  },
});
