/**
 * The plugin's one hooks module (hooks/hooks.json `modules`): registers each mod of OMC.
 */
import { register as registerJevCompaction } from './jev-compaction.mjs';
import { register as registerMessageRefUi } from './message-ref-ui.mjs';

export function register(on, options) {
  registerJevCompaction(on, options);
  registerMessageRefUi(on, options);
}
