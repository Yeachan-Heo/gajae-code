### Fixed

- SDK queued steer/follow-up submissions that cannot be withdrawn after a preflight refusal now reject with an uncertain-outcome error instead of `busy`, so clients only resend on refusals that left nothing queued.
