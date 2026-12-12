### Fixed

- File locks inside a cloud-synced folder (OneDrive, Dropbox, Google Drive including the Linux `GoogleDrive` root, iCloud Drive) now get three extra access-denied publication attempts, also when reached through a symlink, and failures carry a sync-folder hint (#6417).
