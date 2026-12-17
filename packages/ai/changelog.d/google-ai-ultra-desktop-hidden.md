### Fixed

- The provider auth catalog marks `google-ai-ultra` as `desktopHidden`: Google approves one OAuth client per app and the desktop app has none of its own, so a client that honours the flag does not offer a sign-in that could only fail there. The terminal sign-in is unchanged.
