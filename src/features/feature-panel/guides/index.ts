import type { GuideFile } from '../types.js';
import { guide as code1 } from './code-1.js';
import { guide as code2 } from './code-2.js';
import { guide as git1 } from './git-1.js';
import { guide as longRunning1 } from './long-running-1.js';
import { guide as messages1 } from './messages-1.js';
import { guide as messages2 } from './messages-2.js';
import { guide as models1 } from './models-1.js';
import { guide as models2 } from './models-2.js';
import { guide as models3 } from './models-3.js';
import { guide as models4 } from './models-4.js';
import { guide as planning1 } from './planning-1.js';
import { guide as safety1 } from './safety-1.js';
import { guide as safety2 } from './safety-2.js';
import { guide as sessions1 } from './sessions-1.js';
import { guide as sessions2 } from './sessions-2.js';

/** Every guide file of the panel, in the order they are listed. */
export const guides: readonly GuideFile[] = [
  code1,
  code2,
  git1,
  longRunning1,
  messages1,
  messages2,
  models1,
  models2,
  models3,
  models4,
  planning1,
  safety1,
  safety2,
  sessions1,
  sessions2,
];
