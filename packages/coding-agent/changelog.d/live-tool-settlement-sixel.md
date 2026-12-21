### Fixed

- Running tool previews keep multi-line SIXEL image sequences atomic when clipped to the live transcript budget, never emitting only part of a DCS block.
- Transcript settlement state propagates through nested transcript containers and the IRC split view so running tool cards keep the live-tail scrollback and contraction path in the real `InteractiveMode` component tree.
