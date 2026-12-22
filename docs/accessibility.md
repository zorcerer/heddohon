# Accessibility

The browser suite runs axe-core over every signed-in page in
`tests/browser/accessibility.test.mjs`. The same file checks the viewport meta,
the player transport, the queue, the phone sheet, the context menu, the settings
tabs and dialogs from the keyboard. It also runs axe on the open player, queue,
phone sheet, context menu and dialogs. The administrator scheme editor has its
own axe scan in `tests/browser/scheme-editor.test.mjs`.

Rating and slider targets are at least 44px under coarse and hybrid pointers,
while the visible slider rails stay 6px. The 393x641 phone sheet checks keyboard
focus and touch scrolling through its controls in `tests/browser/phone.test.mjs`
and `tests/browser/accessibility.test.mjs`.

The page sweep covers:

- landmarks: one main landmark, a page heading at level 1, and open overlays in
  their own landmarks;
- names: every button, link, field and dialog has an accessible name, and
  visible text is part of that name;
- roles: track rows are labelled groups that hold their own play, link and
  action controls, rather than buttons with focusable descendants.

## Screen-reader pass

Read through Chromium's accessibility tree on 2026-12-15 for the player, queue,
search and settings. This checks names, roles, grouping and heading levels; a
pass with VoiceOver or NVDA on a phone and a desktop is still to be done.

- **Player**: a complementary landmark named "Now playing", a level 2 heading
  with the track title, links for the artist and album, and named transport
  controls: Shuffle, Previous track, Pause, Next track and Repeat. The seek and
  volume bars are sliders, the queue button reads "Queue, 2 tracks", and the
  open folds use named groups.
- **Queue**: a list whose rows each offer Move, Play and Remove controls named
  with the song, with Clear queue after the list.
- **Search**: a main landmark, a level 1 heading "Search", a searchbox named
  "Search your library", and track rows as groups named with the song title,
  each with its own named buttons and links.
- **Settings**: a main landmark, a level 1 heading "Settings", a navigation
  named "Settings" with `aria-current` on the open tab, and section headings
  under it.
