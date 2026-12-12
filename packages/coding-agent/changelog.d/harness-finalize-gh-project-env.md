### Fixed

- The harness finalizer's pull-request lookup now starts `gh` with the filtered environment the github tool and the status line use, so a project `.env` cannot pass it git or runtime hook variables.
