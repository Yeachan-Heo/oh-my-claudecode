import type { GuideFile } from '../types.js';
import { guide as messages1 } from './messages-1.js';
import { guide as messages2 } from './messages-2.js';

/** Every guide file of the panel, in the order they are listed. */
export const guides: readonly GuideFile[] = [messages1, messages2];
