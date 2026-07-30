# Contributing

Thank you for helping improve Family Photo Scanner.

Unless explicitly stated otherwise, every contribution intentionally submitted
for inclusion in this project is licensed under the Apache License 2.0 without
additional terms or conditions.

## Before opening a change

- Open an issue for large behavioral changes so the approach can be discussed first.
- Never commit scans, family photos, generated image batches, credentials, or local absolute paths.

## Local checks

Install the dependencies and run the repository checks:

```powershell
npm ci
npm run check
```

For scanner-related changes, also test with a WIA-compatible scanner on Windows. In a pull request, describe what was tested manually; automated checks cannot exercise physical scanner hardware.

## Pull requests

- Keep each pull request focused on one concern.
- Update the README when setup, commands, or user-visible behavior changes.
- Avoid committing generated installers or dependency directories.
- Explain privacy or data-handling implications when a change touches photos or networking.
