/**
 * `omc meet` - meetings. Off unless OMC_MEETINGS=1 is set. `transcript` keeps a meeting's spoken lines and writes its
 * notes every few minutes (an isolated `claude -p` run per pass). `join` and `slack-huddle` open the meeting in a browser
 * profile. Errors go to stderr with exit code 1.
 */
import type { Command } from 'commander';
export declare function registerMeetCommand(program: Command): void;
