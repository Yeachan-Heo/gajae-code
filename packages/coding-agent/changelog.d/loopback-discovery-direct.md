### Changed

- Model discovery to a loopback endpoint (the runtime catalog fetch for Ollama, llama.cpp, LM Studio, oMLX, vLLM, SGLang, Rapid-MLX and custom providers, and the `gjc setup provider` `/v1/models` probe) now connects directly instead of through `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (which a project `.env` can set), so a provider key is never sent to a proxy. Discovery to other hosts, and model requests other than Rapid-MLX's, still use the proxy.
- Loopback discovery requests no longer follow redirects: a 3xx answer is reported as a discovery failure, so point the provider's URL at the server's final address.
