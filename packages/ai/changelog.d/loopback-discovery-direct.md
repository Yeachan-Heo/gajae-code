### Changed

- Model discovery requests to a loopback host (Ollama `/api/tags` and `/api/show`, vLLM and SGLang `/v1/models`, and the default `fetchOpenAICompatibleModels` transport) connect directly instead of through `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, so a discovery bearer never reaches a proxy. `fetchDiscovery` from `utils/loopback-transport` is that transport; other hosts keep the proxy-aware `fetch`. Loopback discovery does not follow redirects: a 3xx answer is a discovery failure.
