[English](README.md) | [한국어](README.ko.md) | [中文](README.zh.md) | [日本語](README.ja.md) | [Español](README.es.md) | [Tiếng Việt](README.vi.md) | [Português](README.pt.md) | [Русский](README.ru.md) | [Türkçe](README.tr.md) | [Deutsch](README.de.md) | [Français](README.fr.md) | [Italiano](README.it.md) | العربية

# oh-my-claudecode

[![npm version](https://img.shields.io/npm/v/oh-my-claude-sisyphus?color=cb3837)](https://www.npmjs.com/package/oh-my-claude-sisyphus)
[![npm downloads](https://img.shields.io/npm/dm/oh-my-claude-sisyphus?color=blue)](https://www.npmjs.com/package/oh-my-claude-sisyphus)
[![GitHub stars](https://img.shields.io/github/stars/Yeachan-Heo/oh-my-claudecode?style=flat&color=yellow)](https://github.com/Yeachan-Heo/oh-my-claudecode/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![Sponsor](https://img.shields.io/badge/Sponsor-❤️-red?style=flat&logo=github)](https://github.com/sponsors/Yeachan-Heo)
[![Discord](https://img.shields.io/discord/1452487457085063218?color=5865F2&logo=discord&logoColor=white&label=Discord)](https://discord.gg/wSyUQYfhAw)

<p align="center">
 <a href="https://www.star-history.com/yeachan-heo/oh-my-claudecode">
  <picture><source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=rank&theme=dark" /><source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=rank" /><img alt="Star History Rank" src="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=rank" /></picture> <picture><source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=trending&theme=dark" /><source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=trending" /><img alt="GitHub Trending Repository of the Day" src="https://api.star-history.com/badge?repo=Yeachan-Heo/oh-my-claudecode&type=trending" /></picture>
 </a>
</p>

<div dir="rtl">

**تنسيق متعدد الوكلاء (multi-agent) لـ Claude Code. بلا منحنى تعلّم.**

_لا تتعلّم Claude Code. استخدم OMC فحسب._

[ابدأ](#البدء-السريع) • [التوثيق](https://yeachan-heo.github.io/oh-my-claudecode-website) • [مرجع CLI](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#cli-reference) • [سير العمل](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#workflows) • [دليل الترحيل](docs/MIGRATION.md) • [Discord](https://discord.gg/wSyUQYfhAw)

---

## البدء السريع

**المتطلبات**

- [Claude Code](https://docs.anthropic.com/claude-code) CLI
- اشتراك Claude Max/Pro أو مفتاح Anthropic API
- [Node.js](https://nodejs.org/) بإصدار 20 أو 22 أو 23 أو 24 أو 25 أو 26 (راجع `engines` في `package.json`)
- `jq` (يحتاجه `/omc-setup`)
- `git`: اعمل داخل مستودع git، أو داخل مجلد فيه علامة `.omc-workspace`؛ وبدون أيٍّ منهما يتخطى SessionStart إعداد حالته

**الخطوة 1: التثبيت**

التثبيت عبر سوق الإضافات (marketplace) والإضافة (plugin) هو الموصى به لمعظم مستخدمي Claude Code.
هذه أوامر الشرطة المائلة (slash commands) في Claude Code، أدخلها **واحدًا تلو الآخر** (لصق السطرين معًا سيفشل):

<div dir="ltr">

```bash
/plugin marketplace add https://github.com/Yeachan-Heo/oh-my-claudecode
```

</div>

ثم:

<div dir="ltr">

```bash
/plugin install oh-my-claudecode
```

</div>

إذا كنت تفضّل مسار npm CLI/وقت التشغيل بدلًا من سوق الإضافات:

<div dir="ltr">

```bash
npm i -g oh-my-claude-sisyphus@latest
```

</div>

قد يعرض npm تحذير `deprecated prebuild-install@7.1.3` أثناء هذا التثبيت؛ وهذا لا يعني أن التثبيت فشل. راجع [REFERENCE.md](./docs/REFERENCE.md#terminal-cli).

**الخطوة 2: الإعداد**

<div dir="ltr">

```bash
# داخل جلسة Claude Code / OMC
/omc-setup

# من الطرفية
omc setup
```

</div>

إذا شغّلت OMC عبر `omc --plugin-dir <path>` أو `claude --plugin-dir <path>`، فأضف `--plugin-dir-mode` إلى `omc setup` (أو صدّر `OMC_PLUGIN_ROOT` قبل تشغيله) حتى لا يكرر المثبّت المهارات والوكلاء التي توفرها الإضافة أصلًا في وقت التشغيل. راجع [قسم Plugin directory flags في REFERENCE.md](./docs/REFERENCE.md#plugin-directory-flags) للاطلاع على مصفوفة القرار الكاملة وجميع الخيارات المتاحة.

**الخطوة 3: ابنِ شيئًا** (سير العمل الافتراضي: Autopilot)

<div dir="ltr">

```bash
# داخل جلسة Claude Code / OMC
/autopilot "build a REST API for managing tasks"

# اختصار بلغة طبيعية داخل الجلسة
autopilot: build a REST API for managing tasks
```

</div>

ملفات تعريف المراحل المسمّاة (`/autopilot --workflow <name> <task>`) موثّقة في [REFERENCE.md](./docs/REFERENCE.md#named-autopilot-stage-profiles-v1).

هذا كل شيء. وكل ما عدا ذلك تلقائي.

### لست متأكدًا من أين تبدأ؟

إذا لم تكن متأكدًا من المتطلبات، أو لديك فكرة غامضة، أو تريد التحكم في التصميم بدقة:

<div dir="ltr">

```
/deep-interview "I want to build a task management app"
```

</div>

تستخدم المقابلة المعمقة (deep interview) الأسئلة السقراطية لتوضيح أفكارك قبل كتابة أي شيفرة. فهي تكشف الافتراضات الخفية وتقيس الوضوح عبر أبعاد موزونة، لتعرف بالضبط ما ستبنيه قبل بدء التنفيذ.

للاطلاع على التوثيق الكامل، راجع [موقع التوثيق](https://yeachan-heo.github.io/oh-my-claudecode-website/docs/#) و[README بالإنجليزية](README.md).

</div>
