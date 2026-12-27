# Security

We only accept security reports for the [Ruby version of Campfire](https://github.com/basecamp/once-campfire),
not for this one.

If a vulnerability also affects the Ruby version, please
[report it there](https://github.com/basecamp/once-campfire/blob/main/SECURITY.md).

## Trust model

Campfire is self-hosted and single-tenant, so the administrator is the server operator,
with shell, network, and database access already. Anything requiring the administrator
role grants nothing they do not already have, and is not a vulnerability.

## Intentional behavior

Bot webhook URLs are unrestricted: an administrator can point one at any address,
including internal ones, because operators legitimately wire bots to their own services.
Link unfurling and Web Push are different because any member can trigger them, so their
destinations are checked against private and reserved networks (`integrations/net/guard.rs`)
and the checked address is the one connected to. The difference is who picks the destination.
