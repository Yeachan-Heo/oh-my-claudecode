/**
 * Dependency-free whats-new notice for the standalone SessionStart hook. Mirrors the offer count of
 * src/features/whats-new/notice.ts without zod or the dist graph: the hooks/lib copy has only Node built-ins and the
 * shared manifest. A malformed ledger throws to the caller, which adds no notice.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WHATS_NEW_MANIFEST } from './whats-new-manifest.mjs';

const REPLY_PLATFORM_EVENTS = ['session-start', 'ask-user-question', 'session-stop', 'session-idle', 'session-end'];

function globalOmcStateRoot(env = process.env) {
  const explicitRoot = env.OMC_HOME?.trim();
  if (explicitRoot) return join(explicitRoot, 'state');
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    const stateDir = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
    return join(stateDir, 'omc');
  }
  const userHome = process.platform === 'win32' ? env.USERPROFILE || env.HOME || homedir() : env.HOME || homedir();
  return join(userHome, '.omc', 'state');
}

function readLedger(path) {
  if (!existsSync(path)) return { seenVersion: '0.0.0', answered: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('unexpected ledger shape');
  if (typeof parsed.seenVersion !== 'string') throw new Error('unexpected ledger shape');
  if (typeof parsed.answered !== 'object' || parsed.answered === null || Array.isArray(parsed.answered)) {
    throw new Error('unexpected ledger shape');
  }
  for (const answer of Object.values(parsed.answered)) {
    if (answer !== 'on' && answer !== 'off' && answer !== 'later') throw new Error('unexpected ledger shape');
  }
  return parsed;
}

function envTelegramToken(env) {
  const token = env.OMC_TELEGRAM_BOT_TOKEN || env.OMC_TELEGRAM_NOTIFIER_BOT_TOKEN;
  const chatId = env.OMC_TELEGRAM_CHAT_ID || env.OMC_TELEGRAM_NOTIFIER_CHAT_ID || env.OMC_TELEGRAM_NOTIFIER_UID;
  return token && chatId ? token : undefined;
}

function hasEnvPlatform(env) {
  return Boolean(
    (env.OMC_DISCORD_NOTIFIER_BOT_TOKEN && env.OMC_DISCORD_NOTIFIER_CHANNEL) ||
      env.OMC_DISCORD_WEBHOOK_URL ||
      envTelegramToken(env) ||
      env.OMC_SLACK_WEBHOOK_URL ||
      (env.OMC_SLACK_BOT_TOKEN && env.OMC_SLACK_BOT_CHANNEL) ||
      (env.OMC_FEISHU === '1' && env.OMC_FEISHU_APP_ID && env.OMC_FEISHU_APP_SECRET && env.OMC_FEISHU_CHAT_ID),
  );
}

function readConfig(configDir, env) {
  try {
    const path = join(configDir, '.omc-config.json');
    if (!existsSync(path)) return { notifications: null, blocked: false, legacyTelegramToken: undefined };
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { notifications: null, blocked: false, legacyTelegramToken: undefined };
    }
    const effectiveProfile = env.OMC_NOTIFY_PROFILE;
    let hasSelection = false;
    if (effectiveProfile && raw.notificationProfiles && typeof raw.notificationProfiles === 'object') {
      const profile = raw.notificationProfiles[effectiveProfile];
      if (profile !== undefined) {
        hasSelection = true;
        if (!profile || typeof profile !== 'object' || Array.isArray(profile) || typeof profile.enabled !== 'boolean') {
          return { notifications: null, blocked: true, legacyTelegramToken: undefined };
        }
        return { notifications: profile, blocked: false, legacyTelegramToken: undefined };
      }
    }
    if (!hasSelection && raw.notifications !== undefined) {
      const notifications = raw.notifications;
      if (!notifications || typeof notifications !== 'object' || Array.isArray(notifications) || typeof notifications.enabled !== 'boolean') {
        return { notifications: null, blocked: true, legacyTelegramToken: undefined };
      }
      return { notifications, blocked: false, legacyTelegramToken: undefined };
    }
    const callbacks = raw.stopHookCallbacks;
    const telegram = callbacks && typeof callbacks === 'object' ? callbacks.telegram : null;
    const legacyTelegramToken =
      telegram && typeof telegram === 'object' && telegram.enabled && typeof telegram.botToken === 'string' && telegram.botToken
        ? telegram.botToken
        : undefined;
    return { notifications: null, blocked: false, legacyTelegramToken };
  } catch {
    return { notifications: null, blocked: false, legacyTelegramToken: undefined };
  }
}

/** Mirror getReplyListenerPlatformConfig: effective top-level or first enabled event-level telegram credentials. */
function telegramRequirementMet(configDir, env) {
  const { notifications, blocked, legacyTelegramToken } = readConfig(configDir, env);
  const envToken = envTelegramToken(env);
  if (blocked) return false;
  if (!notifications) return hasEnvPlatform(env) ? Boolean(envToken) : Boolean(legacyTelegramToken);
  const top = notifications.telegram && typeof notifications.telegram === 'object' ? notifications.telegram : undefined;
  if (!top && envToken) return true;
  if (top && typeof top.botToken === 'string' && top.botToken.length > 0) return true;
  if (top && top.enabled) return false;
  const events = notifications.events && typeof notifications.events === 'object' ? notifications.events : undefined;
  for (const event of REPLY_PLATFORM_EVENTS) {
    const telegram = events?.[event]?.telegram;
    if (telegram && typeof telegram === 'object' && telegram.enabled) {
      return typeof telegram.botToken === 'string' && telegram.botToken.length > 0;
    }
  }
  return false;
}

function requirementMet(requirement, configDir, env) {
  if (requirement === 'telegram-token') return telegramRequirementMet(configDir, env);
  return false;
}

export function whatsNewNotice(configDir, env = process.env) {
  if (env.OMC_WHATS_NEW_NOTICE !== '1') return '';
  const ledger = readLedger(join(globalOmcStateRoot(env), 'features-ledger.json'));
  let count = 0;
  for (const entry of WHATS_NEW_MANIFEST) {
    if (entry.decision !== 'required') continue;
    const answer = ledger.answered[entry.id];
    if (answer === 'on' || answer === 'off') continue;
    if (entry.requires && !requirementMet(entry.requires, configDir, env)) continue;
    count += 1;
  }
  if (count === 0) return '';
  const waiting = count === 1 ? '1 new switch waits' : `${count} new switches wait`;
  return `${waiting} for a decision: /oh-my-claudecode:whats-new`;
}
