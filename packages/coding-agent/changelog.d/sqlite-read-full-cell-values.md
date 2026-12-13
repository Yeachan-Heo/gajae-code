### Fixed

- Reading SQLite through `read` no longer hides long cell values. A `db:table:key` lookup shows each column's full value, a query or `?q=SELECT` result of one row whose cells do not fit the table is shown as a full-value record, and a table that cuts cells ends with a hint on how to see them. Full-value records stay within the 50 KiB read output budget.
