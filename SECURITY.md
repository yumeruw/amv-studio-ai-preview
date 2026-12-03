# Security reporting

When private vulnerability reporting is enabled, open **Security and quality → Report a vulnerability** on the project’s GitHub repository. If the control is unavailable, ask the maintainer for a private channel without including the details in a public issue or discussion. [GitHub reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)

Include the affected release or source revision, operating system, affected module, and a concise description of the impact and conditions. Share only the material needed to diagnose the issue. If logs or sample files contain credentials or personal data, redact them before sending the report.

Coordinate disclosure with the maintainer so users have time to receive a fix or mitigation. The development branch is the reference for review. A security support window for distributed versions will be defined with the first release.

## Dependency advisories

- `cookie` is locked to `0.18.3`, which fixes nonce reuse for private cookies in processes that fork on affected Unix targets. The advisory does not apply to Windows. AMV Studio AI resolves the corrected crate through Tauri’s WebView stack. [RUSTSEC-2026-0594](https://rustsec.org/advisories/RUSTSEC-2026-0594.html)
- On Linux, Tauri/Wry and the GTK 3/WebKitGTK 4.1 Rust bindings resolve `glib` `0.18.5`. The fix for undefined behavior in `VariantStrIter` starts at `0.20.0` and requires a compatible upstream binding stack. The editor’s own code does not invoke that iterator. Its use inside Linux dependencies has not been ruled out. The Windows target does not resolve `glib`. [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
