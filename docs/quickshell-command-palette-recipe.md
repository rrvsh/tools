# Quickshell command palette recipe

Use this pattern for small, terminal-style menus attached to the permanent Quickshell bar.

```text
nemesis> _
         current-song-title
         reboot into windows 11
```

## Visual language

- Use the real short hostname followed by `> ` and a blinking `_` cursor.
- Render all chrome with `Cozette1x`, `Text.NativeRendering`, and whole-pixel geometry.
- Keep the bar pure black and 25 px high.
- Keep the clock centred independently of the prompt.
- Render commands as plain text. Do not add button shapes, borders, rounded corners, shadows, or row separators.
- Place one shared `#59000000` translucent black surface behind the complete command list.
- Use 15 px command rows, 2 px outer vertical padding, and 12 px horizontal text padding.
- Size the palette from its longest command plus 24 px.

### Colours

```text
primary text      #d8d4ca
burnished gold    #b89254
hover gold        #d2ad68
palette backdrop  #59000000
```

## Interaction

- Blink the cursor every 500 ms.
- Open the palette immediately when the cursor's hover target is entered.
- Make the cursor hover target 16 px wider than the glyph and as tall as the bar.
- Do not show a pointer cursor on the prompt because hovering, not clicking, opens it.
- Keep the palette open while either the cursor target or palette bounding box is hovered.
- Close it 180 ms after leaving both regions.
- Give each command the full row as its hit target and show a pointer cursor there.
- Turn only the hovered command gold.

## Window behaviour

Keep the transparent `PopupWindow` mapped and toggle the command content plus input mask instead of mapping and unmapping the window. This avoids compositor fade transitions.

The popup begins beneath the bar. Offset it left by the palette's horizontal padding so command text aligns directly beneath the blinking cursor.

## Command behaviour

This is a menu styled as a shell prompt, not a general-purpose shell or text input.

- Commands come from a fixed known set.
- Dynamic labels may be generated from current state. For music, lowercase and slugify the current song title.
- Selecting a command replaces the cursor with its text before running the action.
- Restore the cursor after a short delay for non-destructive actions that leave the session running.
- Destructive actions may retain the submitted text because the session is about to end.
