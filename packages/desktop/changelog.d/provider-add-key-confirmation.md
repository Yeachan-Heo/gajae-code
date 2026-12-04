### Changed

- Adding a ready-made provider or your own server at an address other than the one its key belongs to now asks once whether to send that key to the new address too. `Use it at the new address` saves the same entry; `Cancel` writes nothing. Before, the add was refused and the only way out was removing the stored key. Changing an endpoint uses the same question and wording.
- An add with a pasted key while your credentials come from a credential broker now says why it can't be saved and what to do instead, rather than "Something went wrong".
