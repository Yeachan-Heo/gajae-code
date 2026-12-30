### Fixed

- Retained-subsession inventory now applies the same supported session version and v6 filesystem-scope check as the transcript parser, so Agent Hub no longer lists children that cannot be opened.
- Appending to an open Agent Hub preview after a full transcript reload with an unpaired tool result validates only the retained tail instead of rereading the whole transcript on each append.
- Reopening Agent Hub while retained children are still loading no longer lets an older load overwrite newer retained entries and drop their transcript previews.
