### Fixed

- The SDK broker's lifecycle ledger can now evict a failed create once its startup cleanup has fully completed. Before, every such create left a `terminal_error` row that capacity pressure could never reclaim, so repeated failed creates filled the ledger to its row limit and every later SDK request failed with `Lifecycle ledger append exceeds configured bounds.`
