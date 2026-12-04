# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Only the maintainers see the report.

Include what you can of:

- the affected version (release) and how Stamp is deployed (Docker Compose files, reverse proxy),
- the steps or the input that reproduce the problem,
- what an attacker gains, and whether it needs the operator token.

We acknowledge reports within five working days and keep you informed until a fix is released. Please give us a reasonable time to publish it before disclosing the problem.

## Supported versions

Security fixes go into the latest release. Update to it (docs/advanced-installation.md, *Updates*) before reporting a problem found on an older one.

## Scope

In scope: this repository's code, its Docker image and Compose files, and the documentation's security advice.

Out of scope: the ISBE network, its smart contracts, the ISBE portal and the verification portal, which have their own maintainers; and problems that need access to the operator token, the Stamp key or the server itself.
