# Appearance

Acceptance checks for maintainers. Exercise the relevant cases against the running client or service where tests do not cover them. Test names are search targets from the repository root.

## Themes

- Per-project themes with light/dark picks from the gallery, crossfade between themes, painted live in project settings; tinted project chips; a theme mode that can replace them with one theme or a daily favourite rotation; 43 built-in themes (`themeCatalog.ts`), each with both appearances and, per appearance, lit device colours (lamp, Rec, hot, local/remote), plus a character (screen texture, cursor, knob, ticks, needle, send glyph, compact-line marker, context bar motif, typeface) that `applyThemePalette` puts on the root as `data-theme-*` attributes and `--theme-*` variables for `themeCharacter.css` (static paint only, nothing animated, under the Match theme finish; the interface and prompt typeface follow a theme's face while replies keep the sans; the `themeTypeface` setting, on by default, lets a theme's face outrank custom interface and prompt fonts through `!important` rules keyed on `data-theme-typeface`, and with it off the custom fonts win); a Next theme button in the top bar beside the panel toggles (ghost, like them) and a command-palette action step today's rotation override to the next favourite (wrapping, unavailable under two favourites).

Check: `themeRotation.test.ts`, `useTheme.test.ts`, `themePalette.test.ts`, `themeBoot.fork.test.ts`.

## Icon upgrades

- A saved icon name the installed Lucide no longer exports still resolves: each name 0.564.0 exported that 1.61.0 does not — every brand's base name plus its `…Icon` and `Lucide…` spellings — keeps its subject through the closest glyph the installed package offers (`github` → `git-branch`, `chrome` → `globe`, `codepen` → `code-xml`, `slack` → `hash`, `youtube` → `play`, and so on for all 19 brands); a name the installed package still exports renders itself, so the map never overrides a live icon and needs no edit while the pair moves within a major; a name with neither keeps the app's fallback glyph. Nothing rewrites a saved name or a stored field. The map is dormant on 0.564.0 and becomes the live path on the bump.

Check: `lucideIconByName.test.ts`.

## Packaging

- No update feed (no `GITHUB_REPOSITORY`/`T3CODE_DESKTOP_UPDATE_REPOSITORY` at build) so the app never self-updates to the official nightly; local stable-identity signing; T3 Connect enabled in the build: the script creates the repo-root `.env` from `.env.example` when the clone has none, refreshes it while it still equals the copy the script wrote, and never overwrites an edited one; macOS screen-picker library staged; `T3CODE_AGENT_POLICY_ROOT` passed from login shell; partial-clone fork identity retained.

Check: `build-desktop-artifact.test.ts`, `fork-nightly.test.ts`.

## Product name

Inspect the manifest name directly; it has no automated assertion.

- The app is named `T3 Peach` everywhere it states its own name (window title, menus, About panel, injected client branding, the Linux entry, the loopback authorization pages, the web app manifest, the boot splash, the sidebar and the Welcome page heading (`Welcome to T3 Peach`)), and no build's name carries its stage: the stage rides inside the app as the sidebar pill and backdrop, and in update UI.
- Every channel's bundle is `T3 Peach.app`, so `fork-nightly.sh` renames the bundle it stages and installs, and moves a pre-rename install (`T3 Peach (Nightly).app`, or the older `T3 Code (Nightly).app`) to `~/.t3fork/legacy` once the current build installs, leaving only one app in /Applications; a running legacy install is still awaited by `install --wait-for-quit` during that cycle. Copy prose that merely says "T3 Code" stays as written, so upstream copy merges cleanly; only identity surfaces where the app names itself change.
- The `t3code` schemes, appId, artifact file names (`T3-Code-*`) and update metadata stay unchanged.

Check: `build-desktop-artifact.test.ts`, `electron-launcher.test.mjs`, `fork-nightly.test.ts`.

## Artwork

- The desktop, web, iOS, Linux and Windows nightly icons show the dial; a simplified dial for 16–32px keeps T3 legible; Android nightly shows the white wordmark on anodised black (#1F2125), with peach as its notification colour.
- Inspect artwork manually. Expect nightly icon check divergence without Icon Composer.

## Markdown

Check finished-block reuse, later task edits and origin attribution in the client; prefix tests alone cannot establish these.

- Use upstream's streaming scanner only for independent blocks. Render whole for task mutations, math, extra remark plugins, cross-block definitions/HTML, BOM and repeated heading IDs. Task offsets and inline file origins still refer to the whole message.

Check: `markdownStreamBlocks.test.ts`.

## Vanilla mode

- `vanillaUi` (client setting, default false) paints upstream's look and writes nothing else: the stock Light/Dark/System palette (the saved appearance mode still applies; the saved theme, mix, rotation and project themes stay in storage and return when it is off), the standard composer instead of the device composer, no machine lever, flat sidebar and window edges (`sidebarDevice.css` rules are scoped to `:root:not([data-vanilla-ui="true"])`), no composer finish, no interface sounds or send motion, no theme typeface or separate Response font, and upstream's stage artwork. The setting is mirrored to `localStorage` `t3code:vanilla-ui` so the boot script in `index.html` and the theme painter read it before settings hydrate. Shipped clients ignore the field.

Check: `deviceComposerMode.logic.test.ts`, `useTheme.vanillaUi.test.ts`.

## Translations

- Run i18n generation and check from resolved sources, review translated UI manually. Keep generated mobile themes compatible with the shipped lane.
