### Bug Fixes

- **Session disposal**: wait for browser cleanup before exiting SDK shutdown, with a five-second outer deadline even when disposal admission stalls. Disposal timeouts and unexpected failures are handled before exit, and the timer is cleared when cleanup finishes. Pass the disposal deadline to `releaseTabsForOwner` so slow browser-tab closure respects the overall cleanup budget (#7943).
