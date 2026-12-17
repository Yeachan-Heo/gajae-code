### Fixed

- Ralplan and deep-interview execution approval no longer depends on the English option label. On an approval `ask`, the option marked `is_approval_option: true` is shown with runtime-owned approval text that names the plan or spec it executes, and only selecting that text records approval. Labels the model writes, in any language, can no longer grant execution on their own, and marked gates reject option labels that are equal after normalization (#8145).
