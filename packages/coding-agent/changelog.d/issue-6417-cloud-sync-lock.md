### Fixed

- File locks inside a cloud-synced folder (OneDrive, Dropbox, Google Drive including the Linux `GoogleDrive` root, iCloud Drive) now get three extra access-denied publication attempts for access-denied failures, also when reached through a symlink, and access-denied failures carry a sync-folder hint without hiding the lock-failure identity (#6417).
