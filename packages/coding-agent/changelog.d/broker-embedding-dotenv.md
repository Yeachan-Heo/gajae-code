### Fixed

- Kept project `.env` values out of SDK brokers launched from an embedding application's saved startup environment, including mode-specific layers when `NODE_ENV` is removed before the SDK is imported, and replaced an incumbent broker from an earlier build that did not filter that snapshot ([#8490](https://github.com/Yeachan-Heo/gajae-code/issues/8490)).
