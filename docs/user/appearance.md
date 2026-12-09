# Appearance and themes

Customize T3 Code's theme, light/dark appearance, math rendering, motion, and custom CSS. Appearance settings are saved per device or browser.

## Switch themes and appearance

- **Web and desktop**: Open **Settings → Appearance** to choose a theme and light, dark, or system mode. Select the light or dark preview on a theme card to pair different themes with each mode.
  - Open theme picker from anywhere: `Cmd+Option+A` (macOS) or `Ctrl+Alt+A` (Windows/Linux), or **Change theme** in the command palette.
  - Cycle System / Light / Dark: `Cmd+Option+Shift+A` (macOS) or `Ctrl+Alt+Shift+A` (Windows/Linux), or **Change appearance** in the command palette.
- **Mobile**: Open **Settings → Appearance**. Mobile uses its own themes and text/code/terminal preferences and does not follow environment themes.
  - On Android 12+, **Material You** pulls colors from your wallpaper (configurable separately for light and dark), and **Material You Layout** controls Material You shapes and spacing independently of the theme.

To replace the desktop interface with your own build or try live edits, see [Custom frontends on desktop](./custom-frontends.md).

## Theme mode

**Settings → Appearance → Theme mode** chooses how this device picks its theme:

- **One theme** paints the theme you pick everywhere.
- **Per-project themes** lets each project have its own theme (below).
- **Daily rotation** walks through your favourite themes, one per day.

In a daily rotation, star the themes you like in the gallery and order them under **Theme mode**.
The theme changes at local midnight. Pick any theme to keep it for today only; tomorrow the
rotation carries on from where the calendar left it, and **Back to rotation** returns today to the
schedule. Reordering or adding favourites never changes today's theme. Project themes are kept but
not shown while the mode is not per-project. The mode and rotation are saved on each device.

In a daily rotation, the key beside the Away key in the sidebar header (also **Next theme** in the
command palette) moves today on to your next favourite. Without a rotation of two or more
favourites, the key opens Appearance, where you choose them.

## Each theme's composer

Every built-in theme has a light and a dark side, and dresses the composer in its own way: lit
colours for the lamps, dial and readouts, a screen texture, a cursor, a knob, a send symbol and a
motif for the context bar. Under **Composer finish** in the Typography settings, **Match theme** shows
all of this; any other finish keeps its own look. A theme can also set the interface and prompt
typeface. Replies keep their own typeface. Under **Typography**, **Let themes set the typeface** (on by default) lets a theme's face outrank the interface and prompt fonts you chose; turn it off to keep yours.

## Project themes

On web and desktop, open **Project settings** from a project's gear in the sidebar and pick a
theme under **Theme** to give the project its own look. It works like the app theme gallery: pick a
whole theme, or click a theme's light or dark circle to choose separately for each. Until you pick,
the gallery shows your app theme. The reset button beside **Theme** returns the project to your app
theme.

The theme applies while a thread or a new thread in that project is open, and while its Project
settings are open, so each pick shows straight away; your own theme returns everywhere else. Choosing the project in the new-thread project picker switches to its theme
straight away. A project keeps your light, dark or system appearance mode, and its chip takes the
theme's accent colour.

While you are in a project with its own theme, **Change theme** in the command palette changes the
project's theme; choose **App theme** there to remove it. Project themes are saved on each device.
In a daily rotation it reads **Use theme today** instead.

## Math

Turn on **Settings → Appearance → Render math** (per device) to render LaTeX in agent replies and Markdown previews on web, desktop, and mobile.

- Supports `$…$`, `$$…$$`, `\(…\)`, `\[…\]`, and fenced `math` blocks outside of code.
- Currency like `$5 and $10` stays plain text; use `\$` to escape other literal dollar signs.
- Copying a formula or exporting a table preserves the raw TeX. The composer and sent prompts do not typeset math.

## Motion

Sidebars, the right panel, and the terminal drawer open immediately by default. Adjust **Settings → Appearance → Panel animations** (0–400 ms) to enable transitions, unless OS reduced motion is enabled.

## Custom themes

On web and desktop, choose **Create theme** in **Settings → Appearance** to edit a palette, import a T3 Code or VS Code theme, or export your theme as JSON. An imported VS Code theme also colors code with its syntax colors.

### Custom CSS

Open **Custom CSS** in the theme editor for styling beyond palette colors. Custom CSS is saved with the theme and included in exports.

- Use `.dark` or `:root:not(.dark)` to target one appearance.
- Target `data-slot` and other `data-` attributes (such as `[data-chat-header]` or `[data-slot="button"]`) rather than class names, which change between releases.
- External resource loading (`@import`, `image-set()`, and non-`data:`/`#id` `url()`) is blocked for security. Use a [background image](#background-image) for full-size images.
- **Recovery**: If custom CSS hides something you need, run `t3 theme set t3-chat` on the server or press `Cmd+Option+A` / `Ctrl+Alt+A` to switch themes.

### Ask an agent

An agent running on the same machine as the server in **Full access** mode can restyle T3 Code for you (for example, "give T3 Code a solarized theme"). It publishes an [environment theme](#environment-themes) and switches connected web and desktop clients to it. Ask the agent to switch back to a built-in theme to undo.

## Environment themes

Environment themes come from the server serving your web app or the desktop app's local environment (or local [background service](./background-service.md) when the built-in local environment is off). Hosted `app.t3.codes` and remote connections do not apply them.

Select a published theme in **Settings → Appearance** to track server updates, or **Duplicate** it for an independent editable copy.

Manage the server default from the CLI:

```bash
t3 theme set nightfall   # Set default and switch connected/reconnecting clients once
t3 theme clear           # Remove the default without changing current client themes
t3 theme show            # List the default and all published themes
```

### Publish a theme

Save an exported theme JSON into `~/.t3/userdata/themes/` on the server (or `themes/` under your custom state directory). The filename sets the theme ID (e.g. `nightfall.json` → `t3 theme set nightfall`). Avoid reserved IDs (`system`, `light`, `dark`, or built-in theme IDs).

You can also use a minimal palette format—T3 Code generates the remaining tokens:

```json
{
  "name": "Nightfall",
  "appearance": "dark",
  "canvas": "#1a1b26",
  "accent": "#7aa2f7",
  "colors": {
    "terminalSelection": "#292e42",
    "error": "#f7768e"
  }
}
```

Include an optional `css` string for [custom CSS](#custom-css). Write updates atomically (temp file + rename) so clients never read a partial file.

### Background image

Place a JPEG, PNG, or WebP file (up to 16 MB) next to a published theme file with the same base name (e.g. `nightfall.jpg` beside `nightfall.json`), or ask an agent to set one. Reference it in the theme's CSS:

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

Delete the image file to remove it.
