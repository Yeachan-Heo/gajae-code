### Fixed

- A background IRC exchange that finishes, or a `!`/`$` command result recorded, while a context clear is running is no longer lost. It used to reach the live conversation without being saved, and the clear then reset it away or, when the clear failed, rolled it back. It is now held until the clear settles and then delivered and saved into whichever conversation the clear left: the new one if the clear took effect, the previous one if it did not.
