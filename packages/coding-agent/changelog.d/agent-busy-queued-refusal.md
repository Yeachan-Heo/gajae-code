### Fixed

- SDK queued steer/follow-up submissions that cannot be withdrawn after a preflight refusal now report a distinct `delivery_uncertain` outcome through reconciliation, the control response, and Coordinator retry handling instead of `busy` or a definite rejection, so clients only resend on refusals that left nothing queued. Confirmed preflight-abort withdrawals of custom messages also preserve the original `busy` refusal.
