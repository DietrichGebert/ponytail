# Ponytail

Install from a local checkout of this repository, not a copy of this folder. Use the same Node as Pi Roam (26.15.1 or later). In `roam-plugin/` run `npm ci`, then `pi-roam plugin install .`. This plugin reads the sibling `skills/` folder. Server and worker must share the same home directory.

Open **Ponytail** inside the composer (the gear on narrow screens) as the owner. Off adds no instructions. Lite suggests a smaller option, Full applies the smallest complete change, Ultra challenges unnecessary work. The level is saved on first use of a session (initially Full). Changing **New sessions** leaves existing choices alone. The worker reads the level on each request. The chip, not a slash command in a skill, controls persistence.

All slash templates, including `/ponytail-review <task>`, are published automatically to `~/.config/pi/prompts` on load and update. Only skills have switches (off by default). These link the original folders into `~/.config/pi/skills`. Both are device-wide and depend on Pi Roam allowing user templates and skills. Before uninstalling, switch off skills and remove only the prompt links pointing into `~/.config/pi/ponytail`, where the generated templates and levels live.

With the composer open the plugin checks `origin/main` (fork) and `upstream/main` (original) hourly using authenticated `gh`. Any commit not in local HEAD counts, even outside the plugin. **Check now** bypasses the timer. **Update** requires confirmation, a clean main branch, Git with `merge-tree --write-tree`, and `git-leak-check` on PATH. It merges locally, never pushes. A conflict requires manual resolution. Skill content changes immediately; review plugin code and run `npm ci` and `pi-roam apply` to activate code changes.

Run `npm run check`, `npm test` and `npm run test:page` here.
