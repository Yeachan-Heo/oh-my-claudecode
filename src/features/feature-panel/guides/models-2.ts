import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'jev-judgment': {
      does: 'Jev, an outside decision service, gives a second judgment on choices that OMC makes by fixed rules, such as the model for a helper agent or the end of a long loop. By default its answers are only logged, so you can compare them. A decision you mark active follows Jev.',
      when: 'You suspect that OMC\'s rules pick the wrong model or end a loop at the wrong time, and want to compare them with another judge first.',
      after: 'The panel cannot start it alone: you name the decisions in OMC_JEV yourself. Then excerpts of your session leave your computer, known forms of secrets hidden. An active answer can pick a more expensive model or end a Ralph or autopilot run. If Jev is slow or fails, OMC\'s rules decide.',
      youNeed: 'A Jev API key in TYPESAFE_API_KEY, and the decisions in OMC_JEV, for example model-routing. A server on this computer needs no key.',
    },
  },
  features: {},
  options: {},
};
