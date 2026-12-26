### Changed
- After a remote vLLM or SGLang address is saved without a key, the result says the address needs a key and that nothing was requested from it yet, instead of saying the server didn't answer.
- A provider whose saved key or sign-in is not in use, as after its address changed, says so in its details instead of only reading "Not connected".
- Saving a key for Azure OpenAI before its connection details says to save the details first.
