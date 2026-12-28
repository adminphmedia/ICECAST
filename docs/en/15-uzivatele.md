---
title: Users, customers and API keys
summary: Roles, creating accounts, customers and access for programs
category: Management
audience: admin
---
## New user
1. Open **Security**, part *Users*, and click **Add user**.
2. Enter the name and e-mail and choose a role.
3. For the roles *Customer* and *Station*, choose the stations.
4. Copy the temporary password and hand it over safely. It is shown only once.

Users see only their own stations. They cannot reach others even with a direct address.

## Forgotten password
Users can reset it by e-mail if the server is set up to send mail. Otherwise the administrator creates a new temporary password.

## Customers
A customer is a company with one or more stations. It holds contact and billing details. Invoicing itself comes in a later stage.

## API keys
A program signs in with a key, not with a person's password.
1. Create a key in **API and integrations**.
2. Choose only the permissions it needs and only the stations it needs.
3. Set an end date.
4. Copy the key, it is shown only once.

**Rotate** creates a new key. The old one works for another 24 hours, so that you have time to replace it in your programs. If a key has leaked, delete it instead. Give artificial intelligence and other automation read-only permissions. The whole API is described at `/api/v1/openapi.json`.

## Nobody can sign in to the administration
When the only administrator loses the password, a command on the server helps. Run it in the folder of ORCA STREAM (usually `/opt/orca`):

- `sudo ./reset-password.sh` lists the administrators,
- `sudo ./reset-password.sh NAME` sets a temporary password, switches two-factor authentication off and signs out all devices,
- with `--keep-2fa` two-factor authentication stays on.

Change the password after signing in. The command does not touch the broadcast and leaves a record in the audit.
