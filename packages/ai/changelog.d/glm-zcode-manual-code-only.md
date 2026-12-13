### Fixed

- The provider auth catalog marks `glm-zcode` sign-in `manualCodeOnly`: it has no loopback callback and finishes only when the user pastes the `zcode://` code, so SDK clients no longer describe it as finishing on its own (#8265).
