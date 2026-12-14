# Toolchain

Personal tools for coding, Chrome audio, and local media.

- [mycode](mycode/MYCODE.md) is a native coding agent with a Lean decision core and a Rust terminal UI.
- [whited-sepulchre](whited-sepulchre/README.md) is a Chrome audio extension with a macOS native probe.
- [mfp-rs](mfp-rs/docs/build.md) builds the local Rust fingerprint service. See the [protocol](mfp-rs/docs/protocol.md) and [earlier engineering results](mfp-rs/docs/python-engineering-results.md).
- [mfp-extension](mfp-extension/README.md) checks selected local files and reviews duplicate groups in Chrome.
- [mfp-web](mfp-web/README.md) holds the 0.7.8 read-only web host, its Chrome extension, two read-only snapshot checkers and the kit installer and launcher.

Each tool builds from its own directory. The initial import uses mycode commit `daec021f29ad058d6d295a2836af41a3fab822f7` and whited-sepulchre commit `bc9de9417ef4c592c3a964bf95d62538baf3fd36`.
