Run the premise audit on the evidence bundle below and return the verdict through `yield`.
{{#if imageCount}}

The {{imageCount}} inline image(s) referenced by `userRequests[].images` are attached to this message, in reference order and deduplicated by `sha256`. They are part of the user's requests. Their `artifact://` ids name the audited session's store, not yours; judge the attached images instead of reading those ids.
{{/if}}
{{#if userFocus}}

User-provided focus (from the user, not from the audited agent):
<user_focus>
{{userFocus}}
</user_focus>
{{/if}}

Evidence bundle (sha256 {{bundleHash}}):
<evidence_bundle>
{{bundle}}
</evidence_bundle>
