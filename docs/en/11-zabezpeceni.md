---
title: Security and paid listening
summary: Passwords, roles, listener lists, blocking IP addresses
category: Icecast
audience: admin
---
## Server passwords
Icecast passwords are generated at random during installation. They need no attention. Icecast's own administration is not available through the web address, everything goes through this system. On port 8000 it is protected by the administrator password, so keep that strong.

## A stream for registered listeners only
1. In **Listener lists** create a list and add names with passwords.
2. Open **Access** at the mount and add a role of the type *User list*.
3. Choose the list and, if you like, the number of simultaneous connections per user.
4. Apply the changes and try the stream in a private window.

As soon as a mount has a role with a list or a web address, the system refuses anonymous listeners by itself.

## Checking with your own system
A role of the type *Web address* asks your server on every connection whether to let the listener in. It suits subscriptions. When your server does not answer, new listeners cannot connect.

## Order of roles
Roles are tried from the top and the first match applies. Put stricter rules higher.

## Blocking IP addresses
The list of blocked addresses applies to the whole server. If you fill in allowed addresses, nobody else can connect, not even encoders.

## Access to the administration
- Turn on two-step verification for yourself and require it for administrators in **Settings**.
- Limit administrators to chosen IP addresses. The system does not save a list that would lock you out.
- Give API keys only the permissions they need and an end date.
- The **audit** shows who changed what, when and from where.
