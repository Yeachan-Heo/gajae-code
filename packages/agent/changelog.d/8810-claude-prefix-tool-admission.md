### Fixed

- Tool calls are admitted again when the provider submitted them under the Claude `proxy_` wire prefix (Anthropic OAuth requests). The submitted-tool admission check now strips that prefix before matching declarations, so it no longer rejects every call with "was not admitted by the submitted tool list" ([#8810](https://github.com/Yeachan-Heo/gajae-code/issues/8810)).
