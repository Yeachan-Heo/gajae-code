### Fixed

- After `/clear` (or tree navigation, or an SDK or remote context clear) moves the conversation to another branch, the next message no longer waits for an input extension call made on the old branch. That call's result can no longer be delivered, and an `ooo interview` answer could keep the new message waiting until it timed out. Messages typed after the move still go in the order they were typed. The same Alt+Enter draft can also be sent again right away instead of being refused as "already being prepared".
