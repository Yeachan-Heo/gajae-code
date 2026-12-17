### Fixed

- Skip notification daemon attachment for opted-out sessions and fence SDK-only host live and replay delivery from notification-adapter connections while preserving ordinary SDK clients and authenticated lifecycle identity replay under `GJC_NOTIFICATIONS=0` (#8383). Retire old daemons before update replacement so an interrupted update cannot leave an opt-out-blind daemon attached. Restart older SDK processes after upgrading to the v5 session index.
