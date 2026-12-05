# Security reporting

When private vulnerability reporting is enabled, open **Security and quality → Report a vulnerability** on the project’s GitHub repository. If the control is unavailable, ask the maintainer for a private channel without including the details in a public issue or discussion. [GitHub reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately)

Include the affected release or source revision, operating system, affected module, and a concise description of the impact and conditions. Share only the material needed to diagnose the issue. If logs or sample files contain credentials or personal data, redact them before sending the report.

Coordinate disclosure with the maintainer so users have time to receive a fix or mitigation. The development branch is the reference for review. A security support window for distributed versions will be defined with the first release.

## Temporary Windows network media restriction

Media on UNC shares or mapped network drives is currently unavailable for import,
preview and export. References to these locations are shown as missing when a
project opens. Local paths and links to supported local storage remain usable.
Copy the media to local storage and relink it in the project to continue editing.

## Residual media path risks

The application asks before accessing the media references of an unrecognized
project. The approval is stored in the application's configuration, keyed by
project location and a fingerprint of its media references. Changed references
require approval again. Declining opens the project with its media unavailable.
The home screen only generates a thumbnail for an already approved set of
references. Picking a media file explicitly grants access in the current
session. Saving an approved set of references carries that approval forward.

- **Windows concurrent redirection.** The preview server checks the final path
  and file identity on the handle it streams. A concurrent change to an ancestor
  directory can still redirect the Windows open before those checks run. If that
  directory can be changed by another process or user, Windows may contact a
  network location even when the preview ultimately refuses to serve the file.
  The current restriction does not guarantee that the open itself stays local
  during a concurrent change.
- **Linux network mounts.** A Linux path can name a remote filesystem through
  a mount or automounter. Listing the availability of a project's media and
  reading media can therefore contact a server even when the project only
  contains ordinary local-looking paths. Session revocation controls access to
  preview bytes after closing the project. Network mount detection and consent
  are still open.

Before publicly distributing a build intended to open projects from untrusted
sources, address involuntary access through Linux network mounts or obtain
explicit consent before accessing them. The Windows race is a separate
hardening item for a local process able to change the media path concurrently.
Resolve it before claiming that Windows media opens cannot contact the network.

## Dependency advisories

- `cookie` is locked to `0.18.3`, which fixes nonce reuse for private cookies in processes that fork on affected Unix targets. The advisory does not apply to Windows. AMV Studio AI resolves the corrected crate through Tauri’s WebView stack. [RUSTSEC-2026-0594](https://rustsec.org/advisories/RUSTSEC-2026-0594.html)
- On Linux, Tauri/Wry and the GTK 3/WebKitGTK 4.1 Rust bindings resolve `glib` `0.18.5`. The fix for undefined behavior in `VariantStrIter` starts at `0.20.0` and requires a compatible upstream binding stack. The editor’s own code does not invoke that iterator. Its use inside Linux dependencies has not been ruled out. The Windows target does not resolve `glib`. [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
