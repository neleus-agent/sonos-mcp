# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub: open the **Security** tab of this
repository and choose **Report a vulnerability**. Do not open a public issue for a security problem.

Include what you found, how to reproduce it, and which version you used. You will get a reply on the
report itself.

## Supported versions

Only the latest release on the `main` branch receives security fixes.

## Scope

Sonos MCP runs on your own computer and talks over stdio to your MCP client. It contacts only Sonos
speakers on port 1400 of your local network, and sends one SSDP discovery search. It runs no server,
stores nothing and holds no credentials.

In scope: anything that makes the server contact a host other than a speaker on your network, request
forgery through tool arguments or forged discovery answers, XML handling, and anything an agent could be
tricked into doing through the tools (for example by a track title crafted to look like an instruction).

Out of scope: the Sonos control interface itself, which has no authentication on the local network by
design of Sonos.
